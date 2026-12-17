import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent, testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { parseRetention, type RetentionInput } from "../../contracts/duration.ts";
import { ForgetLedgerUnavailableError, TenantFrozenError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { createRecordingLogger } from "../test-support.ts";
import {
  type CreateDeclarationAcceptanceArgs,
  createDeclarationAcceptance,
  keepingOf,
} from "./accepted-declaration.ts";
import { buildPersonalCategories, type PersonalCategories } from "./categories.ts";

const START = "2026-03-01T00:00:00.000Z";
const said = { purposes: ["Serve the person"], sources: ["data-subject"] };

interface Declared {
  readonly basis?: string;
  readonly retention?: RetentionInput;
  readonly app?: RetentionInput | null;
  readonly name?: string;
}

const declaring = ({
  basis = "contract",
  retention = "1y",
  app = null,
  name = "orders",
}: Declared = {}): PersonalCategories =>
  buildPersonalCategories({
    module: {
      automatedDecisions: {},
      categories: { [name]: { basis, retention, ...said } },
    } as unknown as PersonalDataModule,
    retention: app === null ? null : parseRetention(app),
  });

// A database that holds data of each category, and its ledger.
const opened = async (
  holding: readonly string[] = ["orders"],
): Promise<{ storage: Storage; ledger: ForgetLedger }> => {
  const adapter = memory();
  const storage = await adapter.createStorage();
  await storage.eventStore.append({
    aggregateType: "customer",
    aggregateId: "c-1",
    expectedVersion: 0,
    events: [
      pendingEvent({ aggregateType: "customer", aggregateId: "c-1", version: 1, type: "ordered" }),
    ],
  });
  for (const category of holding)
    await storage.personalKeys.add("c-1", category, testPersonalKey(category));
  const ledger = await adapter.createForgetLedger({ tenant: "default" });
  return { storage, ledger };
};

const at = (
  categories: PersonalCategories,
  { storage, ledger }: Pick<CreateDeclarationAcceptanceArgs, "storage" | "ledger">,
  {
    now = START,
    ...rest
  }: Partial<CreateDeclarationAcceptanceArgs> & { readonly now?: string } = {},
) =>
  createDeclarationAcceptance({
    storage,
    ledger,
    categories,
    clock: createFixedClock(new Date(now)),
    logger: createRecordingLogger().logger,
    ...rest,
  });

const LATER = "2026-04-01T00:00:00.000Z";

describe("what a declaration keeps for less than the database accepted", () => {
  it.each<readonly [RetentionInput, RetentionInput, boolean]>([
    ["2y", "1y", true],
    ["1y", "2y", false],
    ["12mo", "1y", false],
    // A month lasts from 28 to 31 days, and a year 365 or 366.
    ["30d", "1mo", true],
    ["1mo", "30d", true],
    ["1mo", "31d", false],
    ["28d", "1mo", false],
    ["1y", "365d", true],
    ["1y", "366d", false],
    ["365d", "1y", false],
    ["366d", "1y", true],
  ])("a retention of %s that becomes %s waits: %s", async (accepted, declared, waits) => {
    const database = await opened();
    await at(declaring({ retention: accepted }), database).settle();
    const acceptance = at(declaring({ retention: declared }), database);
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(waits ? 1 : 0);
    const accepting = await database.storage.acceptedDeclaration.get();
    expect(accepting?.categories.orders?.retention).toEqual(
      parseRetention(waits ? accepted : declared),
    );
  });

  it("waits for a retention of the app where there was none, and not for none where there was one", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    const acceptance = at(declaring({ app: "30d" }), database);
    await acceptance.settle();
    expect(await acceptance.changes()).toEqual([
      {
        category: DEFAULT_PERSONAL_CATEGORY,
        acceptedAt: START,
        retention: { accepted: null, declared: "30d" },
        erasedBy: [],
      },
    ]);
    await acceptance.accept();
    await at(declaring(), database).settle();
    expect(await at(declaring({ app: "30d" }), database).changes()).toHaveLength(1);
  });

  it("is accepted by itself for a category no key was ever given in, and for the default one while no event was stored", async () => {
    const { storage, ledger } = await opened([]);
    await at(declaring({ retention: "2y" }), { storage, ledger }).settle();
    const acceptance = at(declaring(), { storage, ledger });
    await acceptance.settle();
    expect(await acceptance.changes()).toEqual([]);

    const adapter = memory();
    const empty = { storage: await adapter.createStorage(), ledger: null };
    await at(declaring(), empty).settle();
    const shorter = at(declaring({ app: "30d" }), empty);
    await shorter.settle();
    expect(await shorter.changes()).toEqual([]);
  });

  it("tells a category named as a property of every object from one never accepted", async () => {
    const database = await opened(["constructor"]);
    const acceptance = at(declaring({ name: "constructor" }), database);
    expect(await acceptance.changes()).toEqual([]);
    await acceptance.settle();
    expect(
      await at(declaring({ name: "constructor", retention: "1d" }), database).changes(),
    ).toMatchObject([{ category: "constructor" }]);
  });

  it("takes in what it keeps longer while the rest waits, and leaves other code's categories as they are", async () => {
    const database = await opened();
    await at(declaring({ basis: "legal-obligation" }), database).settle();
    await at(declaring({ name: "other" }), database).settle();
    await at(declaring({ retention: "2y" }), database, { now: LATER }).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories).toMatchObject({
      orders: {
        retention: { months: 24, ms: 0 },
        survivesRequest: true,
        survivesObjection: true,
        acceptedAt: LATER,
      },
      other: { retention: { months: 12, ms: 0 }, acceptedAt: START },
    });
  });

  it("warns at the start while something waits, naming it", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    const { logger, entries } = createRecordingLogger();
    const acceptance = at(declaring({ retention: "1d" }), database, { logger });
    await acceptance.settle();
    expect(entries).toEqual([
      expect.objectContaining({ level: "warn", fields: { categories: ["orders"] } }),
    ]);
  });
});

