import { describe, expect, it } from "vitest";
import type { TenantFence, TenantFenceStore } from "../adapter/storage/tenant-fence.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { createMemoryTenantFence } from "../memory/tenant-fence.ts";
import {
  createTenantFreezer,
  freezeStores,
  unfreezeStores,
  whollyFrozen,
} from "./tenant-fences.ts";

const AT = "2026-03-01T00:00:00.000Z";
const FROZEN: TenantFence = { state: "frozen", tenant: "acme", since: AT };

const fenceOf = async (held: TenantFence = { state: "open" }): Promise<TenantFenceStore> => {
  const { store } = createMemoryTenantFence();
  await store.set(held);
  return store;
};

// The stores one tenant's instances share: one database, one ledger.
const sharedStores = async (ledger: TenantFence = { state: "open" }) => ({
  tenant: "acme",
  storage: { fence: await fenceOf() },
  readModels: [],
  ledger: { fence: await fenceOf(ledger) },
  tenantKeys: null,
});

const stateOf = async (stores: {
  readonly storage: { readonly fence: TenantFenceStore };
  readonly ledger: { readonly fence: TenantFenceStore };
}): Promise<string> =>
  `database ${(await stores.storage.fence.read()).state}, ledger ${(await stores.ledger.fence.read()).state}`;

describe("two instances freezing one tenant at once", () => {
  const refused = new Error("an entry waits for other code");

  // Instance A's drain rejects, as an entry waits for other code; instance B's resolves. B runs
  // whole once A asked to lower the ledger's fence, before that lowering lands.
  const race = async (failAfterLowering: boolean) => {
    const shared = await sharedStores();
    let bDone: () => void = () => undefined;
    const bFinished = new Promise<void>((resolve) => {
      bDone = resolve;
    });
    // What the stores held the moment A's lowering of the ledger resolved.
    const seen: string[] = [];
    const instanceA = createTenantFreezer({
      ...shared,
      ledger: {
        fence: {
          read: shared.ledger.fence.read,
          set: async (asked, options) => {
            if (asked.state === "open") await bFinished;
            const fence = await shared.ledger.fence.set(asked, options);
            if (asked.state === "open") {
              seen.push(await stateOf(shared));
              // The instance dies, or its connection drops, right there.
              if (failAfterLowering) throw new Error("connection lost");
            }
            return fence;
          },
        },
      },
      clock: createFixedClock(new Date(AT)),
    });
    const instanceB = createTenantFreezer({ ...shared, clock: createFixedClock(new Date(AT)) });
    const a = instanceA
      .freeze(async () => {
        throw refused;
      })
      .catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const b = await instanceB.freeze(async () => undefined);
    bDone();
    return { shared, a: await a, b, seen };
  };

  it("never opens the ledger while the database is frozen and B was told frozen", async () => {
    const { a, b, seen } = await race(false);
    expect(a).toBe(refused);
    expect(b.frozenAt).toBe(AT);
    expect(seen).toEqual(["database frozen, ledger frozen"]);
  });

  it("leaves both frozen when A fails right after lowering the ledger's fence", async () => {
    const { shared, a, b } = await race(true);
    expect((a as Error).message).toBe("connection lost");
    expect(b.frozenAt).toBe(AT);
    expect(await shared.ledger.fence.read()).toMatchObject(FROZEN);
    expect(await whollyFrozen(shared)).toBe(AT);
  });
});

