import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError, RestoreUnreconciledError } from "../../contracts/errors.ts";
import { GENERATION_INTERVAL_MS, type Restored } from "../shared/restores.ts";
import { type CreateRestoreSettlementArgs, createRestoreSettlement } from "./restore-settlement.ts";

// A settlement over a database a test restores and a ledger it takes down.
const setUp = ({
  ledger = true,
  told = true,
  worker = async () => undefined,
  presuming = async () => undefined,
}: {
  readonly ledger?: boolean;
  // Whether a declaration tells of the restore: not of one this instance is handling.
  readonly told?: boolean;
  // What handling a restore waits for: the worker's pass under way.
  readonly worker?: () => Promise<void>;
  readonly presuming?: () => Promise<void>;
} = {}) => {
  const clock = createFixedClock();
  const failure = new Error("the ledger is down");
  let down = false;
  let duringReconcile: (() => Promise<void>) | undefined;
  let restore: Restored | null = null;
  let checked = true;
  let behindRestore = false;
  let handled: Restored | null = null;
  let undone = 0;
  const reconciliations: number[] = [];
  const steps: string[] = [];
  const restarts: { readonly first: boolean; readonly reconciled: boolean }[] = [];
  const verified: number[] = [];
  const verify = async (now: Date): Promise<void> => {
    if (!checked) throw new Error("the database is down");
    verified.push(now.getTime());
    if (restore === null) return;
    const found = restore;
    restore = null;
    settlement.found(found);
  };
  const settlement = createRestoreSettlement({
    restores: {
      check: verify,
      verify,
      settled: async () => undefined,
      declare: async () => {
        const declared = { first: true, counted: true };
        if (told) settlement.found(declared);
        return declared;
      },
    },
    reconciliation: {
      behindRestore: () => behindRestore,
      undone: () => undone,
      past: () => 0,
      declared: (count: number) => {
        undone -= count;
        steps.push("declared");
        behindRestore = true;
      },
      outdated: () => {
        behindRestore = true;
      },
      reconcile: async (now: Date) => {
        reconciliations.push(now.getTime());
        steps.push("reconcile");
        if (down) return { failed: failure };
        behindRestore = false;
        const run = duringReconcile;
        duringReconcile = undefined;
        await run?.();
        return 0;
      },
    },
    copies: null,
    written: {
      recipients: {
        presumeThrough: async () => {
          await presuming();
          steps.push("presumed");
        },
      },
      eventStore: { lastPosition: async () => 0 },
    },
    ledger: ledger ? {} : null,
    readModelDatabases: {},
    restarted: async (found: Restored | null, { reconciled = false } = {}) => {
      await worker();
      if (found === null || handled === found) return false;
      handled = found;
      steps.push("restarted");
      restarts.push({ first: found.first, reconciled });
      behindRestore = true;
      settlement.restored(found);
      return true;
    },
    projected: async () => undefined,
    takeIn: async () => {
      steps.push("take in");
    },
    clock,
  } as unknown as CreateRestoreSettlementArgs);
  return {
    settlement,
    clock,
    failure,
    reconciliations,
    steps,
    restarts,
    verified,
    takeLedger: (away: boolean) => {
      down = away;
    },
    whileReconciling: (run: () => Promise<void>) => {
      duringReconcile = run;
    },
    tellRestore: () => {
      undone = 1;
    },
    loseDatabase: () => {
      checked = false;
    },
    restore: () => {
      restore = { first: true };
    },
  };
};

