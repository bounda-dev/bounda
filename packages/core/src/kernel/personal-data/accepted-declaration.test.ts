import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type {
  AcceptedCategory,
  AcceptedDeclaration,
  AcceptedField,
  AcceptedFieldPlace,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent, testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { parseRetention, type RetentionInput } from "../../contracts/duration.ts";
import { ForgetLedgerUnavailableError, TenantFrozenError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import { gdpr } from "../laws/gdpr.ts";
import type { Law } from "../laws/law.ts";
import { createRecordingLogger, keepsNothing, lawSaying, under } from "../test-support.ts";
import {
  acceptedFieldOf,
  type CreateDeclarationAcceptanceArgs,
  categoryAt,
  categoryRuleAt,
  clearAt,
  createDeclarationAcceptance,
  fieldPlace,
  keepingOf,
  kindsEverIn,
  leftWaiting,
  waitingMovesOf,
  walkedAhead,
  walkedFields,
  withEnded,
} from "./accepted-declaration.ts";
import { buildPersonalCategories, type PersonalCategories } from "./categories.ts";
import { endedWalks, readDeclarationLedger, wentFurther } from "./declaration-ledger.ts";
import { inPlace, movedOn, movedTo, whereaboutsOf } from "./field-moves.ts";

const START = "2026-03-01T00:00:00.000Z";
const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

interface Declared {
  readonly holds?: readonly PersonalDataKind[];
  readonly basis?: string;
  readonly retention?: RetentionInput;
  readonly app?: RetentionInput | null;
  readonly name?: string;
  readonly laws?: readonly Law[];
}

const declaring = ({
  basis = "contract",
  retention = "1y",
  app = null,
  name = "orders",
  laws = [gdpr],
  holds,
}: Declared = {}): PersonalCategories =>
  buildPersonalCategories({
    module: under(
      {
        automatedDecisions: {},
        categories: {
          [name]: { basis, retention, ...said, ...(holds === undefined ? {} : { holds }) },
        },
      } as unknown as PersonalDataModule,
      laws,
    ),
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
    walkAll: async () => undefined,
    storage,
    ledger,
    categories,
    newKeys: { storedIn: () => true },
    clock: createFixedClock(new Date(now)),
    logger: createRecordingLogger().logger,
    ...rest,
  });

const LATER = "2026-04-01T00:00:00.000Z";

const copyOf = async ({ storage }: { readonly storage: Storage }) => {
  const copy = await storage.acceptedDeclaration.get();
  return () =>
    storage.transact((transaction) =>
      transaction.acceptedDeclaration.put(copy ?? { categories: {} }),
    );
};
const days = (count: number): { readonly now: string } => ({
  now: new Date(Date.parse(START) + count * 86_400_000).toISOString(),
});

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
        moved: null,
        laws: [],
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
      other: { retention: { months: 12, ms: 0 }, acceptedAt: "2026-03-01T00:00:00.001Z" },
    });
  });

  it("warns at the start while something waits, naming it", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    const { logger, entries } = createRecordingLogger();
    const acceptance = at(declaring({ retention: "1d" }), database, { logger });
    await acceptance.settle();
    await acceptance.settle();
    expect(entries).toEqual([
      expect.objectContaining({ level: "warn", fields: { categories: ["orders"] } }),
    ]);
    await acceptance.accept();
    entries.length = 0;
    await acceptance.settle();
    expect(entries).toEqual([]);
  });

  it("warns of nothing at a start where nothing waits", async () => {
    const { logger, entries } = createRecordingLogger();
    await at(declaring(), await opened(), { logger }).settle();
    expect(entries).toEqual([]);
  });
});

// The database, where another instance does `meanwhile` before the first transaction.
const meanwhileOn = (storage: Storage, meanwhile: () => Promise<unknown>): Storage => {
  let done = false;
  return {
    ...storage,
    transact: async (work) => {
      if (!done) {
        done = true;
        await meanwhile();
      }
      return storage.transact(work);
    },
  };
};

describe("when a declaration is accepted", () => {
  const orders = async ({ storage }: { readonly storage: Storage }) =>
    (await storage.acceptedDeclaration.get())?.categories.orders;

  it("is past what the database accepted, though the clock is behind", async () => {
    const database = { ...(await opened()), ledger: null };
    await at(declaring(), database).settle();
    await at(declaring({ retention: "2y" }), database, days(-10)).settle();
    expect((await orders(database))?.acceptedAt).toBe("2026-03-01T00:00:00.001Z");
  });

  it("is past what the ledger holds and a restored copy lacks, though the clock is behind", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    const restore = await copyOf(database);
    await at(declaring({ retention: "6y" }), database, days(10)).settle();
    await restore();
    await at(declaring({ name: "other" }), database).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories.other?.acceptedAt).toBe(
      new Date(Date.parse(days(10).now) + 1).toISOString(),
    );
  });

  it("records the kinds though another instance accepted the same rules meanwhile", async () => {
    const database = await opened();
    const storage = meanwhileOn(database.storage, () =>
      at(declaring({ holds: [] }), database).settle(),
    );
    await at(declaring(), { ...database, storage }).settle();
    expect((await database.storage.acceptedDeclaration.get())?.kinds).toEqual({
      orders: ["identifiers"],
    });
  });

  it("is not written again once another instance took it from the ledger meanwhile", async () => {
    const database = await opened();
    await at(declaring({ retention: "30d" }), database).settle();
    const restore = await copyOf(database);
    const longer = declaring({ retention: "6y" });
    await at(longer, database, days(1)).settle();
    await restore();
    let puts = 0;
    const counted: Storage = {
      ...database.storage,
      transact: (work) =>
        database.storage.transact((transaction) =>
          work({
            ...transaction,
            acceptedDeclaration: {
              ...transaction.acceptedDeclaration,
              put: async (declaration) => {
                puts += 1;
                await transaction.acceptedDeclaration.put(declaration);
              },
            },
          }),
        ),
    };
    const storage = meanwhileOn(counted, () => at(longer, database, days(2)).settle());
    await at(longer, { ...database, storage }, days(3)).settle();
    expect(puts).toBe(0);
  });

  it("leaves what another instance took from the ledger and accepted past it meanwhile", async () => {
    const database = await opened();
    const shorter = declaring({ retention: "30d" });
    await at(shorter, database).settle();
    const restore = await copyOf(database);
    await at(declaring({ retention: "6y" }), database, days(1)).settle();
    await restore();
    const storage = meanwhileOn(database.storage, () => at(shorter, database, days(2)).accept());
    await at(shorter, { ...database, storage }, days(3)).settle();
    expect((await orders(database))?.retention).toEqual(parseRetention("30d"));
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
    expect(told).toEqual(["changing", ...Array(5).fill("mark")]);
    expect(await acceptance.accept(() => told.push("changing"))).toEqual([]);
    expect(told).toHaveLength(6);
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

  it("asks nothing more of a ledger that refused the change", async () => {
    const database = await waiting();
    const asked: string[] = [];
    let refused = false;
    const ledger: ForgetLedger = {
      ...database.ledger,
      readMark: (name) => {
        if (refused) asked.push(name);
        return database.ledger.readMark(name);
      },
      raiseMark: () => {
        refused = true;
        return Promise.reject(new Error("the ledger is down"));
      },
    };
    await expect(at(declaring(), { ...database, ledger }).accept()).rejects.toThrow(
      ForgetLedgerUnavailableError,
    );
    expect(asked).toEqual([]);
  });

  // A ledger that took the change and answers nothing from then on, as it ends by telling it how
  // far the walks went.
  const silentOnce = ({ ledger }: { readonly ledger: ForgetLedger }) => {
    let took = false;
    const silent: ForgetLedger = {
      ...ledger,
      readMark: (name) =>
        took ? Promise.reject(new Error("the ledger is down")) : ledger.readMark(name),
      raiseMark: async (name, mark) => {
        await ledger.raiseMark(name, mark);
        took ||= name === "personal-data:declaration";
      },
    };
    return { ledger: silent, took: () => took };
  };
  const untold = {
    level: "error",
    message: "the forget ledger was not told how far the walks of personal data went",
    fields: { errorMessage: "the ledger is down" },
  };

  it("accepts what the ledger took, though the ledger is then told nothing of the walks, and says so", async () => {
    const database = await waiting();
    const { logger, entries } = createRecordingLogger();
    const acceptance = at(declaring(), { ...database, ...silentOnce(database) }, { logger });
    expect(await acceptance.accept()).toHaveLength(1);
    expect(entries.filter(({ level }) => level === "error")).toMatchObject([untold]);
    expect(await at(declaring(), database).changes()).toEqual([]);
  });

  it("rejects as the database did when the ledger is then told nothing of the walks either", async () => {
    const database = await waiting();
    const { logger, entries } = createRecordingLogger();
    const refusal = new Error("the database is down");
    const { ledger, took } = silentOnce(database);
    const storage: Storage = {
      ...database.storage,
      transact: (work) => (took() ? Promise.reject(refusal) : database.storage.transact(work)),
    };
    const acceptance = at(declaring(), { storage, ledger }, { logger });
    await expect(acceptance.accept()).rejects.toBe(refusal);
    expect(entries.filter(({ level }) => level === "error")).toMatchObject([untold]);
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
    let stopping = false;
    const storage: Storage = {
      ...database.storage,
      transact: (work) => (stopping ? Promise.reject(stopped) : database.storage.transact(work)),
    };
    const acceptance = at(declaring(), { ...database, storage }, { now: LATER });
    await acceptance.settle();
    stopping = true;
    await expect(acceptance.accept()).rejects.toBe(stopped);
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
    // A copy of the database from before the acceptance, and the ledger it has moved to since.
    const database = { ...(await waiting()), ledger: (await opened()).ledger };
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

  it("records no declaration of a database without one while a ledger cannot be read, which may hold one it lacks", async () => {
    const { storage, ledger } = await opened();
    const unreadable = {
      ...ledger,
      readMark: () => Promise.reject(new Error("the ledger is down")),
    };
    await at(declaring(), { storage, ledger: unreadable }).settle();
    const held = (await storage.acceptedDeclaration.get())?.categories ?? {};
    expect(Object.keys(held)).toEqual([]);
    await at(declaring(), { storage, ledger }).settle();
    expect(Object.keys((await storage.acceptedDeclaration.get())?.categories ?? {})).toEqual([
      DEFAULT_PERSONAL_CATEGORY,
      "orders",
    ]);
  });

  it("goes past a time in force later than the clock's", async () => {
    const database = await opened();
    await at(declaring({ retention: "2y" }), database, { now: LATER }).settle();
    await at(declaring(), database).accept();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders?.acceptedAt).toBe(
      "2026-04-01T00:00:00.001Z",
    );
  });

  it("does not count an acceptance made before the database accepted more by a clock that runs behind", async () => {
    const database = await waiting();
    await at(declaring(), database, { now: LATER }).accept();
    await at(declaring({ retention: "2y" }), database).settle();
    const acceptance = at(declaring(), database, { now: "2026-05-01T00:00:00.000Z" });
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it.each([
    ["later", LATER],
    ["earlier", START],
  ])(
    "leaves waiting what other code came to keep for longer meanwhile, by a clock that says %s",
    async (_, meanwhile) => {
      const database = await waiting();
      const ledger: ForgetLedger = {
        ...database.ledger,
        raiseMark: async (name, mark) => {
          await at(declaring({ basis: "legal-obligation", retention: "6y" }), database, {
            now: meanwhile,
          }).settle();
          return database.ledger.raiseMark(name, mark);
        },
      };
      const acceptance = at(
        declaring(),
        { ...database, ledger },
        { now: "2026-03-02T00:00:00.000Z" },
      );
      expect(await acceptance.accept()).toEqual([]);
      expect(await acceptance.changes()).toMatchObject([
        {
          retention: { accepted: "6y", declared: "1y" },
          erasedBy: ["requested", "objection", "tenant"],
        },
      ]);
      await acceptance.settle();
      expect(await acceptance.changes()).toHaveLength(1);
    },
  );

  it("resolves to what two calls at once accepted, each whole", async () => {
    const database = await waiting();
    const [one, other] = [at(declaring(), database), at(declaring(), database)];
    const [first, second] = await Promise.all([one.accept(), other.accept()]);
    expect(first).toHaveLength(1);
    expect(second.length).toBeLessThanOrEqual(1);
    expect(await one.changes()).toEqual([]);
  });
});

describe("what the forget ledger holds of it", () => {
  const BY_LAW = declaring({ basis: "legal-obligation", retention: "6y" });
  const SHORT = declaring({ basis: "legal-obligation", retention: "30d" });

  // The database as a copy taken now puts it back.
  it("asks again in a copy from before a declaration accepted and then widened again", async () => {
    const database = await opened();
    const restore = await copyOf(database);
    await at(BY_LAW, database).settle();
    const later = await copyOf(database);
    await at(SHORT, database, days(1)).accept();
    await at(BY_LAW, database, days(2)).settle();
    for (const back of [restore, later]) {
      await back();
      const acceptance = at(SHORT, database, days(3));
      await acceptance.settle();
      expect(await acceptance.changes()).toMatchObject([
        { acceptedAt: days(2).now, retention: { accepted: "6y", declared: "30d" } },
      ]);
    }
  });

  it("counts the start of earlier code over a copy from before an acceptance, which then waits again", async () => {
    const database = await opened();
    await at(BY_LAW, database).settle();
    const restore = await copyOf(database);
    await at(SHORT, database, days(1)).accept();
    await restore();
    await at(BY_LAW, database, days(2)).settle();
    const acceptance = at(SHORT, database, days(200));
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it("takes back what the copy lacks of a category this code does not declare, and what keeps more", async () => {
    const database = await opened(["orders", "other"]);
    await at(declaring({ name: "other" }), database).settle();
    const restore = await copyOf(database);
    await at(declaring({ name: "other", retention: "9y" }), database, days(1)).settle();
    await restore();
    await at(BY_LAW, database, days(2)).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories).toMatchObject({
      other: { retention: { months: 108, ms: 0 }, acceptedAt: days(1).now },
      orders: { retention: { months: 72, ms: 0 }, acceptedAt: days(2).now },
    });
  });

  it.each(["1.1d", "6y", "90m"] as const)(
    "gives back a retention of %s as it was",
    async (retention) => {
      const database = await opened();
      const declared = declaring({ basis: "public-task", retention });
      await at(declared, database).settle();
      const held = (await database.storage.acceptedDeclaration.get())?.categories;
      await database.storage.transact((transaction) =>
        transaction.acceptedDeclaration.put({ categories: {} }),
      );
      await at(declared, database, days(2)).settle();
      expect((await database.storage.acceptedDeclaration.get())?.categories).toMatchObject(
        held as object,
      );
    },
  );

  it("holds a retention longer than a mark can say as one without end", async () => {
    const database = await opened();
    await at(declaring({ retention: Number.MAX_SAFE_INTEGER }), database).settle();
    await database.storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({ categories: {} }),
    );
    const acceptance = at(declaring(), database, days(1));
    await acceptance.settle();
    expect(await acceptance.changes()).toMatchObject([
      { retention: { accepted: null, declared: "1y" } },
    ]);
  });

  it("gives back to a copy every rule a category had since, whoever accepted it", async () => {
    const database = await opened();
    await at(SHORT, database).settle();
    const restoreFirst = await copyOf(database);
    await at(BY_LAW, database, days(1)).settle();
    await at(SHORT, database, days(2)).accept();
    const { categories } = (await database.storage.acceptedDeclaration.get()) ?? {};
    const retentions = [
      { retention: { months: 0, ms: 30 * 86_400_000 }, acceptedAt: START },
      { retention: { months: 72, ms: 0 }, acceptedAt: days(1).now },
    ];
    expect(categories?.orders).toMatchObject({ acceptedAt: days(2).now, before: retentions });
    await restoreFirst();
    await at(SHORT, database, days(3)).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders).toEqual(
      categories?.orders,
    );
  });

  it("keeps the rule only the copy knows of beside those the ledger holds", async () => {
    const database = await opened();
    await at(BY_LAW, database, days(1)).settle();
    await database.storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({
        categories: {
          orders: {
            retention: { months: 12, ms: 0 },
            survivesRequest: false,
            survivesObjection: false,
            survivesTenant: false,
            acceptedAt: START,
          },
        },
      }),
    );
    await at(BY_LAW, database, days(2)).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders).toMatchObject({
      acceptedAt: days(1).now,
      before: [{ retention: { months: 12, ms: 0 }, acceptedAt: START }],
    });
  });

  // The raise after which the ledger takes no more of an acceptance.
  it.each([1, 2, 3, 4, 5, 6, 7])(
    "holds an acceptance whole or not at all, failing at its raise %s, though a later change takes its time",
    async (failing) => {
      const database = await opened();
      const restoreFirst = await copyOf(database);
      await at(declaring({ app: "6y", retention: "6y" }), database).settle();
      const narrow = declaring({ app: "30d", retention: "30d" });
      let raised = 0;
      const ledger: ForgetLedger = {
        ...database.ledger,
        raiseMark: async (name, mark) => {
          raised += 1;
          if (raised === failing) throw new Error("the ledger is down");
          return database.ledger.raiseMark(name, mark);
        },
      };
      const restore = await copyOf(database);
      const accepting = at(narrow, { ...database, ledger }, days(1));
      if (failing === 7) await accepting.accept();
      else {
        await expect(accepting.accept()).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
      }
      expect(raised).toBe(Math.min(failing, 6));
      if (failing === 7) return;
      // A change accepted at the same time, and a copy from before it.
      await at(declaring({ app: "6y", name: "other" }), database, days(1)).settle();
      for (const back of [restore, restoreFirst]) {
        await back();
        const acceptance = at(narrow, database, days(3));
        await acceptance.settle();
        expect((await acceptance.changes()).map(({ category }) => category)).toEqual([
          DEFAULT_PERSONAL_CATEGORY,
          "orders",
        ]);
      }
    },
  );

  it("does not count an acceptance the database never took once earlier code started since", async () => {
    const database = await opened();
    await at(BY_LAW, database).settle();
    const storage: Storage = {
      ...database.storage,
      transact: () => Promise.reject(new Error("the process stopped")),
    };
    await expect(at(SHORT, { ...database, storage }, days(1)).accept()).rejects.toThrow();
    await at(BY_LAW, database, days(2)).settle();
    const acceptance = at(SHORT, database, days(90));
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it("takes at the next start what it could not take at one, which goes on", async () => {
    const database = await opened();
    const restore = await copyOf(database);
    const { logger, entries } = createRecordingLogger();
    const ledger: ForgetLedger = {
      ...database.ledger,
      raiseMark: () => Promise.reject(new Error("the ledger is down")),
    };
    await at(BY_LAW, { ...database, ledger }, { logger }).settle();
    expect(entries).toEqual([expect.objectContaining({ level: "error" })]);
    await at(BY_LAW, database, days(1)).settle();
    await restore();
    const acceptance = at(SHORT, database, days(2));
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(1);
  });

  it("reads the same from a ledger that keeps the highest value of a mark alone", async () => {
    const { storage, ledger: kept } = await opened();
    const { pruneMarks: _, ...rest } = kept;
    const ledger: ForgetLedger = {
      ...rest,
      readMark: async (name) => (await kept.readMark(name)).slice(0, 1),
    };
    await at(BY_LAW, { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(SHORT, { storage, ledger }, days(1)).accept();
    await at(declaring({ name: "other" }), { storage, ledger }, days(2)).settle();
    await restore();
    const acceptance = at(SHORT, { storage, ledger }, days(3));
    await acceptance.settle();
    expect(await acceptance.changes()).toEqual([]);
  });
});

describe("a ledger that cannot be read at a start", () => {
  const broken = async () => {
    const database = await opened();
    let down = true;
    const ledger: ForgetLedger = {
      ...database.ledger,
      readMark: (name) =>
        down ? Promise.reject(new Error("the ledger is down")) : database.ledger.readMark(name),
    };
    return {
      ...database,
      ledger,
      answers: () => {
        down = false;
      },
    };
  };

  it("leaves the database as it was, and rejects whoever would destroy something, until it answers", async () => {
    const database = await broken();
    await at(declaring({ retention: "6y" }), {
      ...database,
      ledger: { ...database.ledger, readMark: async () => [] },
    }).settle();
    const before = await database.storage.acceptedDeclaration.get();
    const { logger, entries } = createRecordingLogger();
    const acceptance = at(declaring({ retention: "9y" }), database, { logger, now: LATER });
    await acceptance.settle();
    expect(entries).toEqual([
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining("no personal data is destroyed until it is"),
      }),
    ]);
    expect(await database.storage.acceptedDeclaration.get()).toEqual(before);
    await expect(acceptance.current()).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNAVAILABLE",
      cause: new Error("the ledger is down"),
    });
    await expect(acceptance.accept()).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);

    database.answers();
    await acceptance.current();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders).toMatchObject({
      retention: { months: 108, ms: 0 },
    });
  });

  it("does not wait for a former store once the ledger in force holds one", async () => {
    const database = await opened();
    const formers = () =>
      Promise.resolve({ ledgers: [], failure: { error: new Error("the former one is gone") } });
    const first = at(declaring(), database, { formers });
    await first.settle();
    await expect(first.current()).rejects.toMatchObject({
      cause: new Error("the former one is gone"),
    });
    await at(declaring(), database).settle();
    await expect(first.current()).resolves.toBeUndefined();
  });
});

