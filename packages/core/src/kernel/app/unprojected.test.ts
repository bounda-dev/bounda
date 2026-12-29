import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import { createUnprojected, RECONCILED_UNPROJECTED } from "./unprojected.ts";

const eventOf = (aggregateId: string, version: number) => ({
  id: `${aggregateId}-${version}`,
  aggregateType: "bounda",
  aggregateId,
  version,
  person: aggregateId,
  type: "PersonalDataForgotten",
  schemaVersion: 1,
  payload: {},
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
  timestamp: "2026-11-09T09:00:00.000Z",
});

const setUp = async () => {
  const storage = await memory().createStorage();
  const positions = new Map([
    ["customers", 0],
    ["orders", 0],
  ]);
  const instance = () =>
    createUnprojected({
      checkpoints: storage.checkpointStore,
      subscribers: () => [
        { name: "customers", kind: "projection" },
        { name: "orders", kind: "projection" },
        { name: "mailer", kind: "policy" },
      ],
      positionOf: async (name) => positions.get(name) ?? 0,
    });
  const append = (over: Pick<typeof storage, "transact">, person: string) =>
    over.transact(({ eventStore }) =>
      eventStore.append({
        aggregateType: "bounda",
        aggregateId: person,
        expectedVersion: 0,
        events: [eventOf(person, 1)],
      }),
    );
  const row = () => storage.checkpointStore.get(RECONCILED_UNPROJECTED);
  return { storage, positions, instance, append, row };
};

describe("createUnprojected", () => {
  it("tells another instance what was committed until every read model projected it", async () => {
    const { storage, positions, instance, append, row } = await setUp();
    const committing = instance();
    await append(committing.over(storage), "ana");
    await append(committing.over(storage), "bob");
    expect(committing.known()).toBe(true);
    expect(await row()).toBe(2);

    const next = instance();
    expect(next.known()).toBe(false);
    expect(await next.settle()).toBe(true);
    expect(next.known()).toBe(true);
    positions.set("customers", 2);
    positions.set("orders", 1);
    expect(await next.settle()).toBe(true);
    expect(await row()).toBe(2);
    positions.set("orders", 2);
    expect(await next.settle()).toBe(false);
    expect(next.known()).toBe(false);
    expect(await row()).toBe(0);
  });

  it("keeps nothing of a transaction that appended nothing, or that did not commit", async () => {
    const { storage, instance, append, row } = await setUp();
    const unprojected = instance();
    await unprojected.over(storage).transact(async () => undefined);
    await append(storage, "ana");
    // The stream moved: its append is refused.
    await expect(append(unprojected.over(storage), "ana")).rejects.toThrow();
    await expect(
      unprojected.over(storage).transact(async ({ eventStore }) => {
        await append({ transact: (work) => work({ eventStore } as never) }, "bob");
        throw new Error("the process died");
      }),
    ).rejects.toThrow("the process died");
    expect(unprojected.known()).toBe(false);
    expect(await row()).toBe(0);
    expect(await unprojected.settle()).toBe(false);
  });

  it("waits for a read model whose database cannot say where it stands", async () => {
    const { storage, append, row } = await setUp();
    const unprojected = createUnprojected({
      checkpoints: storage.checkpointStore,
      subscribers: () => [{ name: "customers", kind: "projection" }],
      positionOf: async () => {
        throw new Error("its database is down");
      },
    });
    await append(unprojected.over(storage), "ana");
    expect(await unprojected.settle()).toBe(true);
    expect(await row()).toBe(1);
  });

  it("leaves what is committed while it looks at the read models", async () => {
    const { storage, append, row } = await setUp();
    let late = true;
    const unprojected = createUnprojected({
      checkpoints: storage.checkpointStore,
      subscribers: () => [{ name: "customers", kind: "projection" }],
      positionOf: async () => {
        if (late) {
          late = false;
          await append(unprojected.over(storage), "bob");
        }
        return 1;
      },
    });
    await append(unprojected.over(storage), "ana");
    expect(await unprojected.settle()).toBe(true);
    expect(await row()).toBe(2);
    expect(unprojected.known()).toBe(true);
  });
});