describe("createRestoreSettlement, vouching for a command", () => {
  it("lets one that read the database as it stands go on, and has one that read a copy read again", async () => {
    const { settlement, restore, reconciliations } = setUp();
    expect(await settlement.vouch.command()()).toBe(true);
    const stands = settlement.vouch.command();
    restore();
    expect(await stands()).toBe(false);
    expect(reconciliations).toHaveLength(1);
    expect(await settlement.vouch.command()()).toBe(true);
    expect(reconciliations).toHaveLength(1);
  });

  it("takes in the keys and the declaration the copy left before it reconciles", async () => {
    const { settlement, restore, steps } = setUp();
    const stands = settlement.vouch.command();
    restore();
    await stands();
    expect(steps).toEqual(["take in", "reconcile"]);
  });

  it("reconciles once for the commands that meet the restore together", async () => {
    const { settlement, restore, reconciliations } = setUp();
    const commands = [1, 2, 3].map(() => settlement.vouch.command());
    restore();
    expect(await Promise.all(commands.map((stands) => stands()))).toEqual([false, false, false]);
    expect(reconciliations).toHaveLength(1);
  });

  it("refuses every one while the ledger cannot be reconciled, with why, and tries it again for each", async () => {
    const { settlement, restore, takeLedger, failure, reconciliations } = setUp();
    restore();
    takeLedger(true);
    for (let tries = 1; tries <= 2; tries += 1) {
      const refused = await settlement.vouch
        .command()()
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(RestoreUnreconciledError);
      expect((refused as RestoreUnreconciledError).cause).toBe(failure);
      expect(reconciliations).toHaveLength(tries);
    }
    takeLedger(false);
    // What it read before the ledger was reconciled is read again.
    expect(await settlement.vouch.command()()).toBe(false);
    expect(await settlement.vouch.command()()).toBe(true);
  });

  it("waits for no pass of the worker, which may be waiting for the command", async () => {
    const { settlement, restore } = setUp({ worker: () => new Promise<never>(() => undefined) });
    const stands = settlement.vouch.command();
    restore();
    expect(await stands()).toBe(false);
    expect(await settlement.vouch.command()()).toBe(true);
    // Left for the next pass.
    expect(settlement.outstanding()).toEqual({ first: true });
  });

  it("reconciles again for a restore found while it did", async () => {
    const { settlement, restore, whileReconciling, reconciliations } = setUp();
    restore();
    whileReconciling(async () => settlement.found({ first: true }));
    expect(await settlement.vouch.command()()).toBe(false);
    expect(reconciliations).toHaveLength(2);
    expect(await settlement.vouch.command()()).toBe(true);
  });

  it("rejects one whose database cannot be checked", async () => {
    const { settlement, loseDatabase } = setUp();
    loseDatabase();
    await expect(settlement.vouch.command()()).rejects.toThrow("the database is down");
    await expect(settlement.vouch.work()).rejects.toThrow("the database is down");
  });

  it("asks nothing in an app without a ledger, which holds no personal data", async () => {
    const { settlement, restore, verified } = setUp({ ledger: false });
    restore();
    expect(await settlement.vouch.command()()).toBe(true);
    await settlement.vouch.work();
    expect(verified).toEqual([]);
    expect(settlement.behind()).toBe(false);
  });
});

describe("createRestoreSettlement, vouching for the work of a pass", () => {
  it("refuses the work of a pass a restore came in the middle of, though settled since, and no other pass's", async () => {
    const { settlement, restore, reconciliations } = setUp();
    await settlement.during(async () => {
      await settlement.vouch.work();
      restore();
      await expect(settlement.vouch.work()).rejects.toThrow(RestoreUnreconciledError);
      // Work reconciles nothing: that waits for the pass.
      expect(reconciliations).toEqual([]);
      expect(settlement.behind()).toBe(true);
      await settlement.ready();
      expect(settlement.behind()).toBe(false);
      await expect(settlement.vouch.work()).rejects.toThrow(RestoreUnreconciledError);
    });
    await settlement.during(() => settlement.vouch.work());
  });

  it("frees the work after a pass that failed", async () => {
    const { settlement, restore } = setUp();
    const pass = settlement.during(async () => {
      restore();
      await settlement.vouch.work();
    });
    await expect(pass).rejects.toThrow(RestoreUnreconciledError);
    await settlement.ready();
    await settlement.vouch.work();
  });
});

describe("createRestoreSettlement, looking before a pass", () => {
  it("handles the restore it finds, and tries a ledger that is down again once an interval", async () => {
    const { settlement, clock, restore, takeLedger, reconciliations } = setUp();
    expect(await settlement.look()).toBe(false);
    expect(settlement.retryAt()).toBeNull();
    restore();
    takeLedger(true);
    expect(await settlement.look()).toBe(true);
    expect(settlement.outstanding()).toBeNull();
    expect(settlement.behind()).toBe(true);
    const due = clock.now().getTime() + GENERATION_INTERVAL_MS;
    expect(settlement.retryAt()?.getTime()).toBe(due);
    clock.advance(GENERATION_INTERVAL_MS - 1);
    expect(await settlement.look()).toBe(false);
    expect(reconciliations).toHaveLength(1);
    takeLedger(false);
    clock.advance(1);
    expect(settlement.retryAt()?.getTime()).toBe(due);
    expect(await settlement.look()).toBe(true);
    expect(settlement.behind()).toBe(false);
    expect(settlement.retryAt()).toBeNull();
  });

  it("is due at once for a restore a command or a read found and nobody handled", async () => {
    const { settlement, clock } = setUp();
    settlement.found({ first: true });
    expect(settlement.retryAt()).toEqual(clock.now());
    clock.advance(1);
    expect(settlement.retryAt()).toEqual(clock.now());
  });

  it("handles two restores found before either was handled as one, first when either was", () => {
    const { settlement } = setUp();
    settlement.found({ first: true });
    settlement.found({ first: false });
    expect(settlement.outstanding()).toEqual({ first: true });
  });

  it("keeps the restore outstanding when the worker handled one before it", () => {
    const { settlement } = setUp();
    const earlier = { first: true };
    settlement.found(earlier);
    settlement.found({ first: false });
    settlement.restored(earlier);
    expect(settlement.outstanding()).not.toBeNull();
  });
});