describe("a database that fails as it settles", () => {
  // A copy from while 30d was accepted, restored once 6y was, and code that declares 30d again.
  const restored = async () => {
    const database = await opened();
    const shorter = declaring({ retention: "30d" });
    await at(shorter, database).settle();
    const restore = await copyOf(database);
    await at(declaring({ retention: "6y" }), database, days(1)).settle();
    const failing = { read: false, write: false };
    const down = new Error("the database is locked");
    const storage: typeof database.storage = {
      ...database.storage,
      acceptedDeclaration: {
        get: () =>
          failing.read ? Promise.reject(down) : database.storage.acceptedDeclaration.get(),
      } as typeof database.storage.acceptedDeclaration,
      transact: (work) => (failing.write ? Promise.reject(down) : database.storage.transact(work)),
    };
    const { logger, entries } = createRecordingLogger();
    const acceptance = at(shorter, { ...database, storage }, { ...days(2), logger });
    await acceptance.settle();
    expect(await acceptance.changes()).toHaveLength(1);
    await acceptance.current();
    await restore();
    entries.length = 0;
    const keptDays = async () =>
      (await keepingOf(database.storage, shorter)).endOf("orders", 0) / 86_400_000;
    return { acceptance, failing, down, entries, keptDays };
  };

  it.each(["read", "write"] as const)(
    "rejects whoever would destroy something after a restore while it takes no %s, until it settles",
    async (which) => {
      const { acceptance, failing, down, entries, keptDays } = await restored();
      failing[which] = true;
      await expect(acceptance.settle()).rejects.toBe(down);
      expect(entries).toEqual([
        {
          level: "error",
          message: expect.stringContaining("the database could not take in"),
          fields: expect.objectContaining({ errorMessage: "the database is locked" }),
        },
      ]);
      expect(await keptDays()).toBe(30);
      await expect(acceptance.current()).rejects.toBe(down);
      await expect(acceptance.accept()).rejects.toBe(down);

      failing[which] = false;
      await acceptance.current();
      expect(await keptDays()).toBeGreaterThan(6 * 365);
    },
  );

  it("is not settled by one begun before that finishes after", async () => {
    const { acceptance, failing, down } = await restored();
    // Each reads the database first, before anything it waits for.
    const earlier = acceptance.settle();
    failing.read = true;
    const later = acceptance.settle();
    failing.read = false;
    await expect(later).rejects.toBe(down);
    await earlier;
    failing.read = true;
    await expect(acceptance.current()).rejects.toBe(down);
    failing.read = false;
    await expect(acceptance.current()).resolves.toBeUndefined();
  });

  it("settles first whoever would destroy something before any settle, as the thaw of a frozen start", async () => {
    const database = await opened();
    await at(declaring({ retention: "30d" }), database).settle();
    const longer = declaring({ retention: "6y" });
    await at(longer, database, days(1)).current();
    expect(
      (await database.storage.acceptedDeclaration.get())?.categories.orders?.retention,
    ).toMatchObject({ months: 72 });
  });

  it("settles again once it could not check what this instance stored", async () => {
    const { acceptance, failing, down } = await restored();
    await acceptance.settle();
    failing.read = true;
    await acceptance.stored([]);
    await expect(acceptance.current()).rejects.toBe(down);
    failing.read = false;
    await expect(acceptance.current()).resolves.toBeUndefined();
  });
});

describe("a category this instance first stores data of", () => {
  it("is kept as it declares, though other code found none held meanwhile", async () => {
    const database = await opened([]);
    const earlier = at(declaring({ retention: "6y" }), database);
    await earlier.settle();
    const next = at(declaring({ retention: "30d" }), database);
    await next.settle();
    expect(await next.changes()).toEqual([]);
    await database.storage.personalKeys.add("c-1", "orders", testPersonalKey("orders"));
    await at(declaring({ retention: "6y" }), database, {
      newKeys: { storedIn: () => false },
    }).stored([]);
    expect(await next.changes()).toEqual([]);
    await earlier.stored([]);
    expect(await next.changes()).toMatchObject([
      { retention: { accepted: "6y", declared: "30d" } },
    ]);
  });

  it("reads the ledger only when it keeps the data for longer than the database accepted", async () => {
    const database = await opened();
    await at(declaring({ retention: "6y" }), database).settle();
    const ledger = {
      ...database.ledger,
      readMark: () => Promise.reject(new Error("the ledger is down")),
    };
    const { logger, entries } = createRecordingLogger();
    await at(declaring({ retention: "30d" }), { ...database, ledger }, { logger }).stored([]);
    expect(entries).toEqual([]);
    const storage: Storage = {
      ...database.storage,
      acceptedDeclaration: {
        ...database.storage.acceptedDeclaration,
        get: () => Promise.reject(new Error("the database is down")),
      },
    };
    await at(declaring(), { ...database, storage }, { logger }).stored([]);
    expect(entries).toEqual([expect.objectContaining({ level: "error" })]);
  });
});