describe("a freeze whose drain rejects, after one cut short", () => {
  it("lowers the ledger's fence it found frozen while the database's stands open, as the JSDoc says", async () => {
    const shared = await sharedStores(FROZEN);
    const refused = new Error("an entry waits for other code");
    await expect(
      createTenantFreezer({ ...shared, clock: createFixedClock(new Date(AT)) }).freeze(async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(await stateOf(shared)).toBe("database open, ledger open");
  });
});

describe("a freeze and an unfreeze of one tenant at once", () => {
  it("never ends with the database frozen and the ledger open, both callers told they succeeded", async () => {
    const shared = await sharedStores();
    let drained: () => void = () => undefined;
    const draining = new Promise<void>((resolve) => {
      drained = resolve;
    });
    let frozenDone: () => void = () => undefined;
    const frozenFinished = new Promise<void>((resolve) => {
      frozenDone = resolve;
    });
    const freezer = createTenantFreezer({ ...shared, clock: createFixedClock(new Date(AT)) });
    const freezing = freezer.freeze(() => draining);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The unfreeze, from the CLI or another request, reaches the ledger last, after the freeze ended.
    const unfreezing = unfreezeStores({
      ...shared,
      ledger: {
        fence: {
          read: shared.ledger.fence.read,
          set: async (asked, options) => {
            await frozenFinished;
            return shared.ledger.fence.set(asked, options);
          },
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    drained();
    const { frozenAt } = await freezing;
    frozenDone();
    await unfreezing;

    expect(frozenAt).toBe(AT);
    expect(await stateOf(shared)).toBe("database open, ledger open");
  });

  it("takes turns with a freeze on one instance", async () => {
    const shared = await sharedStores();
    const order: string[] = [];
    let drained: () => void = () => undefined;
    const draining = new Promise<void>((resolve) => {
      drained = resolve;
    });
    const freezer = createTenantFreezer({
      ...shared,
      storage: {
        fence: {
          read: shared.storage.fence.read,
          set: async (asked, options) => {
            order.push(`database ${asked.state}`);
            return shared.storage.fence.set(asked, options);
          },
        },
      },
      clock: createFixedClock(new Date(AT)),
    });
    const freezing = freezer.freeze(async () => {
      order.push("drain");
      await draining;
    });
    const unfreezing = freezer.unfreeze();
    await new Promise((resolve) => setTimeout(resolve, 0));
    drained();
    await Promise.all([freezing, unfreezing]);
    expect(order).toEqual(["drain", "database frozen", "database open"]);
    expect(await stateOf(shared)).toBe("database open, ledger open");
  });
});

// Every interleaving of two calls over one database and one ledger, step by step: each read or set
// of either fence, and each drain, is a step, taken in an order the exploration chooses, and either
// call may die between two steps, never to take another. Two orders that differ only in steps that
// commute, as two reads, or a read and a step on the other store, reach the same states, and one
// of them is run: every state any order reaches is checked.
describe("every interleaving of two freezes, or a freeze and an unfreeze, of one tenant", () => {
  type Call = "freeze" | "refused" | "unfreeze";
  type Start = "open" | "frozen" | "cut short";
  // `go <call>` lets the call take its next step, which `label` names; `die <call>` leaves it where
  // it is for good.
  interface Option {
    readonly key: string;
    readonly call: number;
    readonly label: string;
  }

  const STARTS: Readonly<Record<Start, readonly [TenantFence, TenantFence]>> = {
    open: [{ state: "open" }, { state: "open" }],
    frozen: [FROZEN, FROZEN],
    "cut short": [{ state: "open" }, FROZEN],
  };
  // A run longer than this is a livelock the exploration chose, cut where it is: two retries of
  // either call fit.
  const MAX_STEPS = 30;

  const independent = (one: Option, other: Option): boolean => {
    if (one.call === other.call) return false;
    if ([one.label, other.label].some((label) => label === "die" || label === "drain")) return true;
    const [store, kind] = one.label.split(" ");
    const [otherStore, otherKind] = other.label.split(" ");
    if (kind === "read" && otherKind === "read") return true;
    return store !== otherStore && (kind === "read" || otherKind === "read");
  };

  interface Run {
    readonly violations: readonly string[];
    readonly outcomes: readonly (string | undefined)[];
    readonly steps: readonly string[];
    readonly died: boolean;
    // Ended before every call did: cut as a livelock, or every order left covered by another.
    readonly ended: boolean;
    readonly database: TenantFence;
    readonly ledger: TenantFence;
    readonly shared: Awaited<ReturnType<typeof sharedStores>>;
  }

  const runOnce = async (
    calls: readonly Call[],
    start: Start,
    choose: (depth: number, options: readonly Option[]) => number | null,
  ): Promise<Run> => {
    const [database, ledger] = STARTS[start];
    const shared = { ...(await sharedStores(ledger)), storage: { fence: await fenceOf(database) } };
    const waiting = new Map<number, { readonly label: string; readonly resume: () => void }>();
    const outcomes: (string | undefined)[] = calls.map(() => undefined);
    const violations: string[] = [];
    let wake: () => void = () => undefined;
    const quiet = (): Promise<void> =>
      new Promise((resolve) => {
        wake = resolve;
      });
    const pause = (call: number, label: string): Promise<void> =>
      new Promise((resume) => {
        waiting.set(call, { label, resume });
        wake();
      });
    const gated = (name: string, store: TenantFenceStore, call: number): TenantFenceStore => ({
      read: async () => {
        await pause(call, `${name} read`);
        return store.read();
      },
      set: async (fence, options) => {
        await pause(call, `${name} set`);
        const stands = await store.set(fence, options);
        const state = await stateOf(shared);
        if (state === "database frozen, ledger open") violations.push(state);
        return stands;
      },
    });
    const callOf = (kind: Call, call: number): Promise<unknown> => {
      const stores = {
        tenant: "acme",
        storage: { fence: gated("database", shared.storage.fence, call) },
        readModels: [],
        ledger: { fence: gated("ledger", shared.ledger.fence, call) },
        tenantKeys: null,
      };
      if (kind === "unfreeze") return unfreezeStores(stores);
      return freezeStores({
        ...stores,
        clock: createFixedClock(new Date(AT)),
        drain: async () => {
          await pause(call, "drain");
          if (kind === "refused") throw new Error("refused");
        },
      });
    };
    const settle = (call: number, outcome: string): void => {
      outcomes[call] = outcome;
      wake();
    };
    for (const [call, kind] of calls.entries()) {
      const settled = quiet();
      void callOf(kind, call).then(
        () => settle(call, "resolved"),
        (error: unknown) => settle(call, `rejected: ${(error as Error).message}`),
      );
      await settled;
    }
    const steps: string[] = [];
    let died = false;
    const end = async (ended: boolean): Promise<Run> => ({
      violations,
      outcomes,
      steps,
      died,
      ended,
      shared,
      database: await shared.storage.fence.read(),
      ledger: await shared.ledger.fence.read(),
    });
    for (;;) {
      const calling = [...waiting.entries()].sort(([one], [other]) => one - other);
      if (calling.length === 0) return end(false);
      if (steps.length >= MAX_STEPS) return end(true);
      const options: Option[] = [
        ...calling.map(([call, { label }]) => ({ key: `go ${call}`, call, label })),
        ...(died ? [] : calling.map(([call]) => ({ key: `die ${call}`, call, label: "die" }))),
      ];
      const index = choose(steps.length, options);
      if (index === null) return end(true);
      const option = options[index];
      const next = option === undefined ? undefined : waiting.get(option.call);
      if (option === undefined || next === undefined) throw new Error("no such choice");
      steps.push(`${option.key}: ${option.label}`);
      waiting.delete(option.call);
      if (option.label === "die") {
        died = true;
        continue;
      }
      const settled = quiet();
      next.resume();
      await settled;
    }
  };

  // Depth first over the choices, run again from the start for each, with a sleep set: a choice
  // that commutes with one already explored from the same state is not explored again after it.
  const explore = async (
    calls: readonly Call[],
    start: Start,
    visit: (run: Run) => Promise<void>,
  ): Promise<number> => {
    interface Frame {
      readonly options: readonly Option[];
      readonly sleep: readonly Option[];
      readonly done: Option[];
      chosen: number;
    }
    const awake = (frame: Pick<Frame, "options" | "sleep" | "done">, from = 0): number =>
      frame.options.findIndex(
        (option, index) =>
          index >= from &&
          ![...frame.sleep, ...frame.done].some((asleep) => asleep.key === option.key),
      );
    const stack: Frame[] = [];
    let runs = 0;
    for (;;) {
      const run = await runOnce(calls, start, (depth, options) => {
        const known = stack[depth];
        if (known !== undefined) return known.chosen;
        const parent = stack[depth - 1];
        const taken = parent?.options[parent.chosen];
        const sleep =
          parent === undefined || taken === undefined
            ? []
            : [...parent.sleep, ...parent.done].filter((asleep) => independent(asleep, taken));
        const chosen = awake({ options, sleep, done: [] });
        if (chosen === -1) return null;
        stack.push({ options, sleep, done: [], chosen });
        return chosen;
      });
      runs += 1;
      await visit(run);
      for (;;) {
        const top = stack.at(-1);
        if (top === undefined) return runs;
        const taken = top.options[top.chosen];
        if (taken !== undefined) top.done.push(taken);
        const next = awake(top);
        if (next !== -1) {
          top.chosen = next;
          break;
        }
        stack.pop();
      }
    }
  };

  const both = (run: Run): string => `database ${run.database.state}, ledger ${run.ledger.state}`;

  // What every run must hold, and what a run every call finished must end in.
  const holds =
    (
      calls: readonly Call[],
      ended: (run: Run, start: Start) => readonly string[],
    ): (() => Promise<void>) =>
    async () => {
      for (const start of Object.keys(STARTS) as Start[]) {
        let finished = 0;
        let deaths = 0;
        await explore(calls, start, async (run) => {
          expect(run.violations, `${start}: ${run.steps.join(", ")}`).toEqual([]);
          if (run.ended) return;
          if (run.died) {
            deaths += 1;
            // Whatever a call that died left, the next freeze freezes both and the next unfreeze
            // opens both.
            const clock = createFixedClock(new Date(AT));
            await freezeStores({ ...run.shared, clock, drain: async () => undefined });
            expect(await stateOf(run.shared)).toBe("database frozen, ledger frozen");
            await unfreezeStores(run.shared);
            expect(await stateOf(run.shared)).toBe("database open, ledger open");
            return;
          }
          finished += 1;
          expect(ended(run, start), `${start}: ${run.steps.join(", ")}`).toContain(both(run));
        });
        expect([finished > 0, deaths > 0]).toEqual([true, true]);
      }
    };

  const FROZEN_BOTH = "database frozen, ledger frozen";
  const OPEN_BOTH = "database open, ledger open";

  it(
    "two freezes that commit: both stores frozen",
    holds(["freeze", "freeze"], () => [FROZEN_BOTH]),
  );

  it(
    "a freeze that commits beside one whose drain rejects: both stores frozen",
    holds(["freeze", "refused"], (run) => {
      expect(run.outcomes).toEqual(["resolved", "rejected: refused"]);
      return [FROZEN_BOTH];
    }),
  );

  it(
    "two freezes whose drains reject: as found, the ledger's fence lowered while the database's is open",
    holds(["refused", "refused"], (_, start) => [start === "frozen" ? FROZEN_BOTH : OPEN_BOTH]),
  );

  it(
    "a freeze and an unfreeze: both stores frozen or both open",
    holds(["freeze", "unfreeze"], () => [FROZEN_BOTH, OPEN_BOTH]),
  );

  it(
    "an unfreeze and a freeze whose drain rejects: both stores open",
    holds(["unfreeze", "refused"], () => [OPEN_BOTH]),
  );
});