describe("accepting it", () => {
  const waiting = async () => {
    const database = await opened();
    await at(declaring({ basis: "legal-obligation" }), database).settle();
    return database;
  };

  it("is told before the first write, and writes nothing while nothing waits", async () => {
    const database = await waiting();
    const told: string[] = [];
    const ledger: ForgetLedger = {
      ...database.ledger,
      raiseMark: async (name, mark) => {
        told.push("mark");
        return database.ledger.raiseMark(name, mark);
      },
    };
    const acceptance = at(declaring(), { ...database, ledger });
    expect(await acceptance.accept(() => told.push("changing"))).toHaveLength(1);
    expect(told).toEqual(["changing", "mark"]);
    expect(await acceptance.accept(() => told.push("changing"))).toEqual([]);
    expect(told).toHaveLength(2);
  });

  it("accepts nothing when the ledger does not take it", async () => {
    const database = await waiting();
    const down = new Error("the ledger is down");
    const acceptance = at(declaring(), {
      ...database,
      ledger: { ...database.ledger, raiseMark: () => Promise.reject(down) },
    });
    const refused = await acceptance.accept().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgetLedgerUnavailableError);
    expect(refused).toMatchObject({ cause: down });
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it("rejects as the fence does when the database or the ledger is frozen", async () => {
    const database = await waiting();
    const frozen = { state: "frozen", tenant: "default", since: START } as const;
    await database.ledger.fence.set(frozen);
    const acceptance = at(declaring(), database);
    await expect(acceptance.accept()).rejects.toThrow(TenantFrozenError);
    await database.storage.fence.set(frozen);
    const ledger = { ...database.ledger, raiseMark: () => Promise.reject(new Error("reached")) };
    await expect(at(declaring(), { ...database, ledger }).accept()).rejects.toThrow(
      TenantFrozenError,
    );
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it("holds once the ledger took it, though the process stopped before the database did", async () => {
    const database = await waiting();
    const stopped = new Error("the process stopped");
    const storage: Storage = {
      ...database.storage,
      transact: () => Promise.reject(stopped),
    };
    await expect(at(declaring(), { ...database, storage }, { now: LATER }).accept()).rejects.toBe(
      stopped,
    );
    const restarted = at(declaring(), database, { now: "2026-05-01T00:00:00.000Z" });
    expect(await restarted.changes()).toHaveLength(1);
    await restarted.settle();
    expect(await restarted.changes()).toEqual([]);
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders?.acceptedAt).toBe(
      LATER,
    );
  });

  it("does not count what was accepted before the database last accepted more, nor another rule's", async () => {
    const database = await waiting();
    await at(declaring(), database).accept();
    await at(declaring({ basis: "legal-obligation" }), database, { now: LATER }).settle();
    for (const declared of [declaring(), declaring({ retention: "1d" })]) {
      const acceptance = at(declared, database, { now: "2026-05-01T00:00:00.000Z" });
      await acceptance.settle();
      expect(await acceptance.changes()).toHaveLength(1);
    }
  });

  it("counts what a former ledger holds, and waits while one cannot be read", async () => {
    const database = await waiting();
    const before = (await waiting()).ledger;
    const elsewhere = await waiting();
    await at(declaring(), { ...elsewhere, ledger: before }, { now: LATER }).accept();

    const { logger, entries } = createRecordingLogger();
    const down = new Error("the former ledger is down");
    const unread = at(declaring(), database, {
      logger,
      formers: async () => ({ ledgers: [], failure: { error: down } }),
    });
    await unread.settle();
    expect(await unread.changes()).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "error",
      fields: { errorMessage: "the former ledger is down" },
    });

    const read = at(declaring(), database, {
      formers: async () => ({ ledgers: [{ ledger: before }], failure: null }),
    });
    await read.settle();
    expect(await read.changes()).toEqual([]);
  });

  it("keeps when the rule in force was accepted while a ledger cannot be read, for what it holds to count later", async () => {
    const database = await waiting();
    const changed = declaring({ retention: "2y" });
    const unreadable = {
      ...database.ledger,
      readMark: () => Promise.reject(new Error("the ledger is down")),
    };
    await at(changed, { ...database, ledger: unreadable }, { now: LATER }).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders).toMatchObject({
      retention: { months: 24, ms: 0 },
      acceptedAt: START,
    });
  });

  it("goes past a time in force later than the clock's", async () => {
    const database = await opened();
    await at(declaring({ retention: "2y" }), database, { now: LATER }).settle();
    await at(declaring(), database).accept();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders?.acceptedAt).toBe(
      "2026-04-01T00:00:00.001Z",
    );
  });

  it("leaves waiting what other code came to keep for longer meanwhile", async () => {
    const database = await waiting();
    const ledger: ForgetLedger = {
      ...database.ledger,
      raiseMark: async (name, mark) => {
        await at(declaring({ basis: "legal-obligation", retention: "6y" }), database, {
          now: LATER,
        }).settle();
        return database.ledger.raiseMark(name, mark);
      },
    };
    const acceptance = at(declaring(), { ...database, ledger });
    expect(await acceptance.accept()).toEqual([]);
    expect(await acceptance.changes()).toMatchObject([
      { retention: { accepted: "6y", declared: "1y" }, erasedBy: ["requested", "objection"] },
    ]);
  });

  it("resolves to what two calls at once accepted, each whole", async () => {
    const database = await waiting();
    const [one, other] = [at(declaring(), database), at(declaring(), database)];
    const [first, second] = await Promise.all([one.accept(), other.accept()]);
    expect(first).toHaveLength(1);
    expect(second.length).toBeLessThanOrEqual(1);
    expect(await one.changes()).toEqual([]);
  });
});

