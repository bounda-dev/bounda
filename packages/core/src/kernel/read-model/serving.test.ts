import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { LEASE_MS } from "../shared/lease.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { createServing, SERVING_EXPIRY_MS, scrubbedReadModels, servingDigest } from "./serving.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

const readModel = (
  name: string,
  { personal = [], projects = {} }: { personal?: string[]; projects?: Record<string, number> } = {},
): ReadModelRuntime =>
  ({
    name,
    layout: { personal },
    projectionsByEvent: Object.fromEntries(
      Object.entries(projects).map(([type, count]) => [
        type,
        Array.from({ length: count }, () => ({})),
      ]),
    ),
  }) as unknown as ReadModelRuntime;

const servingRow = (digest: string): string => `read-models:serving:${digest}`;

const deployment = async () => {
  const storage = await memory().createStorage();
  const clock = createFixedClock(START);
  const code = (digest: string | null) => createServing({ storage, digest, clock });
  return { storage, clock, code, rows: () => storage.checkpointStore.list() };
};

describe("scrubbedReadModels", () => {
  it("takes a read model whose view states it holds no personal data at its word", () => {
    const registry = {
      readModels: {
        totals: { view: { holdsPersonalData: false } },
        customers: { view: {} },
      },
    } as unknown as Pick<Registry, "readModels">;
    const byName = { totals: readModel("totals"), customers: readModel("customers") };
    expect(
      scrubbedReadModels({ registry, readModels: { byName } }).map(({ name }) => name),
    ).toEqual(["customers"]);
  });
});

describe("servingDigest", () => {
  it("names nothing for code with no read model to judge", () => {
    expect(servingDigest([])).toBeNull();
  });

  it("names read models alike whatever order they and the types they project come in", () => {
    const one = servingDigest([
      readModel("lengths", { projects: { "customer.AddressSet": 1, "customer.NicknameSet": 2 } }),
      readModel("customers", { personal: ["email"] }),
    ]);
    expect(
      servingDigest([
        readModel("customers", { personal: ["name"] }),
        readModel("lengths", {
          projects: { "customer.NicknameSet": 1, "customer.AddressSet": 1, "customer.Left": 0 },
        }),
      ]),
    ).toBe(one);
  });

  it("tells apart a read model that holds personal fields, projects another type, or is another", () => {
    const base = servingDigest([readModel("lengths", { projects: { "customer.AddressSet": 1 } })]);
    const others = [
      [readModel("lengths", { personal: ["email"], projects: { "customer.AddressSet": 1 } })],
      [readModel("lengths", { projects: { "customer.AddressSet": 1, "customer.NicknameSet": 1 } })],
      [readModel("lengths", { projects: { "customer.NicknameSet": 1 } })],
      [readModel("sizes", { projects: { "customer.AddressSet": 1 } })],
    ].map(servingDigest);
    expect(new Set([base, ...others]).size).toBe(5);
  });
});

