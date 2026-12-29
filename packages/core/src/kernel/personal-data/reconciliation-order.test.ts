import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { CategoryAheadError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { NEVER_DUE, unrecordedCategories, withoutLedger } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { createForgetIntentions } from "./intention.ts";
import { landingOf } from "./landing.ts";
import { createForgetLedgerReconciliation, type RetentionDueFunction } from "./reconciliation.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

// Each names a key of its own, so each commits whatever the others did.
const entry = (
  eventId: string,
  minutesAgo: number,
  rest: Partial<ForgetLedgerEntry> = {},
): ForgetLedgerEntry => ({
  personId: "c-1",
  eventId,
  forgottenAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
  categories: null,
  reason: "requested",
  fingerprints: [`f-${eventId}`],
  ...rest,
});

const ledgerOf = async (
  entries: readonly ForgetLedgerEntry[],
  landedAfter = 0,
): Promise<ForgetLedger> => {
  const ledger = await memory().createForgetLedger({ tenant: "default" });
  for (const each of entries) await ledger.append([each], { landedAfter });
  return ledger;
};

const setUp = async ({
  ledger,
  formers = [],
  keys,
  retentionDue = NEVER_DUE,
  keepForMs = null,
}: {
  readonly ledger: ForgetLedger | null;
  readonly formers?: readonly ForgetLedger[];
  readonly keys: readonly string[];
  readonly retentionDue?: RetentionDueFunction;
  readonly keepForMs?: number | null;
}) => {
  const storage = await memory().createStorage();
  const clock = createFixedClock(NOW);
  for (const eventId of keys) {
    await storage.transact(({ personalKeys }) =>
      personalKeys.add("c-1", `of-${eventId}`, {
        key: `key-${eventId}`,
        fingerprint: `f-${eventId}`,
        kid: null,
      }),
    );
  }
  const ids = createSequentialIdGenerator();
  const intentions =
    ledger === null
      ? withoutLedger({ ids, clock })
      : createForgetIntentions({
          categories: unrecordedCategories,
          ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
          ids,
          clock,
          logger: silentLogger,
        });
  const reconciliation = createForgetLedgerReconciliation({
    ledger,
    formers: async () => ({
      ledgers: formers.map((former) => ({
        ledger: former,
        landing: landingOf({ ledger: former, clock, raises: () => true }),
      })),
      failure: null,
    }),
    recipients: NO_RECIPIENTS,
    intentions,
    retentionDue,
    storage,
    ids: createSequentialIdGenerator(),
    clock,
    logger: silentLogger,
    concurrencyRetries: 3,
    categories: buildPersonalCategories({ module: undefined, retention: null }),
    batchSize: 10,
    reconcileEveryMs: 5 * 60_000,
    keepForMs,
    pageSize: 2,
  });
  const committed = async (): Promise<readonly string[]> =>
    (
      await storage.eventStore.load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: "c-1" })
    ).events.map(({ id }) => id);
  return { reconciliation, committed };
};