describe("keepingOf", () => {
  it("keeps what either declaration keeps, until the later end of both", async () => {
    const { storage, ledger } = await opened();
    await at(declaring({ basis: "legal-obligation" }), { storage, ledger }).settle();
    const keeping = await keepingOf(storage, declaring({ retention: "2y" }));
    const start = Date.parse(START);
    expect(keeping.outliving).toEqual(["orders"]);
    expect(keeping.keeps("orders", "requested")).toBe(true);
    expect(keeping.keeps("orders", "objection")).toBe(true);
    expect(keeping.endOf("orders", start)).toBe(Date.parse("2028-03-01T00:00:00.000Z"));
    expect(keeping.startOf("orders", Date.parse("2028-03-01T00:00:00.000Z"))).toBe(start);
    const shorter = await keepingOf(storage, declaring({ retention: "1d" }));
    expect(shorter.endOf("orders", start)).toBe(Date.parse("2027-03-01T00:00:00.000Z"));
    expect(shorter.startOf("orders", Date.parse("2027-03-01T00:00:00.000Z"))).toBe(start);
  });

  it("never ends what only other code declares, nor what either keeps without end", async () => {
    const { storage, ledger } = await opened();
    await at(declaring(), { storage, ledger }).settle();
    const start = Date.parse(START);
    const other = await keepingOf(storage, declaring({ name: "other" }));
    expect(other.endOf("orders", start)).toBe(Number.POSITIVE_INFINITY);
    const app = await keepingOf(storage, declaring({ app: "30d" }));
    expect(app.endOf(DEFAULT_PERSONAL_CATEGORY, start)).toBe(Number.POSITIVE_INFINITY);
    expect(app.startOf(DEFAULT_PERSONAL_CATEGORY, start)).toBeNull();
  });
});
