import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import { type ReconcileAtStartArgs, reconcileAtStart } from "./start-reconciliation.ts";

// A start that finds no restore, with a read model whose database is not back where it stood.
const start = async (frozenAtStart: boolean) => {
  const asked: string[] = [];
  const telling =
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      asked.push(name);
      return value;
    };
  await reconcileAtStart({
    frozenAtStart,
    thaw: { defer: () => asked.push("deferred"), deferNext: () => undefined },
    restores: { start: telling("restores", null), settled: telling("settled", undefined) },
    restoring: {},
    reconciliation: undefined,
    readModelDatabases: { check: telling("read models", false) },
    restarted: telling("restarted", true),
    projected: telling("projected", undefined),
    clock: createFixedClock(),
  } as unknown as ReconcileAtStartArgs);
  return asked;
};

// A start whose ledger tells a restore: what the first read, the one after the declaration and the
// one after another restore found meanwhile resolve to.
const startTold = async (
  first: unknown,
  declared: unknown,
  again?: unknown,
  kept = 1,
  unprojected = false,
): Promise<{
  readonly projected: number;
  readonly settled: number;
  readonly failed: unknown;
}> => {
  const results = [first, again];
  let projected = 0;
  let settled = 0;
  let started = false;
  const failed = await reconcileAtStart({
    frozenAtStart: false,
    restores: {
      start: async () => null,
      settled: async () => {
        settled += 1;
      },
    },
    restoring: {
      declareUndone: async () => declared,
      learnt: () => 1,
      reconciled: () => undefined,
    },
    reconciliation: {
      reconcile: async () => results.shift(),
      behindRestore: () => again !== undefined && results.length > 0,
    },
    unprojected: { settle: async () => unprojected },
    checkUnreadAgain: async () => undefined,
    // None waits as it starts; what is read once it failed is what it kept.
    written: {
      checkpointStore: {
        get: async () => {
          if (started && Number.isNaN(kept)) throw new Error("the database is down");
          if (started) return kept;
          started = true;
          return 0;
        },
      },
    },
    readModelDatabases: { check: async () => true },
    projected: async () => {
      projected += 1;
    },
    clock: createFixedClock(),
  } as unknown as ReconcileAtStartArgs).then(
    () => null,
    (error: unknown) => error,
  );
  return { projected, settled, failed };
};

describe("reconcileAtStart", () => {
  it("projects whoever any of its reads of the ledger forgot again before it resolves", async () => {
    expect(await startTold(0, 0)).toEqual({ projected: 0, settled: 1, failed: null });
    expect(await startTold(1, 0)).toEqual({ projected: 1, settled: 1, failed: null });
    expect(await startTold(0, 1)).toEqual({ projected: 1, settled: 1, failed: null });
    expect(await startTold(0, 0, 1)).toEqual({ projected: 1, settled: 1, failed: null });
  });

  it("projects what another start committed again and no read model projected yet", async () => {
    expect(await startTold(0, 0, undefined, 1, true)).toEqual({
      projected: 1,
      settled: 1,
      failed: null,
    });
  });

  it("fails when the ledger cannot be read again after a restore it told", async () => {
    const cause = new Error("the ledger is down");
    for (const run of [startTold(0, { failed: cause }), startTold(0, 0, { failed: cause })]) {
      const { projected, failed } = await run;
      expect(projected).toBe(0);
      expect(failed).toBeInstanceOf(ForgetLedgerUnreconciledError);
      expect(failed).toMatchObject({ cause });
    }
  });

  it("settles a restore whose ledger it could not read only once it is kept for the next start", async () => {
    const failed = { failed: new Error("the ledger is down") };
    expect((await startTold(failed, 0)).settled).toBe(1);
    expect((await startTold(failed, 0, undefined, 0)).settled).toBe(0);
    // A database that cannot say has not kept it, and the start fails with the ledger all the same.
    const { settled, failed: error } = await startTold(failed, 0, undefined, Number.NaN);
    expect(settled).toBe(0);
    expect(error).toBeInstanceOf(ForgetLedgerUnreconciledError);
  });

  it("runs a thaw's step again only for a restore it neither reconciled nor kept", async () => {
    const thaw = async (found: boolean, kept: number) => {
      const steps: (() => Promise<void>)[] = [];
      let settled = 0;
      await reconcileAtStart({
        frozenAtStart: true,
        thaw: {
          defer: (step: () => Promise<void>) => steps.push(step),
          deferNext: () => undefined,
        },
        restores: {
          start: async () => (found ? { first: true } : null),
          settled: async () => {
            settled += 1;
          },
        },
        restoring: {},
        unprojected: { settle: async () => false },
        reconciliation: { reconcile: async () => ({ failed: new Error("the ledger is down") }) },
        checkUnreadAgain: async () => undefined,
        written: { checkpointStore: { get: async () => kept } },
        readModelDatabases: { check: async () => true },
        restarted: async () => true,
        clock: createFixedClock(),
      } as unknown as ReconcileAtStartArgs);
      const failed = await steps[0]?.().then(
        () => false,
        () => true,
      );
      return { failed, settled };
    };
    expect(await thaw(false, 0)).toEqual({ failed: false, settled: 1 });
    expect(await thaw(true, 5)).toEqual({ failed: false, settled: 1 });
    expect(await thaw(true, 0)).toEqual({ failed: true, settled: 0 });
  });

  it("catches up a read model's database that is not back before the start resolves", async () => {
    expect(await start(false)).toEqual([
      "restores",
      "read models",
      "projected",
      "read models",
      "settled",
    ]);
  });

  it("only compares the read models' databases of a frozen tenant, leaving the rest for its thaw", async () => {
    expect(await start(true)).toEqual(["deferred", "read models"]);
  });
});