describe("the forgettings of a person a reconciliation commits again", () => {
  it("commit in the order they were asked for, though the first landed pages after the last, each counted once", async () => {
    const other = (eventId: string) => entry(eventId, 90, { personId: "c-2", committed: false });
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([
        entry("last", 10),
        other("o-1"),
        other("o-2"),
        entry("middle", 20),
        other("o-3"),
        entry("first", 30),
      ]),
      keys: ["first", "middle", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(3);
    expect(await committed()).toEqual(["first", "middle", "last"]);
    expect(reconciliation.undone()).toBe(3);
  });

  it("commit in the turn they landed in, whichever store the ledger was kept in took them, with no ledger in force too", async () => {
    const stores = () =>
      Promise.all([
        ledgerOf([entry("last", 10)], 4e15),
        ledgerOf([entry("middle", 20)], 3e15),
        ledgerOf([entry("first", 30)], 2e15),
      ]);
    const keys = ["first", "middle", "last"];
    const [inForce, ...formers] = await stores();
    const one = await setUp({ ledger: inForce, formers, keys });
    expect(await one.reconciliation.reconcile(NOW)).toBe(3);
    expect(await one.committed()).toEqual(keys);
    const alone = await setUp({ ledger: null, formers: await stores(), keys });
    expect(await alone.reconciliation.reconcile(NOW)).toBe(3);
    expect(await alone.committed()).toEqual(keys);
  });

  it("commit in that turn though the ledger moved to another store and back", async () => {
    const back = await ledgerOf([entry("first", 30)], 2e15);
    await back.append([entry("last", 10)], { landedAfter: 4e15 });
    const { reconciliation, committed } = await setUp({
      ledger: back,
      formers: [await ledgerOf([entry("middle", 20)], 3e15)],
      keys: ["first", "middle", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(3);
    expect(await committed()).toEqual(["first", "middle", "last"]);
  });

  it("commit though a store the ledger was kept in before cannot be read, and the reconciliation fails", async () => {
    const down = new Error("former down");
    const former: ForgetLedger = {
      ...(await ledgerOf([entry("first", 30)])),
      readLanded: async () => {
        throw down;
      },
    };
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("last", 10)]),
      formers: [former],
      keys: ["first", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: down });
    expect(await committed()).toEqual(["last"]);
  });

  it("leave where it landed an earlier one that may never have committed, or that this code cannot apply", async () => {
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([
        entry("last", 10),
        entry("intended", 15, { committed: false }),
        entry("unknown", 20, { categories: ["newer"] }),
        { ...entry("ahead", 30), scope: {} } as ForgetLedgerEntry,
      ]),
      keys: ["last", "intended", "unknown", "ahead"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await committed()).toEqual(["last", "intended"]);
    expect((await reconciliation.status()).waiting).toBe(2);
  });

  it("commit though an earlier one meets newer code, and the reconciliation fails once it reaches it", async () => {
    const newer = new CategoryAheadError("newer");
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([
        entry("last", 10),
        entry("other", 5),
        entry("first", 30, { reason: "retention" }),
      ]),
      keys: ["first", "last", "other"],
      retentionDue: async () => {
        throw newer;
      },
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: newer });
    expect(await committed()).toEqual(["last", "other"]);
  });

  it("judge an earlier one that was not due once, though a later one commits after it", async () => {
    let judged = 0;
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("first", 30, { reason: "retention" }), entry("last", 10)]),
      keys: ["first", "last"],
      retentionDue: async () => {
        judged += 1;
        return false;
      },
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await committed()).toEqual(["last"]);
    expect(judged).toBe(1);
  });

  it("commit nothing of another store past where the ledger in force stopped, and in order once it answers", async () => {
    const down = new Error("ledger down");
    const back = await ledgerOf([entry("first", 30)], 2e15);
    let failing: "readLanded" | "read" | null = "readLanded";
    const failsAs = (call: "readLanded" | "read"): void => {
      if (failing === call) throw down;
    };
    const { reconciliation, committed } = await setUp({
      ledger: {
        ...back,
        readLanded: async (args) => {
          failsAs("readLanded");
          return back.readLanded(args);
        },
        read: async (args) => {
          failsAs("read");
          return back.read(args);
        },
      },
      formers: [
        await ledgerOf([entry("earliest", 40)], 1e15),
        await ledgerOf([entry("last", 10)], 3e15),
      ],
      keys: ["earliest", "first", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: down });
    failing = "read";
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: down });
    expect(await committed()).toEqual([]);
    failing = null;
    expect(await reconciliation.reconcile(NOW)).toBe(3);
    expect(await committed()).toEqual(["earliest", "first", "last"]);
  });

  it("commit in the order they were asked for, though the first committed in another store after the last landed", async () => {
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("last", 10)], 2e15),
      formers: [await ledgerOf([entry("first", 30)], 3e15)],
      keys: ["first", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await committed()).toEqual(["first", "last"]);
    expect(reconciliation.undone()).toBe(2);
  });

  it("commit though another store cannot be asked for the earlier ones, which is asked once", async () => {
    const down = new Error("former down");
    const former = await ledgerOf([entry("late", 40)], 5e15);
    let asked = 0;
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("first", 30), entry("last", 10)], 2e15),
      formers: [
        {
          ...former,
          read: async () => {
            asked += 1;
            throw down;
          },
        },
      ],
      keys: ["first", "last"],
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: down });
    expect(await committed()).toEqual(["first", "last"]);
    expect(asked).toBe(1);
  });

  it("commit an intention as another store that read it commit tells it, before what landed in between", async () => {
    const retained = { reason: "retention" } as const;
    const known: (boolean | undefined)[] = [];
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("last", 10), entry("first", 30, retained)], 3e15),
      formers: [await ledgerOf([entry("first", 30, { ...retained, committed: false })], 2e15)],
      keys: ["first", "last"],
      retentionDue: async (_stores, _person, _now, _keys, _asked, done) => {
        known.push(done);
        return true;
      },
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await committed()).toEqual(["first", "last"]);
    expect(new Set(known)).toEqual(new Set([true]));
    expect(reconciliation.undone()).toBe(2);
  });

  it("commit an intention for itself while this code cannot apply what another store tells of it", async () => {
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("first", 30, { categories: ["newer"] })], 3e15),
      formers: [await ledgerOf([entry("first", 30, { committed: false })], 2e15)],
      keys: ["first"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await committed()).toEqual(["first"]);
  });

  it("wait behind the one of the ledger in force that met newer code, in every store, while one of a former store holds back no other", async () => {
    const newer = new CategoryAheadError("newer");
    const ahead = entry("ahead", 40, { reason: "retention" });
    const after = [entry("next", 20), entry("last", 10)];
    const met = async (inForce: ForgetLedgerEntry[], former: ForgetLedgerEntry[]) => {
      const { reconciliation, committed } = await setUp({
        ledger: await ledgerOf(inForce, 2e15),
        formers: [await ledgerOf(former, 2.5e15)],
        keys: ["ahead", "next", "last"],
        retentionDue: async () => {
          throw newer;
        },
      });
      expect(await reconciliation.reconcile(NOW)).toEqual({ failed: newer });
      return committed();
    };
    expect(await met([ahead], after)).toEqual([]);
    expect(await met(after, [ahead])).toEqual(["next", "last"]);
  });

  it("leave a key given to the person since, though an earlier one that named none never committed", async () => {
    const { fingerprints: _, ...nameless } = entry("first", 30);
    const { reconciliation, committed } = await setUp({
      ledger: await ledgerOf([entry("last", 10), nameless]),
      keys: ["last"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await committed()).toEqual(["last"]);
  });

  it("leave one copy of an entry this code cannot apply, however many times the ledger in force cannot be asked for theirs", async () => {
    const down = new Error("ledger down");
    const inForce = await ledgerOf([entry("last", 10)], 3e15);
    const { reconciliation, committed } = await setUp({
      ledger: {
        ...inForce,
        read: async () => {
          throw down;
        },
      },
      formers: [
        await ledgerOf([entry("unknown", 90, { categories: ["newer"] }), entry("first", 30)], 1e15),
      ],
      keys: ["first", "last", "unknown"],
      keepForMs: 2 * 60 * 60_000,
    });
    for (const _ of ["one round", "another"]) {
      expect(await reconciliation.reconcile(NOW)).toEqual({ failed: down });
      expect(await inForce.read({ limit: 10 })).toHaveLength(2);
    }
    expect(await committed()).toEqual([]);
  });
});
