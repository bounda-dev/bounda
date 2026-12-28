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
): Promise<{ readonly projected: number; readonly failed: unknown }> => {
  const results = [first, again];
  let projected = 0;
  const failed = await reconcileAtStart({
    frozenAtStart: false,
    restores: { start: async () => null, settled: async () => undefined },
    restoring: {
      declareUndone: async () => declared,
      learnt: () => 1,
      reconciled: () => undefined,
    },
    reconciliation: {
      reconcile: async () => results.shift(),
      behindRestore: () => again !== undefined && results.length > 0,
    },
    checkUnreadAgain: async () => undefined,
    written: { checkpointStore: { get: async () => 0 } },
    readModelDatabases: { check: async () => true },
    projected: async () => {
      projected += 1;
    },
    clock: createFixedClock(),
  } as unknown as ReconcileAtStartArgs).then(
    () => null,
    (error: unknown) => error,
  );
  return { projected, failed };
};

describe("reconcileAtStart", () => {
  it("projects whoever any of its reads of the ledger forgot again before it resolves", async () => {
    expect(await startTold(0, 0)).toEqual({ projected: 0, failed: null });
    expect(await startTold(1, 0)).toEqual({ projected: 1, failed: null });
    expect(await startTold(0, 1)).toEqual({ projected: 1, failed: null });
    expect(await startTold(0, 0, 1)).toEqual({ projected: 1, failed: null });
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