describe("createRestoreSettlement, settled", () => {
  it("settles through the restores known when the reconciliation began, and none learnt since", async () => {
    const { settlement, restore } = setUp();
    restore();
    await settlement.look();
    const through = settlement.learnt();
    settlement.found({ first: true });
    settlement.reconciled(through);
    expect(settlement.unreconciled()).toBe(true);
    await settlement.look();
    settlement.reconciled(settlement.learnt());
    expect(settlement.unreconciled()).toBe(false);
  });
});

describe("createRestoreSettlement, declaring", () => {
  it("starts the jobs over once for a restore declared while another waits to be handled", async () => {
    const { settlement, restarts } = setUp();
    settlement.found({ first: false });
    expect(await settlement.declare()).toEqual({ counted: true });
    await settlement.look();
    expect(restarts).toEqual([{ first: true, reconciled: false }]);
    expect(settlement.outstanding()).toBeNull();
  });

  it("starts the jobs over once for a restore the ledger tells while another waits, the ledger read again", async () => {
    const { settlement, restarts, steps, tellRestore } = setUp();
    tellRestore();
    settlement.found({ first: true });
    await settlement.declareUndone();
    await settlement.look();
    expect(restarts).toEqual([{ first: true, reconciled: false }]);
    expect(steps).toEqual(["declared", "restarted", "reconcile"]);
  });

  it("finishes a declaration that failed once the jobs had started over, starting them no more", async () => {
    let down = true;
    const { settlement, restarts, steps } = setUp({
      ledger: false,
      told: false,
      presuming: async () => {
        if (down) throw new Error("the database is down");
      },
    });
    settlement.found({ first: true });
    await expect(settlement.declare()).rejects.toThrow("the database is down");
    down = false;
    expect(await settlement.declare()).toEqual({ counted: true });
    expect(restarts).toHaveLength(1);
    expect(steps.filter((step) => step === "presumed")).toHaveLength(1);
  });

  it("does not resolve a declaration while the restore is being handled elsewhere", async () => {
    let release = (): void => undefined;
    let pass: Promise<void> = Promise.resolve();
    const { settlement } = setUp({ ledger: false, told: false, worker: () => pass });
    pass = new Promise((resolve) => {
      release = resolve;
    });
    let resolved = false;
    const declared = settlement.declare().then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(resolved).toBe(false);
    release();
    await declared;
    expect(resolved).toBe(true);
  });

  it("finishes the restore itself when another call queued before it started the jobs over", async () => {
    let failing = 1;
    const { settlement, restarts, steps } = setUp({
      ledger: false,
      told: false,
      presuming: async () => {
        if (failing-- > 0) throw new Error("the database is down");
      },
    });
    settlement.found({ first: true });
    const [looked, declared] = await Promise.allSettled([settlement.look(), settlement.declare()]);
    expect([looked.status, declared.status].toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(restarts).toHaveLength(1);
    expect(steps.filter((step) => step === "presumed")).toHaveLength(1);
  });

  it("starts the jobs over for another restore found while it waited", async () => {
    let meanwhile = (): void => undefined;
    const { settlement, restarts } = setUp({
      ledger: false,
      told: false,
      worker: async () => meanwhile(),
    });
    meanwhile = () => {
      meanwhile = () => undefined;
      settlement.found({ first: false });
    };
    await settlement.declare();
    expect(restarts).toEqual([{ first: false, reconciled: false }]);
    expect(settlement.outstanding()).toBeNull();
  });

  it("does not have the ledger read again for a restore it told, with none waiting", async () => {
    const { settlement, restarts, tellRestore } = setUp();
    tellRestore();
    await settlement.declareUndone();
    await settlement.look();
    expect(restarts).toEqual([{ first: true, reconciled: true }]);
  });
});

describe("createRestoreSettlement, applying by hand", () => {
  it("applies nothing while the ledger cannot be read again after a restore it told", async () => {
    const { settlement, tellRestore, takeLedger, whileReconciling, failure } = setUp();
    whileReconciling(async () => {
      tellRestore();
      takeLedger(true);
    });
    const refused = await settlement.reconcileFirst().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgetLedgerUnavailableError);
    expect((refused as ForgetLedgerUnavailableError).cause).toBe(failure);
    takeLedger(false);
    await settlement.reconcileFirst();
  });
});