describe("createServing", () => {
  it("renews its row for a lease once half of it is spent, and never earlier than another instance did", async () => {
    const { storage, clock, code } = await deployment();
    const serving = code("a");
    await serving.renew();
    expect(await storage.checkpointStore.get(servingRow("a"))).toBe(START.getTime() + LEASE_MS);

    await storage.checkpointStore.remove(servingRow("a"));
    clock.advance(LEASE_MS / 2 - 1);
    await serving.renew();
    expect(await storage.checkpointStore.get(servingRow("a"))).toBe(0);
    clock.advance(1);
    await serving.renew();
    expect(await storage.checkpointStore.get(servingRow("a"))).toBe(
      clock.now().getTime() + LEASE_MS,
    );

    const ahead = clock.now().getTime() + 10 * LEASE_MS;
    await storage.checkpointStore.set(servingRow("a"), ahead);
    await code("a").renew();
    expect(await storage.checkpointStore.get(servingRow("a"))).toBe(ahead);
  });

  it("renews at once after the database went back to a copy", async () => {
    const { storage, code } = await deployment();
    const serving = code("a");
    await serving.renew();
    await storage.checkpointStore.remove(servingRow("a"));
    serving.restored();
    await serving.renew();
    expect(await storage.checkpointStore.get(servingRow("a"))).toBe(START.getTime() + LEASE_MS);
  });

  it("writes nothing for code with no read model to judge", async () => {
    const { code, rows } = await deployment();
    const serving = code(null);
    await serving.renew();
    await serving.passed(7);
    expect(await rows()).toEqual([]);
  });

  it("is behind a redaction while code serving read models that have not passed it renews its row", async () => {
    const { clock, code } = await deployment();
    const older = code("a");
    const newer = code("b");
    await newer.renew();
    await older.passed(7);
    expect(await older.behind(7)).toBe(true);

    await newer.passed(7);
    expect(await older.behind(7)).toBe(false);
    expect(await older.behind(9)).toBe(true);

    clock.advance(LEASE_MS);
    expect(await older.behind(9)).toBe(false);
  });

  it("decides a redaction's scrub, writing what it records, only while no code renewing its row is behind it", async () => {
    const { storage, clock, code } = await deployment();
    const settling = code("a");
    const back = code("b");
    await back.renew();
    const recorded: number[] = [];
    const record = async (checkpoints: { set: (row: string, at: number) => Promise<void> }) => {
      recorded.push(7);
      await checkpoints.set("recorded", 7);
    };
    expect(await settling.decide(7, record)).toBe(false);
    expect(recorded).toEqual([]);

    await back.passed(7);
    expect(await settling.decide(7, record)).toBe(true);
    expect(await storage.checkpointStore.get("recorded")).toBe(7);

    clock.advance(LEASE_MS);
    expect(await settling.decide(9, record)).toBe(true);
  });

  it("counts itself served since its first renewal, and anew once a renewal came too late to keep the row ahead", async () => {
    const { clock, code } = await deployment();
    const serving = code("a");
    expect(serving.servedSince(clock.now().getTime())).toBeNull();
    await serving.renew();
    expect(serving.servedSince(clock.now().getTime())).toBe(START.getTime());

    clock.advance(LEASE_MS / 2);
    await serving.renew();
    expect(serving.servedSince(clock.now().getTime())).toBe(START.getTime());

    clock.advance((3 * LEASE_MS) / 4);
    expect(serving.servedSince(clock.now().getTime())).toBeNull();
    await serving.renew();
    expect(serving.servedSince(clock.now().getTime())).toBe(clock.now().getTime());

    serving.restored();
    expect(serving.servedSince(clock.now().getTime())).toBeNull();
    expect(code(null).servedSince(clock.now().getTime())).toBeNull();
  });

  it("forgets what code passed of a redaction once it is settled, and only of it", async () => {
    const { code, rows } = await deployment();
    const serving = code("a");
    await serving.renew();
    await serving.passed(7);
    await serving.passed(9);
    await serving.settled(7);
    expect((await rows()).map(({ subscriber }) => subscriber).sort()).toEqual([
      "read-models:scrubbed:9:a",
      servingRow("a"),
    ]);
  });

  it("removes the rows of code no instance renewed for an expiry past its lease as it renews its own", async () => {
    const { storage, clock, code, rows } = await deployment();
    const gone = code("a");
    await gone.renew();
    await gone.passed(7);
    await storage.checkpointStore.set("read-models:scrubbed:9:c", 9);

    clock.advance(LEASE_MS + SERVING_EXPIRY_MS - 1);
    await code("b").renew();
    expect((await rows()).map(({ subscriber }) => subscriber).sort()).toEqual([
      "read-models:scrubbed:7:a",
      servingRow("a"),
      servingRow("b"),
    ]);

    clock.advance(1);
    await code("b").renew();
    expect((await rows()).map(({ subscriber }) => subscriber)).toEqual([servingRow("b")]);
  });
});