describe("what keeps more than the database accepted", () => {
  const lawKeeping = (obliged: boolean, request: boolean, objection: boolean): Law =>
    lawSaying("its-own", { keeps: () => ({ obliged, request, objection }) });

  it.each<readonly [string, Declared, Declared]>([
    ["longer by days alone", { retention: "30d" }, { retention: "60d" }],
    [
      "past a forgetting after an objection alone",
      { laws: [lawKeeping(false, false, false)] },
      { laws: [lawKeeping(false, false, true)] },
    ],
    [
      "past the tenant's forgetting alone",
      { laws: [lawKeeping(false, true, true)] },
      { laws: [lawKeeping(true, true, true)] },
    ],
  ])("is taken in at a start: %s", async (_, before, declared) => {
    const database = await opened();
    await at(declaring(before), database).settle();
    await at(declaring(declared), database, days(1)).settle();
    expect((await database.storage.acceptedDeclaration.get())?.categories.orders?.acceptedAt).toBe(
      days(1).now,
    );
  });

  it.each<readonly [string, Declared, Declared, string]>([
    ["a category without end", { app: "30d" }, {}, DEFAULT_PERSONAL_CATEGORY],
    ["a category it lacks", { name: "other" }, {}, "orders"],
  ])("is taken in once data is stored: %s", async (_, before, declared, category) => {
    const database = await opened();
    await at(declaring(before), database).settle();
    const { logger, entries } = createRecordingLogger();
    await at(declaring(declared), database, { ...days(1), logger }).stored([]);
    expect(entries).toEqual([]);
    expect(
      (await database.storage.acceptedDeclaration.get())?.categories[category]?.acceptedAt,
    ).toBe(days(1).now);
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

describe("a category that had other rules before", () => {
  const rule = { survivesObjection: false, survivesTenant: false };
  const kept = { ...rule, retention: null, survivesRequest: true, acceptedAt: days(3).now };
  const before = [
    { ...rule, retention: { months: 0, ms: 1 }, survivesRequest: false, acceptedAt: days(1).now },
    { ...rule, retention: { months: 1, ms: 0 }, survivesRequest: false, acceptedAt: days(2).now },
  ];

  it("was held, at a time, to the last accepted by then, and to the first before any", () => {
    const category = { ...kept, before };
    expect(categoryRuleAt(category, days(4).now)).toBe(category);
    expect(categoryRuleAt(category, days(3).now)).toBe(category);
    expect(categoryRuleAt(category, days(2.5).now)).toBe(before[1]);
    expect(categoryRuleAt(category, days(1).now)).toBe(before[0]);
    expect(categoryRuleAt(category, START)).toBe(before[0]);
    expect(categoryRuleAt(kept, START)).toBe(kept);
  });

  it("keeps for a forgetting what it kept when that was asked for, whatever the code declares", async () => {
    const database = await opened();
    await database.storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({ categories: { orders: { ...kept, before } } }),
    );
    const byLaw = declaring({ basis: "legal-obligation", retention: "6y" });
    const keeps = async (asked?: string) =>
      (await keepingOf(database.storage, byLaw, asked)).keeps("orders", "requested");
    expect(await keeps(days(2).now)).toBe(false);
    expect(await keeps(days(3).now)).toBe(true);
    expect(await keeps()).toBe(true);
  });
});

describe("where a database had what its copy holds in the clear", () => {
  const day = (of: number): string => `2026-03-0${of}T00:00:00.000Z`;
  const first = { categories: ["invoices"], acceptedAt: day(2) };

  it("is where the code marked the field first since, while what came after waits", () => {
    const field = { categories: ["invoices", "offers"], acceptedAt: day(4), before: [first] };
    expect(clearAt(field, day(1), 3)).toBe("invoices");
    expect(clearAt(field, day(3), 3)).toBe("offers");
  });

  it("is nowhere when the code marked the field nowhere else since", () => {
    const field = { categories: ["offers"], acceptedAt: day(4), before: [first] };
    expect(clearAt(field, day(4), 3)).toBeUndefined();
    expect(clearAt(field, day(5), 3)).toBeUndefined();
  });

  it("is where the first place took it when no walk is told of after a move", () => {
    const moved = { categories: ["archive"], acceptedAt: day(3) };
    expect(clearAt({ ...moved, before: [first] }, day(1), 9)).toBe("invoices");
    expect(clearAt({ ...moved, before: [first] }, day(2), 9)).toBe("archive");
  });

  it("is where a walk got to it, and where it was past there, while a move since waits for it", () => {
    const field = {
      categories: ["invoices", "archive", "offers"],
      acceptedAt: day(4),
      before: [first, { categories: ["archive"], acceptedAt: day(3), walked: 5 }],
    };
    expect(clearAt(field, day(1), 5)).toBe("archive");
    expect(clearAt(field, day(1), 6)).toBe("invoices");
  });

  it("was, at a time, where the last walk by then had taken it, and where the first did before any", () => {
    const field = {
      categories: ["offers"],
      acceptedAt: day(4),
      walked: 5,
      before: [first, { categories: ["archive"], acceptedAt: day(3), walked: 5 }],
    };
    const was = (asked: string) => clearAt(field, day(1), 5, asked);
    expect([1, 2, 3, 4, 5].map((of) => was(day(of)))).toEqual([
      "invoices",
      "invoices",
      "archive",
      "offers",
      "offers",
    ]);
    expect(clearAt(field, day(1), 6, day(5))).toBe("invoices");
  });
});

describe("a field moved to another category", () => {
  const FIELD = "event:customer.ordered:note";
  // `orders` keeps for a year what a request erases; `audits`, what the law keeps.
  const marking = (category: string, audited: RetentionInput = "30d"): PersonalCategories =>
    buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          orders: { basis: "contract", retention: "1y", ...said },
          audits: { basis: "legal-obligation", retention: audited, ...said },
        },
      } as unknown as PersonalDataModule,
      retention: null,
      fields: new Map([[FIELD, { name: "customer.ordered.note", category }]]),
    });

  it("keeps what is left where it came from as long as either keeps it, and the other category as it declares", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders"), { storage, ledger }).settle();
    await at(marking("audits"), { storage, ledger }).settle();
    expect((await storage.acceptedDeclaration.get())?.fields?.[FIELD]?.categories).toEqual([
      "orders",
      "audits",
    ]);
    const keeping = await keepingOf(storage, marking("audits"));
    const start = Date.parse(START);
    expect(keeping.keeps("orders", "requested")).toBe(true);
    expect(keeping.endOf("orders", start)).toBe(Date.parse("2027-03-01T00:00:00.000Z"));
    expect(keeping.endOf("audits", start)).toBe(Date.parse("2026-03-31T00:00:00.000Z"));
  });

  it("is accepted at once where it went when that keeps as much", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders", "2y"), { storage, ledger }).settle();
    await at(marking("audits", "2y"), { storage, ledger }).settle();
    expect((await storage.acceptedDeclaration.get())?.fields?.[FIELD]?.categories).toEqual([
      "audits",
    ]);
  });

  const fieldOf = async ({ storage }: { readonly storage: Storage }) =>
    (await storage.acceptedDeclaration.get())?.fields?.[FIELD];

  it("is listed with the others that wait by the category each moved to, as declared, then by the one it left", async () => {
    const law = { basis: "legal-obligation", retention: "6y", ...said };
    const over = (placed: Readonly<Record<string, string>>): PersonalCategories =>
      buildPersonalCategories({
        module: {
          laws: ["gdpr"],
          automatedDecisions: {},
          categories: {
            orders: { basis: "contract", retention: "1y", ...said },
            letters: { basis: "contract", retention: "1y", ...said },
            books: law,
            audits: law,
          },
        } as unknown as PersonalDataModule,
        retention: null,
        fields: new Map(
          Object.entries(placed).map(([name, category]) => [
            `event:customer.ordered:${name}`,
            { name: `customer.ordered.${name}`, category },
          ]),
        ),
      });
    const { storage, ledger } = await opened(["audits", "books"]);
    await at(over({ one: "audits", two: "books", three: "audits" }), { storage, ledger }).settle();
    const now = at(
      over({ one: "letters", two: "orders", three: "orders" }),
      { storage, ledger },
      days(1),
    );
    await now.settle();
    expect((await now.changes()).map(({ category, moved }) => [category, moved?.from])).toEqual([
      ["orders", "audits"],
      ["orders", "books"],
      ["letters", "audits"],
    ]);
  });

  it("remembers every place it was in, which a copy restored takes from the ledger", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders", "2y"), { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(marking("audits", "2y"), { storage, ledger }, days(1)).settle();
    const back = at(marking("orders", "2y"), { storage, ledger }, days(2));
    await back.settle();
    await back.accept();
    const before = [
      { categories: ["orders"], acceptedAt: START },
      { categories: ["audits"], acceptedAt: days(1).now },
      { categories: ["audits", "orders"], acceptedAt: days(2).now },
    ];
    const field = await fieldOf({ storage });
    expect(field).toMatchObject({ categories: ["orders"], before });

    await restore();
    await at(marking("orders", "2y"), { storage, ledger }, days(3)).settle();
    const { behind, ended, ...place } = field as AcceptedField;
    expect([behind, ended]).toEqual([{ audits: "orders" }, 0]);
    // The copy never held any of it there.
    expect(await fieldOf({ storage })).toEqual({
      ...place,
      before: [before[0], { ...before[1], fromLedger: true }, { ...before[2], fromLedger: true }],
      fromLedger: true,
    });
  });

  it("says a place is from the ledger in the write that takes it, and of none it accepted itself", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    const wrote: (AcceptedField | undefined)[] = [];
    const watched: Storage = {
      ...storage,
      transact: (work) =>
        storage.transact((transaction) =>
          work({
            ...transaction,
            acceptedDeclaration: {
              ...transaction.acceptedDeclaration,
              put: async (declaration) => {
                wrote.push(acceptedFieldOf(declaration, FIELD));
                await transaction.acceptedDeclaration.put(declaration);
              },
            },
          }),
        ),
    };
    await at(marking("orders", "2y"), { storage: watched, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(marking("audits", "2y"), { storage: watched, ledger }, days(1)).settle();
    // Nor when it starts again, or its ledger is another.
    await at(marking("audits", "2y"), { storage: watched, ledger }, days(2)).settle();
    const replaced = await memory().createForgetLedger({ tenant: "default" });
    await at(marking("audits", "2y"), { storage: watched, ledger: replaced }, days(3)).settle();
    await at(marking("orders", "2y"), { storage: watched, ledger: replaced }, days(4)).settle();
    expect(wrote.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(wrote)).not.toContain("fromLedger");
    wrote.length = 0;
    await restore();
    await at(marking("audits", "2y"), { storage: watched, ledger }, days(5)).settle();
    expect(wrote.length).toBeGreaterThan(0);
    for (const field of wrote) {
      expect(field).toMatchObject({ acceptedAt: days(1).now, fromLedger: true });
      expect(field?.before).toEqual([{ categories: ["orders"], acceptedAt: START }]);
    }
  });

  it("was, for a forgetting, where it was accepted to be last when that was asked for", () => {
    const places = [
      { categories: ["orders"], acceptedAt: days(1).now },
      { categories: ["orders", "audits"], acceptedAt: days(2).now },
    ];
    const field = { categories: ["audits"], acceptedAt: days(3).now, before: places };
    expect(fieldPlace(field)).toBe(field);
    expect(fieldPlace(field, days(3).now)).toBe(field);
    expect(fieldPlace(field, days(2.5).now)).toBe(places[1]);
    expect(fieldPlace(field, days(1).now)).toBe(places[0]);
    expect(fieldPlace(field, START)).toBe(places[0]);
    const { before: _, ...alone } = field;
    expect(fieldPlace(alone, START)).toBe(alone);
  });

  it("had a value where it was written, then wherever a move that did not wait took it", () => {
    // A walk went through position 5 in each place.
    const field = (...places: readonly (readonly [number, ...string[]])[]): AcceptedField => {
      const [last, ...before] = places
        .map(([day, ...held]) => ({ categories: held, acceptedAt: days(day).now, walked: 5 }))
        .reverse();
      return { ...(last as AcceptedField), before: before.reverse() };
    };
    const where = (
      of: AcceptedField,
      from: string,
      written: number,
      asked?: number,
      position = 5,
    ) =>
      categoryAt({
        field: of,
        from,
        written: days(written).now,
        position,
        asked: asked === undefined ? undefined : days(asked).now,
      });
    const moved = field([1, "a"], [2, "b"], [3, "b", "c"], [4, "c"]);
    expect([1, 2, 3, 4].map((asked) => where(moved, "a", 1, asked))).toEqual(["a", "b", "b", "c"]);
    expect(where(moved, "a", 1)).toBe("c");
    expect(where(moved, "a", 2, 3)).toBe("b");
    // Written once the move waited, in the category the code marked it in.
    expect(where(moved, "c", 3, 3)).toBe("c");
    expect(where(moved, "b", 3, 3)).toBe("b");
    // Back where it was, out of a category it waits to leave.
    expect(where(field([1, "a"], [2, "b"], [3, "b", "a"]), "a", 1, 3)).toBe("b");
    // Past where the walk went, it was where it had been, but for where the forgetting put it.
    expect([2, 3, 4].map((asked) => where(moved, "a", 1, asked, 6))).toEqual(["b", "c", "c"]);
    const undone = field([1, "a"], [2, "b"], [3, "b", "a"], [4, "b", "c"]);
    expect([5, 6].map((position) => where(undone, "a", 1, 3, position))).toEqual(["b", "a"]);
    // Found where a move went, it got there.
    expect(where(undone, "b", 1, 3, 6)).toBe("b");
    expect(where(field([1, "a"], [2, "b"], [3, "a", "b", "c"], [4, "d"]), "b", 1, 3, 6)).toBe("b");
    // Where the walk of where the field is now took it, which says nothing of before.
    const back = field([1, "a"], [2, "b"], [3, "a", "c"], [4, "b"]);
    expect(where({ ...back, walked: 6 }, "b", 1, 3, 6)).toBe("a");
    expect(where(back, "b", 1, 3, 6)).toBe("c");
    // A name the code renamed another to counts as where every one it dropped then was: what is still
    // in one of those was there, unless the walk of where the field is now took it.
    const renamed: AcceptedField = {
      ...field([2, "b", "a"]),
      renamed: days(2).now,
      before: [{ categories: ["a", "b"], acceptedAt: days(1).now }],
    };
    expect([1, 3].map((asked) => where(renamed, "a", 1, asked, 6))).toEqual(["a", "a"]);
    expect([1, 3].map((asked) => where(renamed, "b", 1, asked, 6))).toEqual(["b", "b"]);
    expect(where({ ...renamed, walked: 6 }, "a", 1, 3, 6)).toBe("b");
    // Left alone by a forgetting that reached nothing where it was nor where the field was.
    const left = (...reached: readonly string[]) =>
      categoryAt({
        field: field([1, "a"], [2, "b"]),
        from: "a",
        written: days(1).now,
        position: 6,
        asked: days(2).now,
        reached: (category) => reached.includes(category),
      });
    expect([left("a"), left("b"), left("c")]).toEqual(["b", "b", "a"]);
    // Before anything is known of it.
    expect(where(field([2, "b", "a"], [3, "c"]), "a", 1, 2)).toBe("b");
    expect(where(field([2, "a"], [3, "c"]), "a", 1, 2)).toBe("a");
    expect(where({ categories: ["a"], acceptedAt: days(2).now }, "a", 1, 3)).toBe("a");
  });

  describe("whose walk ended", () => {
    type Database = Awaited<ReturnType<typeof opened>>;
    // The field in `audits` since day 1, its walk ended at position 7 as the database notes it; the
    // ledger of that day is the database's own unless another is given.
    const ended = async (database: Database, then: ForgetLedger = database.ledger) => {
      await at(marking("orders", "2y"), database).settle();
      await at(marking("audits", "2y"), { ...database, ledger: then }, days(1)).settle();
      const { behind: _, ended: __, ...field } = (await fieldOf(database)) as AcceptedField;
      const declaration: AcceptedDeclaration = {
        ...((await database.storage.acceptedDeclaration.get()) as AcceptedDeclaration),
        fields: { [FIELD]: { ...field, walked: 7 } },
      };
      await database.storage.transact((transaction) =>
        transaction.acceptedDeclaration.put(declaration),
      );
      return { declaration, field };
    };
    const toldBy = async (ledger: ForgetLedger) =>
      (await (await readDeclarationLedger({ ledger })).fields([FIELD], ["orders", "audits"])).get(
        FIELD,
      );
    const counting = (ledger: ForgetLedger) => {
      const raised: string[] = [];
      const counted: ForgetLedger = {
        ...ledger,
        raiseMark: (name, mark) => {
          raised.push(name);
          return ledger.raiseMark(name, mark);
        },
      };
      return { raised, ledger: counted };
    };
    const down: Pick<ForgetLedger, "raiseMark"> = {
      raiseMark: () => Promise.reject(new Error("the ledger is down")),
    };
    const now = marking("audits", "2y");

    it("tells the ledger how far it went in one mark, and nothing a second time", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      expect(await toldBy(database.ledger)).toEqual(field);
      const { raised, ledger } = counting(database.ledger);
      const acceptance = at(now, { ...database, ledger }, days(2));
      expect(await acceptance.walked(declaration)).toBe(true);
      expect(raised).toHaveLength(1);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
      expect(await acceptance.walked(declaration)).toBe(true);
      expect(raised).toHaveLength(1);
    });

    it("tells with it what it ended, once, and nothing of it from then on once another database told otherwise", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const saying = (says: Partial<AcceptedField>): AcceptedDeclaration => ({
        ...declaration,
        fields: { [FIELD]: { ...field, walked: 7, ...says } },
      });
      const { raised, ledger } = counting(database.ledger);
      const tell = (says: Partial<AcceptedField>) =>
        at(now, { ...database, ledger }, days(2)).walked(saying(says));
      const own = { whole: true, ended: 5, own: true } as const;
      await tell(own);
      await tell(own);
      expect(raised).toHaveLength(1);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7, ...own });
      // As another that ended it there, with less to walk, and with a value more to end.
      await tell({ ...own, walked: 6 });
      expect(raised).toHaveLength(1);
      await tell({ ...own, walked: 6, ended: 9 });
      expect(raised).toHaveLength(2);
      // Under how far the furthest went, as a ledger may keep the highest mark alone.
      const [mark, ...others] = await database.ledger.readMark(raised[1] ?? "");
      expect(others).toEqual([]);
      expect(mark).toEqual({ value: 7, raisedAt: field.acceptedAt });
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
      await tell(own);
      expect(raised).toHaveLength(2);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it("says nothing of what it ended where another that went less far told it otherwise", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const walked = { ...field, walked: 7, whole: true, ended: 5, own: true } as const;
      const { raised, ledger } = counting(database.ledger);
      await at(now, { ...database, ledger }, days(2)).walked({
        ...declaration,
        fields: { [FIELD]: walked },
      });
      const lower = { value: 6, raisedAt: field.acceptedAt };
      await database.ledger.raiseMark(raised[0] ?? "", { ...lower, ended: 5, endedOwn: true });
      expect(await toldBy(database.ledger)).toEqual(walked);
      await database.ledger.raiseMark(raised[0] ?? "", { ...lower, value: 5, ended: 0 });
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it.each<readonly [string, Partial<AcceptedField>]>([
      ["none of the field's", { whole: true, ended: 5 }],
      ["nothing it can tell", {}],
    ])("tells nothing of what it ended once another ended %s", async (_, says) => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const tell = (more: Partial<AcceptedField>) =>
        at(now, database, days(2)).walked({
          ...declaration,
          fields: { [FIELD]: { ...field, walked: 7, ...more } },
        });
      await tell({ whole: true, ended: 5, own: true });
      await tell(says);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it("tells what a walk that ended nothing says so of, and what a declaration is recorded with", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const none = { ...field, walked: 7, whole: true } as const;
      await at(now, database, days(2)).walked({ ...declaration, fields: { [FIELD]: none } });
      expect(await toldBy(database.ledger)).toEqual({ ...none, ended: 0 });
      const next = movedTo({ ...none, ended: 5, own: true }, ["orders"], days(3).now);
      await (await readDeclarationLedger(database)).record({
        ...declaration,
        fields: { [FIELD]: next },
      });
      const { behind: _, ended: __, ...told } = next;
      expect(await toldBy(database.ledger)).toEqual(told);
      expect(told.before?.at(-1)).toMatchObject({ whole: true, ended: 5, own: true });
    });

    it("tells a ledger that knew it to have left events in an older shape that it left none", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration: before, field } = await ended(database);
      const left = { ...field, walked: 7, skipped: { first: 2, last: 3, version: 1 } };
      // A change accepted while the walk had yet to go through those events again.
      const declaration: AcceptedDeclaration = {
        ...before,
        categories: {
          ...before.categories,
          orders: { ...(before.categories.orders as AcceptedCategory), acceptedAt: days(2).now },
        },
      };
      await (await readDeclarationLedger({ ledger: database.ledger })).record({
        ...declaration,
        fields: { [FIELD]: left },
      });
      expect(await toldBy(database.ledger)).toEqual(left);
      const { raised, ledger } = counting(database.ledger);
      const acceptance = at(now, { ...database, ledger }, days(3));
      expect(await acceptance.walked(declaration)).toBe(true);
      expect(raised).toHaveLength(1);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
      expect(await acceptance.walked(declaration)).toBe(true);
      expect(raised).toHaveLength(1);
    });

    it.each<readonly [string, Partial<AcceptedField>]>([
      ["left values where they were", { walked: 7, behind: { orders: "audits" } }],
      ["left events in an older shape", { walked: 7, skipped: { first: 2, last: 3, version: 1 } }],
      ["is yet to bring those of a copy", { walked: 7, brought: {} }],
      ["never began", {}],
    ])("tells nothing of one that %s", async (_, walk) => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const { raised, ledger } = counting(database.ledger);
      const cut = { ...declaration, fields: { [FIELD]: { ...field, ...walk } } };
      expect(await at(now, { ...database, ledger }, days(2)).walked(cut)).toBe(true);
      expect(raised).toEqual([]);
      expect(endedWalks(cut)).toBe(0);
    });

    it("tells nothing while the tenant's fence is not open, nor without a ledger", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      expect(await at(now, { ...database, ledger: null }, days(2)).walked(declaration)).toBe(false);
      await database.storage.fence.set({ state: "frozen", tenant: "default", since: START });
      const { raised, ledger } = counting(database.ledger);
      expect(await at(now, { ...database, ledger }, days(2)).walked(declaration)).toBe(false);
      expect(raised).toEqual([]);
      expect(await toldBy(database.ledger)).toEqual(field);
    });

    it("rejects when the ledger takes no mark, which is told the next time", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const ledger = { ...database.ledger, ...down };
      await expect(at(now, { ...database, ledger }, days(2)).walked(declaration)).rejects.toThrow(
        "the ledger is down",
      );
      expect(await at(now, database, days(2)).walked(declaration)).toBe(true);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it("records the declaration whole in a ledger that missed the change", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database, { ...database.ledger, ...down });
      expect(await toldBy(database.ledger)).toEqual({ categories: ["orders"], acceptedAt: START });
      expect(await at(now, database, days(2)).walked(declaration)).toBe(true);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
      expect((await readDeclarationLedger(database)).latest).toBe(Date.parse(days(1).now));
    });

    it("tells nothing over a ledger that holds a later change, where the field moved on", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      const later = movedTo(field, ["orders"], days(2).now);
      await (await readDeclarationLedger(database)).record({
        ...declaration,
        fields: { [FIELD]: later },
      });
      const { raised, ledger } = counting(database.ledger);
      expect(await at(now, { ...database, ledger }, days(3)).walked(declaration)).toBe(true);
      expect(raised).toEqual([]);
      const { behind: _, ended: __, ...told } = later;
      expect(await toldBy(database.ledger)).toEqual(told);
    });

    it("tells it under the latest change the ledger holds, of a field still where that one has it", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      // Another category's change, which the database never took.
      await (await readDeclarationLedger(database)).record({
        categories: {
          ...declaration.categories,
          orders: {
            ...(declaration.categories.orders as AcceptedCategory),
            acceptedAt: days(2).now,
          },
        },
        fields: { [FIELD]: field },
      });
      expect((await readDeclarationLedger(database)).latest).toBe(Date.parse(days(2).now));
      expect(await at(now, database, days(3)).walked(declaration)).toBe(true);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it("tells nothing of a place the ledger has under the same number, accepted at another time", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database);
      // As of a database that put the field there a day later, its walk less far.
      const theirs = { ...field, acceptedAt: days(2).now, walked: 3 };
      await (await readDeclarationLedger(database)).record({
        ...declaration,
        fields: { [FIELD]: theirs },
      });
      const { raised, ledger } = counting(database.ledger);
      expect(await at(now, { ...database, ledger }, days(3)).walked(declaration)).toBe(true);
      expect(raised).toEqual([]);
      expect(await toldBy(database.ledger)).toEqual(theirs);
    });

    it("reads two marks of a field whose walk the ledger already tells of", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration } = await ended(database);
      const read: string[] = [];
      const ledger: ForgetLedger = {
        ...database.ledger,
        readMark: (name) => {
          if (name.includes(FIELD)) read.push(name);
          return database.ledger.readMark(name);
        },
      };
      const acceptance = at(now, { ...database, ledger }, days(2));
      await acceptance.walked(declaration);
      read.length = 0;
      await acceptance.walked(declaration);
      expect(read).toHaveLength(2);
    });

    it("is told under the change the same reading recorded first", async () => {
      const database = await opened(["orders", "audits"]);
      const { declaration, field } = await ended(database, { ...database.ledger, ...down });
      const read = await readDeclarationLedger(database);
      await read.record({ ...declaration, fields: { [FIELD]: field } });
      expect(await toldBy(database.ledger)).toEqual(field);
      await read.walked(declaration);
      expect(await toldBy(database.ledger)).toEqual({ ...field, walked: 7 });
    });

    it("gives the walks that ended one digest, whatever the order of the fields", () => {
      const other = "event:customer.ordered:other";
      const place = { categories: ["audits"], acceptedAt: days(1).now };
      const of = (fields: Readonly<Record<string, AcceptedField>>) =>
        endedWalks({ categories: {}, fields });
      const both = of({ [FIELD]: { ...place, walked: 7 }, [other]: { ...place, walked: 3 } });
      expect(both).toBeGreaterThan(0);
      expect(of({ [other]: { ...place, walked: 3 }, [FIELD]: { ...place, walked: 7 } })).toBe(both);
      expect(of({ [FIELD]: { ...place, walked: 8 }, [other]: { ...place, walked: 3 } })).not.toBe(
        both,
      );
      expect(of({ [FIELD]: { ...place, walked: 7 } })).not.toBe(both);
      expect(
        of({
          [FIELD]: { ...place, acceptedAt: days(2).now, walked: 7 },
          [other]: { ...place, walked: 3 },
        }),
      ).not.toBe(both);
      // The same walks, in a declaration that changed since.
      expect(
        endedWalks({
          categories: {
            orders: {
              retention: null,
              survivesRequest: false,
              survivesObjection: false,
              survivesTenant: false,
              acceptedAt: days(3).now,
            },
          },
          fields: { [FIELD]: { ...place, walked: 7 }, [other]: { ...place, walked: 3 } },
        }),
      ).not.toBe(both);
      expect(of({ [FIELD]: place })).toBe(0);
      expect(endedWalks(null)).toBe(0);
      expect(endedWalks({ categories: {} })).toBe(0);
    });
  });

  describe("whose walk was cut short, in a copy of a database that went on", () => {
    const LEFT = { first: 2, last: 3, version: 1 };
    const behind = { orders: "audits" };
    const EARLIER: AcceptedFieldPlace = { categories: ["orders"], acceptedAt: days(-1).now };
    // The field in `audits` since day 1, and a ledger told on day 2 what its database held of that
    // place's walk; what the ledger tells went further than `held`, and the marks read to say so.
    const toldOf = async (walk: Pick<AcceptedField, "walked" | "skipped">) => {
      const database = await opened(["orders", "audits"]);
      await at(marking("orders", "2y"), database).settle();
      await at(marking("audits", "2y"), database, days(1)).settle();
      const { behind: _, ...field } = (await fieldOf(database)) as AcceptedField;
      const before = (await database.storage.acceptedDeclaration.get()) as AcceptedDeclaration;
      const declaration: AcceptedDeclaration = {
        ...before,
        categories: {
          ...before.categories,
          orders: { ...(before.categories.orders as AcceptedCategory), acceptedAt: days(2).now },
        },
      };
      await (await readDeclarationLedger(database)).record({
        ...declaration,
        fields: { [FIELD]: { ...field, ...walk } },
      });
      const read: string[] = [];
      const ledger: ForgetLedger = {
        ...database.ledger,
        readMark: (name) => {
          read.push(name);
          return database.ledger.readMark(name);
        },
      };
      const held = await readDeclarationLedger({ ledger });
      return {
        database,
        declaration,
        field,
        further: async (inDatabase: Partial<AcceptedField>) => {
          read.length = 0;
          const told = await held.further({ [FIELD]: { ...field, ...inDatabase } });
          return { told: told.get(FIELD), read: read.length };
        },
      };
    };

    it.each<
      readonly [
        string,
        Pick<AcceptedField, "walked" | "skipped">,
        Partial<AcceptedField>,
        Pick<AcceptedField, "walked" | "skipped"> | undefined,
        number,
      ]
    >([
      ["further than it holds", { walked: 7 }, { walked: 3, behind }, { walked: 7 }, 4],
      [
        "further, with the events that walk left in an older shape",
        { walked: 7, skipped: LEFT },
        { walked: 3, behind },
        { walked: 7, skipped: LEFT },
        4,
      ],
      [
        "as far with no event left in an older shape, where it holds some and nothing behind",
        { walked: 7 },
        { walked: 7, skipped: LEFT },
        { walked: 7 },
        4,
      ],
      ["as far, with values left behind alone", { walked: 7 }, { walked: 7, behind }, undefined, 1],
      [
        "as far, with the same events left in an older shape",
        { walked: 7, skipped: LEFT },
        { walked: 7, skipped: LEFT, behind },
        undefined,
        4,
      ],
      ["less far", { walked: 3 }, { walked: 7, behind }, undefined, 1],
      [
        "of no walk, where it holds events left before any",
        {},
        { skipped: LEFT, behind },
        undefined,
        3,
      ],
      [
        "further, of a place accepted at another time",
        { walked: 7 },
        { walked: 3, behind, acceptedAt: days(1.5).now },
        undefined,
        3,
      ],
      [
        "further, of a place accepted since its latest declaration",
        { walked: 7 },
        { walked: 3, behind, acceptedAt: days(3).now },
        undefined,
        0,
      ],
      [
        "further, where its values are being brought",
        { walked: 7 },
        { walked: 3, behind, brought: { orders: ["audits"] } },
        undefined,
        0,
      ],
      ["further, where its own walk ended", { walked: 7 }, { walked: 3 }, undefined, 0],
    ])("is told by the ledger %s", async (_, inLedger, inDatabase, told, read) => {
      const { further } = await toldOf(inLedger);
      expect(await further(inDatabase)).toEqual({ told, read });
    });

    // A ledger that never took a place the database was in, or took one it never was in, has
    // the place the field is in under another number: the field is read whole to find it.
    it.each([
      [
        "one place more before it",
        (before: readonly AcceptedFieldPlace[]) => [EARLIER, ...before],
        19,
      ],
      ["one place fewer before it", () => [], 18],
    ] as const)(
      "is told by the ledger further, of a place the database holds with %s",
      async (_, places, read) => {
        const { field, further } = await toldOf({ walked: 7 });
        const before = places(field.before ?? []);
        expect(before).not.toHaveLength(field.before?.length ?? 0);
        expect(await further({ walked: 3, behind, before })).toEqual({ told: { walked: 7 }, read });
      },
    );

    it("takes a ledger told of no walk for one that went no further, whatever the database left in an older shape", async () => {
      const { field } = await toldOf({});
      const { acceptedAt } = field;
      expect(wentFurther({ ...field, skipped: LEFT, behind }, { acceptedAt })).toBe(false);
      expect(wentFurther({ ...field, walked: 7, skipped: LEFT }, { acceptedAt, walked: 7 })).toBe(
        true,
      );
    });

    it("leaves a start for the next when the ledger cannot say how far the walk went", async () => {
      const { database, declaration, field } = await toldOf({ walked: 7 });
      const cut = { ...field, walked: 3, behind };
      await database.storage.transact((transaction) =>
        transaction.acceptedDeclaration.put({ ...declaration, fields: { [FIELD]: cut } }),
      );
      const { logger, entries } = createRecordingLogger();
      const ledger: ForgetLedger = {
        ...database.ledger,
        readMark: (name) =>
          name.includes(":walked:")
            ? Promise.reject(new Error("the ledger is down"))
            : database.ledger.readMark(name),
      };
      await at(marking("audits", "2y"), { ...database, ledger }, { ...days(3), logger }).settle();
      expect(entries).toMatchObject([
        {
          level: "error",
          message: expect.stringContaining("could not be read of the forget ledger"),
          fields: { errorMessage: "the ledger is down" },
        },
      ]);
      expect(await fieldOf(database)).toEqual(cut);
    });
  });

  it("is told by the ledger to a restored copy whose code dropped it, with nothing of it elsewhere once it was back", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders"), { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(marking("audits", "2y"), { storage, ledger }, days(1)).settle();
    await at(marking("orders"), { storage, ledger }, days(2)).settle();
    await restore();
    await at(declaring(), { storage, ledger }, days(3)).settle();
    expect(await fieldOf({ storage })).toEqual({
      categories: ["audits", "orders"],
      acceptedAt: days(2).now,
      fromLedger: true,
      before: [
        { categories: ["orders"], acceptedAt: START },
        { categories: ["audits"], acceptedAt: days(1).now, fromLedger: true },
      ],
    });
  });

  it("waits for nothing in a restored copy that holds it only where it is, and tells no move as accepted", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders"), { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(marking("audits", "2y"), { storage, ledger }, days(1)).settle();
    await at(marking("orders"), { storage, ledger }, days(2)).settle();
    expect((await fieldOf({ storage }))?.categories).toEqual(["audits", "orders"]);
    await restore();
    await at(marking("orders"), { storage, ledger }, days(3)).settle();
    expect(await fieldOf({ storage })).toEqual({
      categories: ["orders"],
      acceptedAt: days(3).now,
      before: [
        { categories: ["orders"], acceptedAt: START },
        { categories: ["audits"], acceptedAt: days(1).now, fromLedger: true },
        { categories: ["audits", "orders"], acceptedAt: days(2).now, fromLedger: true },
      ],
      unanswered: true,
    });
    // As the ledger tells it to another copy.
    await restore();
    await at(marking("orders"), { storage, ledger }, days(4)).settle();
    expect(await fieldOf({ storage })).toMatchObject({
      acceptedAt: days(3).now,
      unanswered: true,
    });
  });

  it("takes over from the name the code dropped last, and tells a copy where that one went, as far as it was walked", async () => {
    const ADDR = "event:customer.ordered:addr";
    const ADDRESS = "event:customer.ordered:address";
    const law = { basis: "legal-obligation", retention: "6y", ...said };
    const over = (id: string, category: string): PersonalCategories =>
      buildPersonalCategories({
        module: {
          laws: ["gdpr"],
          automatedDecisions: {},
          categories: {
            orders: { basis: "contract", retention: "1y", ...said },
            audits: law,
            books: law,
          },
        } as unknown as PersonalDataModule,
        retention: null,
        fields: new Map([[id, { name: "customer.ordered.address", category }]]),
      });
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(over(ADDR, "orders"), { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(over(ADDR, "audits"), { storage, ledger }, days(1)).settle();
    await storage.transact(async (transaction) => {
      const accepted = await transaction.acceptedDeclaration.get();
      const { behind: _, ended: __, ...addr } = acceptedFieldOf(accepted, ADDR) as AcceptedField;
      await transaction.acceptedDeclaration.put({
        categories: accepted?.categories ?? {},
        fields: { [ADDR]: { ...addr, walked: 1 } },
      });
    });
    await at(over(ADDRESS, "books"), { storage, ledger }, days(2)).settle();
    const went = {
      categories: ["audits"],
      acceptedAt: days(1).now,
      walked: 1,
    };
    const address = {
      categories: ["books"],
      acceptedAt: days(2).now,
      renamed: days(2).now,
      before: [{ categories: ["orders"], acceptedAt: START }, went],
      ended: 0,
      behind: { audits: "books" },
    };
    expect((await storage.acceptedDeclaration.get())?.fields?.[ADDRESS]).toEqual(address);
    await restore();
    await at(over(ADDRESS, "books"), { storage, ledger }, days(3)).settle();
    const { fields } = (await storage.acceptedDeclaration.get()) ?? {};
    expect(fields?.[ADDR]).toEqual({
      ...went,
      fromLedger: true,
      before: [{ categories: ["orders"], acceptedAt: START }],
      behind: { orders: "audits" },
    });
    const { ended: _, ...copied } = address;
    expect(fields?.[ADDRESS]).toEqual({
      ...copied,
      fromLedger: true,
      before: [address.before[0], { ...went, fromLedger: true }],
      behind: { orders: "books" },
    });
  });

  // What the last of the deploys asks to take its fields from, each of those before accepted and
  // walked.
  const askedFrom = async (
    ...deploys: readonly Readonly<Record<string, string>>[]
  ): Promise<readonly string[]> => {
    const { storage, ledger } = await opened(["orders", "audits", "books"]);
    const kept = (retention: RetentionInput) => ({ basis: "contract", retention, ...said });
    const acceptances = deploys.map((fields, nth) =>
      at(
        buildPersonalCategories({
          module: {
            laws: ["gdpr"],
            automatedDecisions: {},
            categories: { orders: kept("1y"), audits: kept("2y"), books: kept("30d") },
          } as unknown as PersonalDataModule,
          retention: null,
          fields: new Map(
            Object.entries(fields).map(([name, category]) => [
              `event:customer.ordered:${name}`,
              { name: `customer.ordered.${name}`, category },
            ]),
          ),
        }),
        { storage, ledger },
        days(nth),
      ),
    );
    const last = acceptances.pop();
    for (const acceptance of acceptances) {
      await acceptance.settle();
      await storage.transact(async ({ acceptedDeclaration }) => {
        const accepted = await acceptedDeclaration.get();
        if (accepted === null) return;
        const walked = Object.entries(accepted.fields ?? {}).map(([id, { behind, ...field }]) => [
          id,
          behind === undefined ? field : { ...field, walked: 1 },
        ]);
        await acceptedDeclaration.put({ ...accepted, fields: Object.fromEntries(walked) });
      });
    }
    await last?.settle();
    return ((await last?.changes()) ?? []).map(({ moved }) => moved?.from ?? "").sort();
  };

  it("comes from where the last name it had is, and not from where one before that was", async () => {
    expect(
      await askedFrom({ a: "orders" }, { b: "orders" }, { b: "audits" }, { c: "books" }),
    ).toEqual(["audits"]);
  });

  it("comes from where any name dropped with it was, as nothing tells which it had", async () => {
    expect(await askedFrom({ a: "orders", b: "audits" }, { c: "books" })).toEqual([
      "audits",
      "orders",
    ]);
  });

  it("comes from where a name was that one still marked took over, as that may give it its value", async () => {
    expect(await askedFrom({ a: "orders" }, { b: "orders" }, { b: "audits", c: "books" })).toEqual([
      "orders",
    ]);
  });

  it("was walked under its new name as far as every one it took over was, none with values left behind", async () => {
    const walkedAs = async (...left: readonly Partial<AcceptedField>[]) => {
      const { storage, ledger } = await opened(["orders"]);
      await at(marking("orders"), { storage, ledger }).settle();
      await storage.transact(async ({ acceptedDeclaration }) => {
        const accepted = await acceptedDeclaration.get();
        const fields = left.map((one, nth) => [
          `event:customer.ordered:was${nth}`,
          { categories: ["orders"], acceptedAt: START, ...one },
        ]);
        await acceptedDeclaration.put({
          categories: accepted?.categories ?? {},
          fields: Object.fromEntries(fields),
        });
      });
      await at(marking("orders"), { storage, ledger: null }, days(1)).settle();
      return (await fieldOf({ storage }))?.walked;
    };
    expect(await walkedAs({ walked: 6 })).toBe(6);
    expect(await walkedAs({ walked: 6 }, { walked: 4 })).toBe(4);
    expect(await walkedAs({ walked: 6 }, {})).toBeUndefined();
    const skipped = { first: 2, last: 5, version: 1 };
    expect(await walkedAs({ walked: 6 }, { walked: 6, skipped })).toBeUndefined();
    expect(await walkedAs({ walked: 6 }, { walked: 6, behind: { audits: "orders" } })).toBe(
      undefined,
    );
  });

  it("is told nothing of by a ledger that holds no declaration, nor with none", async () => {
    const { ledger } = await opened();
    for (const read of [
      await readDeclarationLedger({ ledger }),
      await readDeclarationLedger({ ledger: null }),
    ]) {
      expect([...(await read.rules(["orders"]))]).toEqual([]);
      expect([...(await read.fields([FIELD], ["orders"]))]).toEqual([]);
      expect(await read.named()).toEqual([]);
    }
    expect([...waitingMovesOf(null, marking("orders"))]).toEqual([]);
  });

  it("is told by the ledger with how far a walk brought it in each place", async () => {
    const { ledger } = await opened();
    const places = [
      { categories: ["orders"], acceptedAt: START },
      { categories: ["audits"], acceptedAt: days(1).now, walked: 4, renamed: START },
    ] as const;
    const field = {
      categories: ["orders"],
      acceptedAt: days(2).now,
      walked: 7,
      skipped: { first: 2, last: 5, version: 1 },
      ahead: [9, 8],
      before: places,
    };
    await (await readDeclarationLedger({ ledger })).record({
      categories: {},
      fields: {
        [FIELD]: field,
        "event:customer.ordered:since": { categories: ["orders"], acceptedAt: START },
        "process:envío:señas": { categories: ["orders"], acceptedAt: START, renamed: START },
      },
    });
    const read = await readDeclarationLedger({ ledger });
    expect((await read.fields([FIELD], ["orders", "audits"])).get(FIELD)).toEqual(field);
    expect(await read.named()).toEqual([
      FIELD,
      "event:customer.ordered:since",
      "process:envío:señas",
    ]);
  });

  it("is told by the ledger of a retention no mark can hold as one without end", async () => {
    const { ledger } = await opened();
    const rule = (ms: number): AcceptedCategory => ({
      retention: { months: 0, ms },
      survivesRequest: true,
      survivesObjection: false,
      survivesTenant: true,
      acceptedAt: START,
    });
    await (await readDeclarationLedger({ ledger })).record({
      categories: { orders: rule(2 ** 47), audits: rule(2 ** 48) },
    });
    const rules = await (await readDeclarationLedger({ ledger })).rules(["orders", "audits"]);
    expect(rules.get("orders")).toEqual(rule(2 ** 47));
    expect(rules.get("audits")).toEqual({ ...rule(0), retention: null });
  });

  it("is told by the ledger what the walk of the place a field is in ended", async () => {
    const { ledger } = await opened();
    const field: AcceptedField = {
      categories: ["orders"],
      acceptedAt: days(1).now,
      walked: 7,
      whole: true,
      ended: 5,
      own: true,
    };
    await (await readDeclarationLedger({ ledger })).record({
      categories: {},
      fields: { [FIELD]: field },
    });
    const read = await readDeclarationLedger({ ledger });
    expect((await read.fields([FIELD], ["orders"])).get(FIELD)).toEqual(field);
  });

  it("is told how far a walk went further than a copy holds of the place a field is in, and of no earlier one", async () => {
    const { ledger } = await opened();
    const field: AcceptedField = {
      categories: ["audits"],
      acceptedAt: days(1).now,
      walked: 7,
      before: [{ categories: ["orders"], acceptedAt: START }],
    };
    await (await readDeclarationLedger({ ledger })).record({
      categories: {},
      fields: { [FIELD]: field },
    });
    // Taken while that walk ran, and recording a change of its own since.
    await (await readDeclarationLedger({ ledger })).record({
      categories: {
        orders: {
          retention: null,
          survivesRequest: true,
          survivesObjection: true,
          survivesTenant: true,
          acceptedAt: days(2).now,
        },
      },
      fields: { [FIELD]: { ...field, walked: 3, behind: { orders: "audits" } } },
    });
    const read = await readDeclarationLedger({ ledger });
    expect((await read.fields([FIELD], ["orders", "audits"])).get(FIELD)).toEqual(field);
  });

  it("has yet to be accepted where a value would go that nobody accepted leaving where it was", () => {
    const kept = { retention: null, survivesRequest: true, survivesObjection: true };
    const gone = {
      retention: parseRetention("1d"),
      survivesRequest: false,
      survivesObjection: false,
    };
    const declaration = {
      categories: {
        audits: { ...kept, survivesTenant: true, acceptedAt: START },
        letters: { ...kept, survivesTenant: true, acceptedAt: START },
        notes: { ...gone, survivesTenant: false, acceptedAt: START },
      },
    };
    const leftAt = (
      position: number,
      ...places: readonly (readonly string[] | Partial<AcceptedField>)[]
    ): boolean => {
      const [last, ...before] = places
        .map((place, day) => ({
          ...(Array.isArray(place) ? { categories: place } : place),
          acceptedAt: days(day).now,
          walked: 5,
        }))
        .reverse() as AcceptedField[];
      return leftWaiting({
        declaration,
        categories: marking("orders"),
        field: { ...(last as AcceptedField), before: before.reverse() },
        from: (places[0] as readonly string[])[0] as string,
        position,
        asked: START,
      });
    };
    const left = (...places: Parameters<typeof leftAt> extends [number, ...infer P] ? P : never) =>
      leftAt(5, ...places);
    expect(left(["audits"], ["orders"])).toBe(true);
    expect(left(["audits"], ["audits", "orders"])).toBe(true);
    expect(left(["audits"], ["audits", "orders"], ["orders"])).toBe(false);
    expect(left(["audits", "orders"], ["orders"])).toBe(false);
    expect(left(["audits"], ["audits", "letters"], ["orders"])).toBe(true);
    expect(left(["orders"], ["audits"])).toBe(false);
    // Where it ends keeps it as much as where it was, whatever lies between.
    expect(left(["orders"], ["audits"], ["orders"])).toBe(false);
    expect(left(["notes"], ["audits"], ["audits", "orders"])).toBe(false);
    // The walk took it past what was accepted of where it was, or never brought it there.
    expect(left(["audits"], ["letters"], ["audits", "orders"], ["orders"])).toBe(true);
    expect(leftAt(6, ["audits"], ["letters"], ["audits", "orders"], ["orders"])).toBe(false);
    expect(leftAt(6, ["audits"], ["letters"], ["orders"])).toBe(true);
    const skipping = { categories: ["letters"], skipped: { first: 5, last: 5, version: 1 } };
    const back = { categories: ["orders"], acceptedAt: days(3).now };
    const skipped = (schemaVersion: number): boolean =>
      leftWaiting({
        declaration,
        categories: marking("orders"),
        field: {
          ...back,
          before: [
            { categories: ["audits"], acceptedAt: START },
            { ...skipping, acceptedAt: days(1).now, walked: 5 },
            { categories: ["audits", "orders"], acceptedAt: days(2).now },
          ],
        },
        from: "audits",
        position: 5,
        schemaVersion,
        asked: START,
      });
    expect([skipped(1), skipped(2)]).toEqual([false, true]);
    // Nor here, but what was accepted of it took it there, before it was asked for or since.
    expect(leftAt(6, ["audits"], ["notes"], ["orders"])).toBe(false);
    expect(leftAt(6, ["audits"], ["notes"], ["audits"], ["orders"])).toBe(true);
    // Left there by a copy that held none, not by an operator.
    const unanswered = { categories: ["orders"], unanswered: true } as const;
    expect(left(["audits"], ["audits", "orders"], unanswered)).toBe(true);
    expect(left(["audits"])).toBe(false);
    // A place that names no category, as no code declares, moves nothing.
    expect(left(["audits"], [], ["audits", "orders"])).toBe(true);
    expect(left(["orders"], [])).toBe(false);
    expect([...movedOn(new Map([["audits", "letters"]]), { categories: [] })]).toEqual([
      ["audits", "letters"],
    ]);
    expect(
      leftWaiting({
        declaration,
        categories: marking("orders"),
        field: { categories: ["orders"], acceptedAt: START },
        from: "orders",
        position: 1,
        asked: START,
      }),
    ).toBe(false);
    // In a category nothing tells the field was ever in, it counts as in that one.
    expect(
      leftWaiting({
        declaration,
        categories: marking("orders"),
        field: {
          categories: ["orders"],
          acceptedAt: days(1).now,
          before: [{ categories: ["notes"], acceptedAt: START }],
        },
        from: "audits",
        position: 1,
        asked: START,
      }),
    ).toBe(true);
  });

  it("was first where the copy says, past a ledger that held only where it is, as earlier code left it", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders", "2y"), { storage, ledger }).settle();
    const restore = await copyOf({ storage });
    await at(marking("audits", "2y"), { storage, ledger }, days(1)).settle();
    const accepted = (await storage.acceptedDeclaration.get()) as AcceptedDeclaration;
    const { before, ended: _, ...place } = (await fieldOf({ storage })) as AcceptedField;
    const earlier = await memory().createForgetLedger({ tenant: "default" });
    await (await readDeclarationLedger({ ledger: earlier })).record({
      ...accepted,
      fields: { [FIELD]: place },
    });
    await restore();
    await at(marking("audits", "2y"), { storage, ledger: earlier }, days(2)).settle();
    expect(await fieldOf({ storage })).toEqual({ ...place, fromLedger: true, before });
    expect(before).toEqual([{ categories: ["orders"], acceptedAt: START }]);
  });

  it("tells what its walk moved past where it noted to be, until it notes more or the field moves on", () => {
    const place = {
      acceptedAt: days(1).now,
      before: [{ categories: ["audits"], acceptedAt: START }],
    };
    const field = {
      categories: ["orders"],
      behind: { audits: "orders" },
      walked: 2,
      ended: 0,
      ...place,
    };
    const told = (of: AcceptedField, into: string, ...positions: readonly number[]) =>
      walkedAhead(
        { categories: {}, fields: { [FIELD]: of } },
        positions.map((position) => ({ id: FIELD, into, position })),
      )?.fields?.[FIELD];
    const ahead = told(field, "orders", 2, 4, 7, 4);
    expect(ahead).toEqual({ ...field, ahead: [4, 7] });
    expect(told(field, "audits", 4)).toBeUndefined();
    const { behind: _, ...walked } = field;
    expect(told(walked, "orders", 4)).toBeUndefined();

    const noted = walkedFields({
      declaration: { categories: {}, fields: { [FIELD]: ahead as AcceptedField } },
      categories: marking("orders"),
      from: 0,
      through: 2,
      waiting: 0,
      skipped: new Map(),
      ended: false,
    });
    expect(noted?.fields?.[FIELD]).toEqual(field);
    // As a copy restored takes it, which no walk went through.
    expect(
      inPlace(
        { ...(ahead as AcceptedField), skipped: { first: 1, last: 1, version: 1 } },
        whereaboutsOf(field),
      ),
    ).toEqual({
      categories: ["orders"],
      behind: { audits: "orders" },
      ended: 0,
      ...place,
    });
    const next = movedTo(ahead as AcceptedField, ["letters"], days(2).now);
    expect(next).toEqual({
      categories: ["letters"],
      acceptedAt: days(2).now,
      before: [
        ...place.before,
        { categories: ["orders"], acceptedAt: days(1).now, walked: 2, ended: 0, ahead: [4, 7] },
      ],
      ended: 0,
      behind: { audits: "letters", orders: "letters" },
    });
  });

  describe("whose walk ends values past their days", () => {
    const OTHER = "event:customer.ordered:other";
    const first: AcceptedFieldPlace = { categories: ["audits"], acceptedAt: START };
    const moved: AcceptedField = {
      categories: ["orders"],
      acceptedAt: days(1).now,
      before: [first],
      ended: 0,
      behind: { audits: "orders" },
    };
    const { behind: _behind, ended: _ended, ...place } = moved;
    const declared = (field: AcceptedField, other?: AcceptedField): AcceptedDeclaration => ({
      categories: {},
      fields: { [FIELD]: field, ...(other === undefined ? {} : { [OTHER]: other }) },
    });
    const walk = (field: AcceptedField, instance = "i-1", ended = true, left = false) =>
      walkedFields({
        declaration: declared(field),
        categories: marking("orders"),
        from: 0,
        through: 8,
        waiting: 0,
        skipped: left
          ? new Map([[FIELD.slice(0, FIELD.lastIndexOf(":")), { first: 2, last: 3, version: 1 }]])
          : new Map(),
        ended,
        instance,
      })?.fields?.[FIELD];
    const ending = (
      declaration: AcceptedDeclaration,
      digests: readonly number[],
      fields: readonly (string | undefined)[] = [FIELD],
      instance: string | undefined = "i-1",
      acceptedAt = days(1).now,
    ) =>
      withEnded(declaration, {
        moves: [{ acceptedAt, digests, fields: new Set(fields) }],
        instance,
      })?.fields;

    it("says it ended whole only once it did, all of it one instance's walk", () => {
      expect(walk(moved)).toEqual({ ...place, walked: 8, whole: true });
      expect(walk(moved, "i-1", false)).toEqual({ ...moved, walked: 8, begun: "i-1" });
      expect(walk({ ...moved, begun: "i-1" })).toEqual({ ...place, walked: 8, whole: true });
      // The first to bring a value is the one named, whoever goes on.
      expect(walk({ ...moved, begun: "i-1" }, "i-2", false)?.begun).toBe("i-1");
      expect(walk({ ...moved, begun: "i-1" }, "i-2")).toEqual({ ...place, walked: 8 });
      expect(walk(moved, "i-1", true, true)).not.toHaveProperty("whole");
    });

    it("says it of none that leaves values waiting where they were", async () => {
      const { storage, ledger } = await opened(["orders", "audits"]);
      await at(marking("audits", "2y"), { storage, ledger }).settle();
      const { categories = {} } = (await storage.acceptedDeclaration.get()) ?? {};
      const waiting = walkedFields({
        declaration: {
          categories,
          fields: {
            [FIELD]: moved,
            [OTHER]: { categories: ["audits", "orders"], acceptedAt: START },
          },
        },
        categories: {
          ...marking("orders"),
          fields: new Map([
            ...marking("orders").fields,
            [OTHER, { name: "customer.ordered.other", category: "orders" }],
          ]),
        },
        from: 0,
        through: 8,
        waiting: 0,
        skipped: new Map(),
        ended: true,
        instance: "i-1",
      })?.fields?.[FIELD];
      expect(waiting).toEqual({ ...moved, walked: 8 });
    });

    it("says it of no field whose moves another database accepted", () => {
      const told = { ...first, fromLedger: true } as const;
      expect(walk({ ...moved, before: [told] })).toEqual({ ...place, walked: 8 });
      const { ended: _, ...copied } = moved;
      expect(walk({ ...copied, fromLedger: true })).toEqual({ ...place, walked: 8 });
      // What it ended there stays said of a place nothing ended more for.
      const counted = { ...first, fromLedger: true, ended: 3, own: true } as const;
      expect(walk({ ...moved, before: [counted] })?.before).toEqual([
        { ...first, ended: 3, own: true },
      ]);
    });

    it("changes nothing of a field it knows nothing of, nor of one marked elsewhere since", () => {
      const walking = (fields: Readonly<Record<string, AcceptedField>>) =>
        walkedFields({
          declaration: { categories: {}, fields },
          categories: marking("orders"),
          from: 0,
          through: 8,
          waiting: 0,
          skipped: new Map(),
          ended: true,
        });
      expect(walking({})).toBeNull();
      const elsewhere: AcceptedField = {
        categories: ["orders", "audits"],
        acceptedAt: START,
        behind: { orders: "audits" },
      };
      expect(walking({ [FIELD]: elsewhere })).toBeNull();
    });

    it("names the instance with the first values it moves", () => {
      const ahead = (field: AcceptedField, instance?: string) =>
        walkedAhead(declared(field), [{ id: FIELD, into: "orders", position: 4 }], instance)
          ?.fields?.[FIELD];
      expect(ahead(moved, "i-1")).toEqual({ ...moved, ahead: [4], begun: "i-1" });
      expect(ahead({ ...moved, begun: "i-1" }, "i-2")?.begun).toBe("i-1");
      expect(ahead(moved)).toEqual({ ...moved, ahead: [4] });
    });

    it("adds them up under every place accepted with the move, telling its own fields", () => {
      const other: AcceptedField = {
        categories: ["audits"],
        acceptedAt: days(2).now,
        before: [{ ...first, acceptedAt: days(1).now, ended: 0 }],
      };
      const fields = ending(declared(moved, other), [5, 2 ** 48 - 1]);
      expect(fields?.[FIELD]).toEqual({ ...moved, begun: "i-1", ended: 4, own: true });
      expect(fields?.[OTHER]).toEqual({
        ...other,
        before: [{ ...first, acceptedAt: days(1).now, begun: "i-1", ended: 4 }],
      });
      const again = ending({ categories: {}, fields: fields ?? {} }, [3], [OTHER], "i-2");
      expect(again?.[FIELD]).toEqual({ ...moved, begun: "i-1", ended: 7, own: true });
      expect(again?.[OTHER]?.before?.[0]).toMatchObject({ begun: "i-1", ended: 7, own: true });
      // What is no walk names no instance.
      expect(
        withEnded(declared(moved), {
          moves: [{ acceptedAt: days(1).now, digests: [5], fields: new Set([FIELD]) }],
        })?.fields?.[FIELD],
      ).toEqual({ ...moved, ended: 5, own: true });
    });

    it("counts one nothing says the field of as any field's", () => {
      expect(ending(declared(moved), [5], [undefined])?.[FIELD]).toMatchObject({ own: true });
      expect(ending(declared(moved), [5], [OTHER])?.[FIELD]).not.toHaveProperty("own");
    });

    it("says and counts nothing of one that values may have been ended for with none counted", () => {
      const { ended: _, ...uncounted } = moved;
      expect(walk(uncounted)).toEqual({ ...place, walked: 8 });
      expect(ending(declared(uncounted), [5])).toBeUndefined();
      // Nor once a walk ended without the values another instance ended in between.
      const left = walk({ ...moved, begun: "i-1", ended: 5, own: true }, "i-2", false);
      expect(left).toMatchObject({ ended: 5, own: true });
      const over = walk({ ...moved, begun: "i-1", ended: 5, own: true }, "i-2");
      expect(over).toEqual({ ...place, walked: 8 });
    });

    it("changes nothing for one it counted already, nor for a move it does not know", () => {
      const own = { ...moved, ended: 5, own: true } as const;
      expect(ending(declared(own), [])).toBeUndefined();
      expect(ending(declared(moved), [], [OTHER])).toBeUndefined();
      expect(ending(declared(moved), [])?.[FIELD]).toMatchObject({ ended: 0, own: true });
      expect(ending(declared(moved), [5], [FIELD], "i-1", days(3).now)).toBeUndefined();
      expect(withEnded(null, { moves: [] })).toBeNull();
    });

    it("keeps as told what the ledger tells whole of a move while a copy's walk ends more, and tells nothing of it once that walk ends", () => {
      const told = { ...moved, fromLedger: true, whole: true, ended: 5, own: true } as const;
      const more = ending(declared(told), [3])?.[FIELD] as AcceptedField;
      expect(more).toEqual({ ...told, endedAgain: true });
      expect(ending(declared(more), [4])).toBeUndefined();
      expect(walk(more)).toEqual({ ...place, walked: 8 });
      // One whose walk ended none says what it was told.
      expect(walk(told)).toEqual({ ...place, walked: 8, whole: true, ended: 5, own: true });
      // Not one the ledger tells no end of.
      const { whole: _, ...cut } = told;
      expect(ending(declared(cut), [3])?.[FIELD]).toEqual({ ...cut, begun: "i-1", ended: 8 });
    });
  });

  describe("whose walk leaves events in an older shape", () => {
    const behind = { audits: "orders" };
    const moved: AcceptedField = {
      categories: ["orders"],
      acceptedAt: days(1).now,
      before: [{ categories: ["audits"], acceptedAt: START }],
      ended: 0,
      behind,
    };
    const left = (first: number, last: number, version = 1) => ({ first, last, version });
    const walk = (
      field: AcceptedField,
      from: number,
      through: number,
      { waiting = 0, skipped }: { waiting?: number; skipped?: ReturnType<typeof left> } = {},
      ended = false,
    ): AcceptedField =>
      walkedFields({
        declaration: { categories: {}, fields: { [FIELD]: field } },
        categories: marking("orders"),
        from,
        through,
        waiting,
        skipped: new Map([
          ["event:other.Thing", left(1, 9)],
          ...(skipped === undefined
            ? []
            : [[FIELD.slice(0, FIELD.lastIndexOf(":")), skipped] as const]),
        ]),
        ended,
      })?.fields?.[FIELD] ?? field;
    const goneTo = (field: AcceptedField, schemaVersion?: number): readonly number[] =>
      [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(
        (position) =>
          categoryAt({
            field,
            from: "audits",
            written: START,
            position,
            ...(schemaVersion === undefined ? {} : { schemaVersion }),
            reached: () => false,
          }) === "orders",
      );

    it("tells as brought none of their shape between the first and the last, until it goes back", () => {
      const one = walk(moved, 0, 3, { waiting: 2, skipped: left(2, 2) });
      expect(one).toEqual({ ...moved, walked: 3, skipped: left(2, 2) });
      const other = walk(one, 3, 6, { waiting: 2, skipped: left(5, 5, 2) });
      expect(other).toEqual({ ...moved, walked: 6, skipped: left(2, 5, 2) });
      const past = walk(other, 6, 8, { waiting: 2 });
      expect(past).toEqual({ ...moved, walked: 8, skipped: left(2, 5, 2) });
      expect(goneTo(past)).toEqual([1, 6, 7, 8]);
      expect(goneTo(past, 2)).toEqual([1, 6, 7, 8]);
      expect(goneTo(past, 3)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const back = walk(past, 1, 4);
      expect(back).toEqual({ ...moved, walked: 8, skipped: left(5, 5, 2) });
      expect(walk(past, 1, 4, { waiting: 4, skipped: left(4, 4) })).toEqual({
        ...moved,
        walked: 8,
        skipped: left(4, 5, 2),
      });
      expect(walk(past, 2, 3)).toEqual(past);
      expect(walk(past, 3, 8)).toEqual({ ...moved, walked: 8, skipped: left(2, 3, 2) });
      expect(walk(back, 4, 8)).toEqual({ ...moved, walked: 8 });
      const { behind: _, ended: __, ...place } = moved;
      expect(walk(past, 0, 8, {}, true)).toEqual({ ...place, walked: 8, whole: true });
    });

    it("says a place came from the ledger until a walk ends, with values it leaves waiting too", async () => {
      const told: AcceptedField = {
        ...moved,
        walked: 8,
        fromLedger: true,
        before: [
          ...(moved.before ?? []),
          { categories: ["orders"], acceptedAt: START, fromLedger: true },
        ],
      };
      expect(walk(told, 8, 9)).toEqual({ ...told, walked: 9 });
      const { fromLedger: _, behind: left, ended: __, ...place } = told;
      const before = [...(moved.before ?? []), { categories: ["orders"], acceptedAt: START }];
      expect(walk(told, 0, 8, {}, true)).toEqual({ ...place, before });
      const { storage, ledger } = await opened(["orders", "audits"]);
      await at(marking("audits", "2y"), { storage, ledger }).settle();
      const { categories = {} } = (await storage.acceptedDeclaration.get()) ?? {};
      // As another field waits to leave the category, what is in it stays, and nothing else changes.
      const other = "event:customer.ordered:other";
      const waiting = walkedFields({
        declaration: {
          categories,
          fields: {
            [FIELD]: told,
            [other]: { categories: ["audits", "orders"], acceptedAt: START },
          },
        },
        categories: {
          ...marking("orders"),
          fields: new Map([
            ...marking("orders").fields,
            [other, { name: "customer.ordered.other", category: "orders" }],
          ]),
        },
        from: 0,
        through: 8,
        waiting: 0,
        skipped: new Map(),
        ended: true,
      });
      expect(waiting?.fields?.[FIELD]).toEqual({ ...place, before, behind: left });
    });

    it("tells none up to where it goes on from, of one left before, and keeps what it told", () => {
      expect(walk(moved, 4, 7, { waiting: 2 })).toEqual({
        ...moved,
        walked: 7,
        skipped: left(2, 4, Number.MAX_SAFE_INTEGER),
      });
      expect(walk(moved, 4, 7, { waiting: 6, skipped: left(6, 6) })).toEqual({
        ...moved,
        walked: 7,
        skipped: left(6, 6),
      });
      expect(walk({ ...moved, walked: 3 }, 3, 7, { waiting: 2, skipped: left(2, 5) })).toEqual({
        ...moved,
        walked: 7,
        skipped: left(4, 5),
      });
    });
  });

  it("keeps what a move the database has yet to take in leaves where it was", async () => {
    const database = await opened(["orders", "audits"]);
    await at(marking("orders"), database).settle();
    const keeping = await keepingOf(database.storage, marking("audits", "2y"));
    expect(keeping.endOf("orders", Date.parse(START))).toBe(Date.parse("2028-03-01T00:00:00.000Z"));
  });

  it("takes no category from a field of another event, though its name begins as its own", async () => {
    const database = await opened(["orders", "audits"]);
    const other = "event:customer.orderedTwice:note";
    const retired = {
      ...marking("orders"),
      fields: new Map([[other, { name: "customer.orderedTwice.note", category: "audits" }]]),
    };
    await at(retired, database).settle();
    await at(marking("orders"), database, days(1)).settle();
    expect((await fieldOf(database))?.categories).toEqual(["orders"]);
  });

  it("leaves where another instance accepted it a field the ledger had waiting", async () => {
    const database = await opened(["orders", "audits"]);
    await at(marking("orders"), database).settle();
    const restore = await copyOf(database);
    await at(marking("audits"), database, days(1)).settle();
    await restore();
    const audits = at(marking("audits"), database, days(2));
    const storage = meanwhileOn(database.storage, () => audits.accept());
    await at(marking("audits"), { ...database, storage }, days(3)).settle();
    expect(await fieldOf(database)).toMatchObject({
      categories: ["audits"],
      acceptedAt: days(2).now,
    });
  });

  it("lists no move of a field the database knows nothing of yet", async () => {
    const database = await opened();
    await at({ ...marking("orders"), fields: new Map() }, database).settle();
    expect(await at(marking("orders"), database).changes()).toEqual([]);
  });

  it("has nothing walked again at a start that brings no values", async () => {
    let walks = 0;
    const walkAll = async () => {
      walks += 1;
    };
    await at(declaring(), await opened(), { walkAll }).settle();
    await at(marking("orders"), await opened(), { walkAll }).settle();
    expect(walks).toBe(0);
  });

  it("is kept by the move that waited when a forgetting was asked for alone", async () => {
    const { storage, ledger } = await opened(["orders", "audits"]);
    await at(marking("orders"), { storage, ledger }).settle();
    await at(marking("audits"), { storage, ledger }, days(2)).settle();
    const keepsAt = async (asked?: string): Promise<boolean> =>
      (await keepingOf(storage, marking("audits"), asked)).keeps("orders", "requested");
    expect([await keepsAt(), await keepsAt(days(2).now), await keepsAt(days(1).now)]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe("the kinds each category ever held", () => {
  it("keeps every one, whatever the category holds now, and writes nothing new with none", async () => {
    const database = await opened();
    const kindsAfter = async (holds: readonly PersonalDataKind[], day: number) => {
      await at(declaring({ holds }), database, days(day)).settle();
      return (await database.storage.acceptedDeclaration.get())?.kinds;
    };
    expect(await kindsAfter([], 1)).toBeUndefined();
    expect(await kindsAfter(["identifiers", "credentials"], 2)).toEqual({
      orders: ["credentials", "identifiers"],
    });
    expect(await kindsAfter(["identifiers"], 3)).toEqual({
      orders: ["credentials", "identifiers"],
    });
    expect(await kindsAfter(["identifiers", "purchases"], 4)).toEqual({
      orders: ["credentials", "identifiers", "purchases"],
    });
    const down = {
      ...database,
      ledger: {
        ...database.ledger,
        readLanded: () => Promise.reject(new Error("the ledger is down")),
        read: () => Promise.reject(new Error("the ledger is down")),
        readMark: () => Promise.reject(new Error("the ledger is down")),
      },
    };
    await at(declaring({ holds: ["identifiers", "finances"] }), down, days(5)).settle();
    expect((await database.storage.acceptedDeclaration.get())?.kinds?.orders).toContain("finances");
    expect(kindsEverIn(undefined, "orders")).toEqual([]);
    expect(kindsEverIn({}, "constructor")).toEqual([]);
  });
});

describe("the laws it is under", () => {
  const lawsIn = async ({ storage }: { readonly storage: Storage }) =>
    (await storage.acceptedDeclaration.get())?.laws;
  // Kept past a forgetting on request under the GDPR, which does not require it.
  const kept = { basis: "public-task" };
  const both = [gdpr, keepsNothing];
  // A law that requires everything kept.
  const requiresAll = lawSaying("requires-all", {
    keeps: () => ({ obliged: true, request: true, objection: true }),
    objectable: () => false,
    pendsObjection: () => false,
  });

  it("accepts those declared at its first start, with when", async () => {
    const database = await opened();
    await at(declaring({ laws: both }), database).settle();
    expect(await lawsIn(database)).toEqual({ gdpr: START, "keeps-nothing": START });
    expect(Object.keys((await lawsIn(database)) ?? {})).toEqual(["gdpr", "keeps-nothing"]);
  });

  it("accepts at once a law that ends nothing kept, and keeps one no longer declared", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    const wider = at(declaring({ laws: both }), database, { now: LATER });
    await wider.settle();
    expect(await wider.changes()).toEqual([]);
    const accepted = { gdpr: START, "keeps-nothing": LATER };
    expect(await lawsIn(database)).toEqual(accepted);
    await at(declaring({ laws: [keepsNothing] }), database, days(60)).settle();
    expect(await lawsIn(database)).toEqual(accepted);
    await at(declaring(), database, days(90)).settle();
    expect(await lawsIn(database)).toEqual(accepted);
  });

  // The database, telling how often the declaration was put.
  const counting = (database: { readonly storage: Storage; readonly ledger: ForgetLedger }) => {
    const told = { puts: 0 };
    const storage: Storage = {
      ...database.storage,
      transact: (work) =>
        database.storage.transact((transaction) =>
          work({
            ...transaction,
            acceptedDeclaration: {
              ...transaction.acceptedDeclaration,
              put: async (declaration) => {
                told.puts += 1;
                await transaction.acceptedDeclaration.put(declaration);
              },
            },
          }),
        ),
    };
    return { told, counted: { ...database, storage } };
  };

  it("writes nothing at a start that finds them as declared", async () => {
    const database = await opened();
    await at(declaring({ laws: both }), database).settle();
    const { told, counted } = counting(database);
    await at(declaring({ laws: both }), counted, { now: LATER }).settle();
    expect(told.puts).toBe(0);
    // In another order they are the same laws.
    await at(declaring({ laws: [keepsNothing, gdpr] }), counted).settle();
    expect(told.puts).toBe(0);
    // Nor does one that no longer declares a law the database accepted.
    await at(declaring({ laws: [gdpr] }), counted).settle();
    expect(told.puts).toBe(0);
  });

  it("dates a law once, whatever instances of the code before it start meanwhile", async () => {
    const database = await opened();
    await at(declaring(), database).settle();
    await at(declaring({ laws: both }), database, { now: LATER }).settle();
    const accepted = { gdpr: START, "keeps-nothing": LATER };
    const { told, counted } = counting(database);
    for (const day of [40, 50, 60]) {
      await at(declaring(), counted, days(day)).settle();
      expect(await lawsIn(database)).toEqual(accepted);
      await at(declaring({ laws: both }), counted, days(day + 5)).settle();
      expect(await lawsIn(database)).toEqual(accepted);
    }
    expect(told.puts).toBe(0);
  });

  it("judges laws that replace every one accepted against what the database accepted kept", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const replacing = declaring({ ...kept, laws: [keepsNothing] });
    const acceptance = at(replacing, database, { now: LATER });
    await acceptance.settle();
    const waiting = [
      {
        category: "orders",
        acceptedAt: START,
        retention: null,
        erasedBy: ["requested"],
        moved: null,
        laws: ["keeps-nothing"],
      },
    ];
    expect(await acceptance.changes()).toEqual(waiting);
    // The law accepted stays the only one, and what it kept stays kept, until the other is.
    expect(await lawsIn(database)).toEqual({ gdpr: START });
    expect((await keepingOf(database.storage, replacing)).outliving).toEqual(["orders"]);
    const { told, counted } = counting(database);
    await at(replacing, counted, days(40)).settle();
    expect(await lawsIn(database)).toEqual({ gdpr: START });
    expect(told.puts).toBe(0);

    const { now } = days(60);
    expect(await at(replacing, database, { now }).accept()).toEqual(waiting);
    expect(await lawsIn(database)).toEqual({ gdpr: START, "keeps-nothing": now });
    expect(await acceptance.changes()).toEqual([]);
    expect((await keepingOf(database.storage, replacing)).outliving).toEqual([]);
  });

  it("accepts at once laws that replace every one accepted and end nothing it kept", async () => {
    const database = await opened();
    await at(declaring({ ...kept, laws: [keepsNothing] }), database).settle();
    const acceptance = at(declaring(kept), database, { now: LATER });
    await acceptance.settle();
    expect(await acceptance.changes()).toEqual([]);
    expect(await lawsIn(database)).toEqual({ "keeps-nothing": START, gdpr: LATER });
  });

  it("holds a law that ends what a category kept until that is accepted, and names it in what waits", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const acceptance = at(declaring({ ...kept, laws: both }), database, { now: LATER });
    await acceptance.settle();
    const waiting = [
      {
        category: "orders",
        acceptedAt: START,
        retention: null,
        erasedBy: ["requested"],
        moved: null,
        laws: ["keeps-nothing"],
      },
    ];
    expect(await acceptance.changes()).toEqual(waiting);
    expect(await lawsIn(database)).toEqual({ gdpr: START });
    expect(
      (await keepingOf(database.storage, declaring({ ...kept, laws: both }))).outliving,
    ).toEqual(["orders"]);
    // Another start accepts it no more than the first, and writes nothing.
    const { told, counted } = counting(database);
    await at(declaring({ ...kept, laws: both }), counted, days(40)).settle();
    expect(await lawsIn(database)).toEqual({ gdpr: START });
    expect(told.puts).toBe(0);

    const { now } = days(60);
    expect(await at(declaring({ ...kept, laws: both }), database, { now }).accept()).toEqual(
      waiting,
    );
    expect(await lawsIn(database)).toEqual({ gdpr: START, "keeps-nothing": now });
    expect(await acceptance.changes()).toEqual([]);
    expect(
      (await keepingOf(database.storage, declaring({ ...kept, laws: both }))).outliving,
    ).toEqual([]);
  });

  it("names a law for the forgettings it ends alone: after an objection too, and never the tenant's", async () => {
    const database = await opened();
    // Kept past both under the GDPR, which does not require it.
    const claimed = (laws: readonly Law[]): PersonalCategories =>
      buildPersonalCategories({
        module: under(
          {
            automatedDecisions: {},
            categories: {
              orders: {
                basis: "contract",
                retention: "1y",
                special: { condition: "legal-claims" },
                ...said,
                holds: ["health"],
              },
            },
          } as unknown as PersonalDataModule,
          laws,
        ),
        retention: null,
      });
    await at(claimed([gdpr]), database).settle();
    // It lets what it is asked of outlive a forgetting after an objection, and nothing one on request.
    const onRequest = lawSaying("on-request", {
      keeps: () => ({ obliged: false, request: false, objection: true }),
      objectable: () => false,
      pendsObjection: () => false,
    });
    const afterObjection = lawSaying("after-objection", {
      keeps: () => ({ obliged: false, request: true, objection: false }),
      objectable: () => false,
      pendsObjection: () => false,
    });
    const lets = lawSaying("lets", {
      keeps: () => ({ obliged: false, request: true, objection: true }),
      objectable: () => false,
      pendsObjection: () => false,
    });
    const acceptance = at(claimed([lets, afterObjection, gdpr, onRequest]), database);
    await acceptance.settle();
    expect(await acceptance.changes()).toMatchObject([
      { erasedBy: ["requested", "objection"], laws: ["after-objection", "on-request"] },
    ]);
    expect(await lawsIn(database)).toEqual({ lets: START, gdpr: START });
    expect(await at(claimed([gdpr, onRequest]), database).changes()).toMatchObject([
      { erasedBy: ["requested"], laws: ["on-request"] },
    ]);
    expect(await at(claimed([gdpr, afterObjection]), database).changes()).toMatchObject([
      { erasedBy: ["objection"], laws: ["after-objection"] },
    ]);
    // And so where it replaces every law accepted.
    expect(await at(claimed([onRequest]), database).changes()).toMatchObject([
      { erasedBy: ["requested"], laws: ["on-request"] },
    ]);
    expect(await at(claimed([afterObjection]), database).changes()).toMatchObject([
      { erasedBy: ["objection"], laws: ["after-objection"] },
    ]);
  });

  it("names none for a retention that shortens alone, whatever a law declared with it would end", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const laws = [gdpr, keepsNothing, requiresAll];
    const acceptance = at(declaring({ ...kept, retention: "30d", laws }), database, { now: LATER });
    await acceptance.settle();
    expect(await acceptance.changes()).toMatchObject([
      { retention: { accepted: "1y", declared: "30d" }, erasedBy: [], laws: [] },
    ]);
    expect(await lawsIn(database)).toEqual({
      gdpr: START,
      "keeps-nothing": LATER,
      "requires-all": LATER,
    });
  });

  it("names none for what the category's own declaration ends, a law declared with it or not", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const acceptance = at(declaring({ laws: both }), database, { now: LATER });
    await acceptance.settle();
    expect(await acceptance.changes()).toMatchObject([{ erasedBy: ["requested"], laws: [] }]);
    expect(await lawsIn(database)).toEqual({ gdpr: START, "keeps-nothing": LATER });
  });

  it("names none for what a law declared again ends, accepted as it was: it waits by its category", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const under = declaring({ ...kept, laws: both });
    await at(under, database, { now: LATER }).settle();
    await at(under, database, { now: LATER }).accept();
    // The code before the law keeps the category again, which a start takes in.
    await at(declaring(kept), database, days(40)).settle();
    const again = at(under, database, days(60));
    await again.settle();
    expect(await again.changes()).toMatchObject([
      { category: "orders", erasedBy: ["requested"], laws: [] },
    ]);
    expect(await lawsIn(database)).toEqual({ gdpr: START, "keeps-nothing": LATER });
    expect((await keepingOf(database.storage, under)).outliving).toEqual(["orders"]);
  });

  it("names none for what a law no longer declared alone required kept, which waits by its category", async () => {
    const database = await opened();
    await at(declaring({ laws: [gdpr, requiresAll] }), database).settle();
    const acceptance = at(declaring({ laws: both }), database, { now: LATER });
    await acceptance.settle();
    const ended = { erasedBy: ["requested", "objection", "tenant"], laws: [] };
    expect(await acceptance.changes()).toMatchObject([
      { category: DEFAULT_PERSONAL_CATEGORY, ...ended },
      { category: "orders", ...ended },
    ]);
    expect(await lawsIn(database)).toEqual({
      gdpr: START,
      "requires-all": START,
      "keeps-nothing": LATER,
    });
  });

  it("takes those declared with nothing to ask where the database knew of none", async () => {
    const database = await opened();
    await at(declaring(kept), database).settle();
    const { laws: _, ...before } = (await database.storage.acceptedDeclaration.get()) ?? {
      categories: {},
    };
    await database.storage.transact((transaction) => transaction.acceptedDeclaration.put(before));
    const acceptance = at(declaring({ ...kept, laws: both }), database, { now: LATER });
    expect(await acceptance.changes()).toMatchObject([{ erasedBy: ["requested"], laws: [] }]);
    await acceptance.settle();
    expect(await acceptance.changes()).toMatchObject([{ erasedBy: ["requested"], laws: [] }]);
    expect(await lawsIn(database)).toEqual({ gdpr: LATER, "keeps-nothing": LATER });
  });

  it("names the law that ends what a field moved kept where it was", async () => {
    const FIELD = "event:customer.ordered:note";
    const marking = (category: string, laws: readonly Law[]): PersonalCategories =>
      buildPersonalCategories({
        module: under(
          {
            automatedDecisions: {},
            categories: {
              orders: { ...kept, retention: "1y", ...said },
              records: { ...kept, retention: "1y", ...said },
            },
          } as unknown as PersonalDataModule,
          laws,
        ),
        retention: null,
        fields: new Map([[FIELD, { name: "customer.ordered.note", category }]]),
      });
    const database = await opened(["records"]);
    await at(marking("records", [gdpr]), database).settle();
    const acceptance = at(marking("orders", both), database, { now: LATER });
    await acceptance.settle();
    expect(await acceptance.changes()).toEqual([
      {
        category: "records",
        acceptedAt: START,
        retention: null,
        erasedBy: ["requested"],
        moved: null,
        laws: ["keeps-nothing"],
      },
      {
        category: "orders",
        acceptedAt: START,
        retention: null,
        erasedBy: ["requested"],
        moved: { from: "records", fields: ["customer.ordered.note"] },
        laws: ["keeps-nothing"],
      },
    ]);
    expect(await lawsIn(database)).toEqual({ gdpr: START });
  });
});
