import { describe, expect, it } from "vitest";
import {
  sameFence,
  type TenantFence,
  type TenantFenceStore,
} from "../adapter/storage/tenant-fence.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { silentLogger } from "../contracts/logger.ts";
import { createMemoryTenantFence } from "../memory/tenant-fence.ts";
import {
  createFreezeKeeper,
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

  it("leaves no read model's fence raised once an unfreeze opened the database's, though the freeze reaches it after", async () => {
    // The read model's fence in a database of its own, and the database's own, as in one database.
    for (const apart of [true, false]) {
      const shared = await sharedStores();
      const readModel = apart ? await fenceOf() : shared.storage.fence;
      let reached: () => void = () => undefined;
      const reaching = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let unfrozen: () => void = () => undefined;
      const unfreezing = new Promise<void>((resolve) => {
        unfrozen = resolve;
      });
      // The freeze stalls once it froze the database and the key record, before the read model.
      const stalled = async (): Promise<void> => {
        reached();
        await unfreezing;
      };
      const freezing = freezeStores({
        ...shared,
        readModels: [
          {
            storage: {
              fence: {
                read: async () => {
                  await stalled();
                  return readModel.read();
                },
                set: async (fence, options) => {
                  await stalled();
                  return readModel.set(fence, options);
                },
              },
            },
          },
        ],
        clock: createFixedClock(new Date(AT)),
        drain: async () => undefined,
      });
      await reaching;
      await unfreezeStores({ ...shared, readModels: [{ storage: { fence: readModel } }] });
      unfrozen();
      await freezing;

      expect(
        `${await stateOf(shared)}, read model ${(await readModel.read()).state}`,
        apart ? "apart" : "shared",
      ).toBe("database open, ledger open, read model open");
    }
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

// Every interleaving of two calls over one tenant's stores, step by step: each read or set of a
// fence or of the key record, each drain, and the moment a call that resolves tells its caller, is
// a step, taken in an order the exploration chooses, and either call may die between two steps,
// never to take another. Two orders that differ only in steps that commute, as two reads, a read
// and a step on another store, or a set of a read model's fence or of the record and one of
// another store, reach the same states, and one of them is run: every state any order reaches is
// checked. The read model's fence is in a database of its own, or is the database's own; an app
// with no forget ledger has a read model's in a database of its own.
describe("every interleaving of two freezes, unfreezes or keepers of a recorded freeze, of one tenant", () => {
  type Call = "freeze" | "refused" | "unfreeze" | "keep";
  type Start = "open" | "frozen" | "cut short" | "thaw cut short" | "restored";
  type Layout = "apart" | "shared" | "unledgered";
  // `go <call>` lets the call take its next step, which `label` names; `die <call>` leaves it where
  // it is for good.
  interface Option {
    readonly key: string;
    readonly call: number;
    readonly label: string;
  }
  interface Held {
    readonly database: TenantFence;
    readonly ledger: TenantFence;
    readonly readModel: TenantFence;
    readonly record: string | null;
  }

  const OPEN: TenantFence = { state: "open" };
  const STARTS: Readonly<Record<Start, Held>> = {
    open: { database: OPEN, ledger: OPEN, readModel: OPEN, record: null },
    frozen: { database: FROZEN, ledger: FROZEN, readModel: FROZEN, record: AT },
    // A freeze that stopped once it raised the ledger's fence.
    "cut short": { database: OPEN, ledger: FROZEN, readModel: OPEN, record: null },
    // An unfreeze that stopped once it lowered the database's fence.
    "thaw cut short": {
      database: { state: "open", token: "thawed" },
      ledger: FROZEN,
      readModel: FROZEN,
      record: null,
    },
    // A copy of the database restored by hand while the record says the tenant is frozen.
    restored: { database: OPEN, ledger: OPEN, readModel: OPEN, record: AT },
  };
  // A run where a call lost more compare-and-sets than this, each sending it round again, is a
  // livelock the exploration chose, cut where it is.
  const LOST = 1;
  const FROZEN_ALL = "every store frozen, the key record too";
  const OPEN_ALL = "every store open, the key record too";

  interface Tenant {
    readonly database: TenantFenceStore;
    readonly ledger: TenantFenceStore | null;
    // The database's own in the shared layout.
    readonly readModel: TenantFenceStore;
    // The key record's freeze, and its revision, which every write raises.
    readonly record: { value: string | null; revision: number };
  }

  const holding = async (held: TenantFence): Promise<TenantFenceStore> => {
    const { store } = createMemoryTenantFence();
    await store.set(held, { expected: await store.read() });
    return store;
  };

  const tenantOf = async (start: Start, layout: Layout): Promise<Tenant> => {
    const held = STARTS[start];
    const database = await holding(held.database);
    return {
      database,
      ledger: layout === "unledgered" ? null : await holding(held.ledger),
      readModel: layout === "shared" ? database : await holding(held.readModel),
      record: { value: held.record, revision: 1 },
    };
  };

  // What every store and the key record hold, said at once where they agree.
  const snapshot = async ({ database, ledger, readModel, record }: Tenant): Promise<string> => {
    const held: [string, string][] = [
      ["database", (await database.read()).state],
      ...(ledger === null ? [] : [["ledger", (await ledger.read()).state] as [string, string]]),
      ["read model", (await readModel.read()).state],
      ["record", record.value === null ? "open" : "frozen"],
    ];
    const states = new Set(held.map(([, state]) => state));
    for (const state of ["frozen", "open"]) {
      if (states.size === 1 && states.has(state)) return `every store ${state}, the key record too`;
    }
    return held.map(([name, state]) => `${name} ${state}`).join(", ");
  };

  // The stores as freezes and unfreezes take them, each step on a fence through `fence` and on the
  // key record through `record`, which is told whether the write it takes changed the record.
  const storesOf = (
    tenant: Tenant,
    fence: (name: string, store: TenantFenceStore) => TenantFenceStore = (_, store) => store,
    record: (step: "read" | "set") => Promise<void> = async () => undefined,
    wrote: (changed: boolean) => void = () => undefined,
  ) => {
    const database = fence("database", tenant.database);
    return {
      tenant: "acme",
      storage: { fence: database },
      readModels: [
        {
          storage: {
            fence:
              tenant.readModel === tenant.database
                ? database
                : fence("readModel", tenant.readModel),
          },
        },
      ],
      ledger: tenant.ledger === null ? null : { fence: fence("ledger", tenant.ledger) },
      // As `TenantKeys`: a freeze writes against the revision it read, an unfreeze writes always.
      tenantKeys: {
        revision: async () => {
          await record("read");
          return tenant.record.revision;
        },
        freeze: async (at: string, revision: number) => {
          await record("set");
          if (tenant.record.revision !== revision) {
            wrote(false);
            return null;
          }
          if (tenant.record.value !== null) return tenant.record.value;
          tenant.record.value = at;
          tenant.record.revision += 1;
          wrote(true);
          return at;
        },
        unfreeze: async () => {
          await record("set");
          tenant.record.value = null;
          tenant.record.revision += 1;
          wrote(true);
        },
      },
    };
  };

  const keeperOf = (
    stores: Pick<ReturnType<typeof storesOf>, "storage" | "readModels" | "ledger">,
    record: () => Promise<string | null>,
  ) =>
    createFreezeKeeper({
      tenant: "acme",
      storage: stores.storage,
      readModels: () => stores.readModels.map(({ storage }) => storage),
      ledger: stores.ledger,
      record,
      clock: createFixedClock(new Date(AT)),
      logger: silentLogger,
    });

  const sets = ({ label }: Option): boolean => label.endsWith(" set");
  const storeOf = ({ label }: Option): string | undefined => label.split(" ")[0];
  // The record is checked by `told` alone, which `independent` keeps apart already.
  // The stores whose fences are checked together after every set of either.
  const checked = (store: string | undefined): boolean =>
    store === "database" || store === "ledger";

  // What a caller is told is checked against every store. A death puts no step of the other call
  // to sleep: the order that takes that step first offers no death after it.
  const independent = (one: Option, other: Option): boolean => {
    if (one.call === other.call || one.label === "die" || other.label === "die") return false;
    if (!sets(one) && !sets(other)) return true;
    const [setting, beside] = sets(one) ? [one, other] : [other, one];
    if (beside.label === "drain") return true;
    if (beside.label === "told" || storeOf(setting) === storeOf(beside)) return false;
    return !sets(beside) || !checked(storeOf(setting)) || !checked(storeOf(beside));
  };

  interface Run {
    readonly violations: readonly string[];
    readonly outcomes: readonly (string | undefined)[];
    readonly steps: readonly string[];
    readonly died: boolean;
    // Ended before every call did: cut as a livelock, or every order left covered by another.
    readonly ended: boolean;
    readonly tenant: Tenant;
  }

  const runOnce = async (
    calls: readonly Call[],
    start: Start,
    layout: Layout,
    choose: (depth: number, options: readonly Option[]) => number | null,
  ): Promise<Run> => {
    const tenant = await tenantOf(start, layout);
    const waiting = new Map<number, { readonly label: string; readonly resume: () => void }>();
    const outcomes: (string | undefined)[] = calls.map(() => undefined);
    const violations: string[] = [];
    // The call that made each change of the database's or the ledger's fence, or of the key record,
    // in order, and how many there were once each call's last set of the database's fence stood. A
    // read model's alone is no later call's change: only a call that changed the database's sets it.
    const changes: number[] = [];
    const committed = new Map<number, number>();
    const lost: number[] = calls.map(() => 0);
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
    const gated =
      (call: number) =>
      (name: string, store: TenantFenceStore): TenantFenceStore => ({
        read: async () => {
          await pause(call, `${name} read`);
          return store.read();
        },
        set: async (fence, options) => {
          await pause(call, `${name} set`);
          const before = await store.read();
          const stands = await store.set(fence, options);
          if (!sameFence(stands, fence)) lost[call] = (lost[call] ?? 0) + 1;
          if (!checked(name)) return stands;
          if (!sameFence(before, stands)) changes.push(call);
          if (name === "database" && sameFence(stands, fence)) committed.set(call, changes.length);
          const database = await tenant.database.read();
          const ledger = await tenant.ledger?.read();
          if (database.state === "frozen" && ledger?.state === "open") {
            violations.push("database frozen, ledger open");
          }
          return stands;
        },
      });
    const callOf = (kind: Call, call: number): Promise<unknown> => {
      const stores = storesOf(
        tenant,
        gated(call),
        (step) => pause(call, `record ${step}`),
        (changed) => {
          if (changed) changes.push(call);
          else lost[call] = (lost[call] ?? 0) + 1;
        },
      );
      if (kind === "keep") {
        return keeperOf(stores, async () => {
          await pause(call, "record read");
          return tenant.record.value;
        }).keep();
      }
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
    // A caller told its freeze or unfreeze resolved finds every store and the key record so, unless
    // another call changed the database's or the ledger's fence, or the record, since its own last
    // change of the database's.
    const told = async (kind: Call, call: number): Promise<void> => {
      if (kind !== "freeze" && kind !== "unfreeze") return;
      await pause(call, "told");
      if (changes.slice(committed.get(call) ?? 0).some((by) => by !== call)) return;
      const state = await snapshot(tenant);
      if (state !== (kind === "freeze" ? FROZEN_ALL : OPEN_ALL)) {
        violations.push(`${kind} told while ${state}`);
      }
    };
    const settle = (call: number, outcome: string): void => {
      outcomes[call] = outcome;
      wake();
    };
    for (const [call, kind] of calls.entries()) {
      const settled = quiet();
      void callOf(kind, call).then(
        async () => {
          await told(kind, call);
          settle(call, "resolved");
        },
        (error: unknown) => settle(call, `rejected: ${(error as Error).message}`),
      );
      await settled;
    }
    const steps: string[] = [];
    let died = false;
    // The call whose set was the last step: a death commutes with every step of the other call,
    // and a call's read, drain or telling changes nothing another sees, so dying right after its
    // own last set stands for dying anywhere after it. `null` before any step and after another.
    let last: number | null = null;
    const end = (ended: boolean): Run => ({ violations, outcomes, steps, died, ended, tenant });
    for (;;) {
      const calling = [...waiting.entries()].sort(([one], [other]) => one - other);
      if (calling.length === 0) return end(false);
      if (lost.some((count) => count > LOST)) return end(true);
      const dying = died ? [] : calling.filter(([call]) => steps.length === 0 || last === call);
      const options: Option[] = [
        ...calling.map(([call, { label }]) => ({ key: `go ${call}`, call, label })),
        ...dying.map(([call]) => ({ key: `die ${call}`, call, label: "die" })),
      ];
      const index = choose(steps.length, options);
      if (index === null) return end(true);
      const option = options[index];
      const next = option === undefined ? undefined : waiting.get(option.call);
      if (option === undefined || next === undefined) throw new Error("no such choice");
      steps.push(`${option.key}: ${option.label}`);
      waiting.delete(option.call);
      last = sets(option) ? option.call : null;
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
    layout: Layout,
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
      const run = await runOnce(calls, start, layout, (depth, options) => {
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

  // What every run must hold, on the starts given and in every layout, and what a run every call
  // finished must end in, once a keeper has kept the record's freeze as every instance's does every
  // interval.
  const holds =
    (
      calls: readonly Call[],
      starts: readonly Start[],
      ended: (run: Run, start: Start) => readonly string[],
    ): (() => Promise<void>) =>
    async () => {
      for (const layout of ["apart", "shared", "unledgered"] as const) {
        for (const start of starts) {
          let finished = 0;
          let deaths = 0;
          await explore(calls, start, layout, async (run) => {
            const where = `${layout}, ${start}: ${run.steps.join(", ")}`;
            expect(run.violations, where).toEqual([]);
            if (run.ended) return;
            const stores = storesOf(run.tenant);
            if (run.died) {
              deaths += 1;
              // Whatever a call that died left, the next freeze freezes every store and the next
              // unfreeze opens every one.
              const clock = createFixedClock(new Date(AT));
              await freezeStores({ ...stores, clock, drain: async () => undefined });
              expect(await snapshot(run.tenant), where).toBe(FROZEN_ALL);
              await unfreezeStores(stores);
              expect(await snapshot(run.tenant), where).toBe(OPEN_ALL);
              return;
            }
            finished += 1;
            // The stores and the record agree once every freeze and unfreeze finished, and what the
            // record says, which every instance's keeper keeps an interval later, changes nothing.
            const ends = ended(run, start);
            if (!calls.includes("keep")) expect(ends, where).toContain(await snapshot(run.tenant));
            const keeper = keeperOf(stores, async () => run.tenant.record.value);
            let raised = true;
            while (raised) raised = await keeper.keep();
            expect(ends, where).toContain(await snapshot(run.tenant));
          });
          expect([finished > 0, deaths > 0], `${layout}, ${start}`).toEqual([true, true]);
        }
      }
    };

  // A copy restored under a record that says frozen is one a keeper keeps, as these calls do not.
  const EVERY_START: readonly Start[] = ["open", "frozen", "cut short", "thaw cut short"];

  it(
    "two freezes that commit: every store frozen",
    holds(["freeze", "freeze"], EVERY_START, () => [FROZEN_ALL]),
  );

  it(
    "a freeze that commits beside one whose drain rejects: every store frozen",
    holds(["freeze", "refused"], EVERY_START, (run) => {
      expect(run.outcomes).toEqual(["resolved", "rejected: refused"]);
      return [FROZEN_ALL];
    }),
  );

  it(
    "two freezes whose drains reject: as found, the ledger's fence lowered while the database's is open",
    holds(["refused", "refused"], ["open", "frozen", "cut short"], (_, start) => [
      start === "frozen" ? FROZEN_ALL : OPEN_ALL,
    ]),
  );

  it(
    "a freeze and an unfreeze: every store frozen or every one open",
    holds(["freeze", "unfreeze"], EVERY_START, () => [FROZEN_ALL, OPEN_ALL]),
  );

  it(
    "an unfreeze and a freeze whose drain rejects: every store open",
    holds(["unfreeze", "refused"], EVERY_START, () => [OPEN_ALL]),
  );

  it(
    "two unfreezes: every store open",
    holds(["unfreeze", "unfreeze"], EVERY_START, () => [OPEN_ALL]),
  );

  it(
    "a keeper of the recorded freeze beside a freeze: every store frozen",
    holds(["keep", "freeze"], ["open", "frozen", "restored"], () => [FROZEN_ALL]),
  );

  it(
    "a keeper of the recorded freeze beside an unfreeze, which lowers the record: every store open",
    holds(["keep", "unfreeze"], ["frozen", "restored"], () => [OPEN_ALL]),
  );

  it(
    "a keeper of the recorded freeze beside a freeze whose drain rejects: every store frozen",
    holds(["keep", "refused"], ["frozen", "restored"], () => [FROZEN_ALL]),
  );

  it(
    "two keepers of the recorded freeze: every store frozen",
    holds(["keep", "keep"], ["restored"], () => [FROZEN_ALL]),
  );
});
