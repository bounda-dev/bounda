import { describe, expect, it } from "vitest";
import {
  nextFence,
  type TenantFence,
  type TenantFenceSetOptions,
  type TenantFenceStore,
} from "../adapter/storage/tenant-fence.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { TenantForgottenError, TenantFrozenError } from "../contracts/errors.ts";
import { TENANT_CHECK_INTERVAL_MS } from "./personal-data/forgotten-tenant.ts";
import {
  createFenceWatch,
  createFreezeKeeper,
  createTenantFreezer,
  fenceAwareLogger,
  freezeStores,
  unfreezeStores,
  whollyFrozen,
} from "./tenant-fences.ts";
import { createRecordingLogger } from "./test-support.ts";

const AT = "2026-03-01T00:00:00.000Z";
const FROZEN: TenantFence = { state: "frozen", tenant: "acme", since: AT };
const FORGOTTEN: TenantFence = { state: "forgotten", tenant: "acme", since: AT };

// More calls than any test here makes of its stores. A mutant that keeps the code from ever
// settling would otherwise grow the record in a loop that never yields, which no test timeout
// stops, until the process runs out of memory: past it, the store throws and the loop ends.
const MOST_CALLS = 1_000;

const called = (calls: string[], call: string): void => {
  if (calls.length >= MOST_CALLS) throw new Error(`more than ${MOST_CALLS} calls to the stores`);
  calls.push(call);
};

// A fence that records what was asked of it under `name`, holding `held` until set.
const fenceOf = (name: string, calls: string[], held: TenantFence = { state: "open" }) => {
  let fence = held;
  const store: TenantFenceStore = {
    read: async () => fence,
    set: async (asked, options) => {
      called(calls, `${name} ${asked.state}`);
      fence = nextFence(fence, asked, options);
      return fence;
    },
  };
  return store;
};

// The key record, as `TenantKeys` writes it: a freeze against the revision it read, recorded as
// `keys stale` where another write landed since, an unfreeze always.
const recordOf = (calls: string[]) => {
  let revision = 1;
  return {
    revision: async () => revision,
    freeze: async (at: string, read: number) => {
      if (read !== revision) {
        called(calls, "keys stale");
        return null;
      }
      revision += 1;
      called(calls, `keys frozen ${at}`);
      return at;
    },
    unfreeze: async () => {
      revision += 1;
      called(calls, "keys open");
    },
  };
};

const storesOf = (calls: string[], held: Partial<Record<string, TenantFence>> = {}) => ({
  tenant: "acme",
  storage: { fence: fenceOf("storage", calls, held.storage) },
  readModels: [
    { storage: { fence: fenceOf("orders", calls, held.orders) } },
    { storage: { fence: fenceOf("totals", calls, held.totals) } },
  ],
  ledger: { fence: fenceOf("ledger", calls, held.ledger) },
  tenantKeys: recordOf(calls),
});

describe("freezing a tenant's stores", () => {
  it("fences the ledger, commits what it holds, then the database, the key record and the read models", async () => {
    const calls: string[] = [];
    const frozen = await freezeStores({
      ...storesOf(calls),
      clock: createFixedClock(new Date(AT)),
      drain: async () => {
        calls.push("drain");
      },
    });
    expect(frozen).toEqual({ tenant: "acme", frozenAt: AT });
    expect(calls).toEqual([
      "ledger frozen",
      "drain",
      "storage frozen",
      `keys frozen ${AT}`,
      "orders frozen",
      "totals frozen",
    ]);
  });

  it("goes round again once the key record changed since it read it, as an unfreeze that opened the database after that read lifts it", async () => {
    const calls: string[] = [];
    const stores = storesOf(calls);
    let lifted = false;
    const frozen = await freezeStores({
      ...stores,
      storage: {
        fence: {
          read: stores.storage.fence.read,
          set: async (asked, options) => {
            const set = await stores.storage.fence.set(asked, options);
            if (!lifted) {
              lifted = true;
              await stores.tenantKeys.unfreeze();
            }
            return set;
          },
        },
      },
      clock: createFixedClock(new Date(AT)),
      drain: async () => {
        calls.push("drain");
      },
    });
    expect(frozen).toEqual({ tenant: "acme", frozenAt: AT });
    expect(calls).toEqual([
      "ledger frozen",
      "drain",
      "storage frozen",
      "keys open",
      "keys stale",
      "ledger frozen",
      "drain",
      "storage frozen",
      `keys frozen ${AT}`,
      "orders frozen",
      "totals frozen",
    ]);
  });

  it("drains once though the key record changed while it drained, as a rotation writes it", async () => {
    const calls: string[] = [];
    const stores = storesOf(calls);
    const frozen = await freezeStores({
      ...stores,
      clock: createFixedClock(new Date(AT)),
      drain: async () => {
        calls.push("drain");
        await stores.tenantKeys.unfreeze();
      },
    });
    expect(frozen).toEqual({ tenant: "acme", frozenAt: AT });
    expect(calls).toEqual([
      "ledger frozen",
      "drain",
      "keys open",
      "storage frozen",
      `keys frozen ${AT}`,
      "orders frozen",
      "totals frozen",
    ]);
  });

  it("finishes a freeze cut short with the time it first took", async () => {
    const calls: string[] = [];
    const later = createFixedClock(new Date("2026-04-01T00:00:00.000Z"));
    const frozen = await freezeStores({
      ...storesOf(calls, { storage: FROZEN }),
      ledger: null,
      tenantKeys: null,
      clock: later,
      drain: async () => undefined,
    });
    expect(frozen).toEqual({ tenant: "acme", frozenAt: AT });
    expect(calls).toEqual(["storage frozen", "orders frozen", "totals frozen"]);
  });

  it("keeps the time the ledger's fence was first raised, by a freeze cut short before the database's", async () => {
    const stores = storesOf([], { ledger: FROZEN });
    const later = "2026-04-01T00:00:00.000Z";
    const frozen = await freezeStores({
      ...stores,
      clock: createFixedClock(new Date(later)),
      drain: async () => undefined,
    });
    expect(frozen).toEqual({ tenant: "acme", frozenAt: later });
    expect(await stores.ledger.fence.read()).toEqual({ ...FROZEN, token: expect.any(String) });
  });

  it("refuses a forgotten tenant, by its database or by its ledger, before it freezes anything more", async () => {
    const calls: string[] = [];
    const clock = createFixedClock(new Date(AT));
    const drain = async () => {
      calls.push("drain");
    };
    await expect(
      freezeStores({ ...storesOf(calls, { storage: FORGOTTEN }), clock, drain }),
    ).rejects.toBeInstanceOf(TenantForgottenError);
    expect(calls).toEqual([]);
    await expect(
      freezeStores({ ...storesOf(calls, { ledger: FORGOTTEN }), clock, drain }),
    ).rejects.toMatchObject({ code: "TENANT_FORGOTTEN", forgottenAt: AT });
    expect(calls).toEqual([]);
  });

  it("refuses a tenant its database says forgotten once the drain committed", async () => {
    const calls: string[] = [];
    const stores = storesOf(calls);
    await expect(
      freezeStores({
        ...stores,
        clock: createFixedClock(new Date(AT)),
        drain: async () => {
          await stores.storage.fence.set(FORGOTTEN);
        },
      }),
    ).rejects.toBeInstanceOf(TenantForgottenError);
    expect(calls).toEqual(["ledger frozen", "storage forgotten", "storage frozen"]);
  });

  it("lowers the ledger's fence back once the database's stands open under a token of its own, the read models' following it, when the drain rejects, and leaves a frozen database's as it is", async () => {
    const refused = new Error("an entry waits");
    const drain = async () => {
      throw refused;
    };
    const clock = createFixedClock(new Date(AT));
    const calls: string[] = [];
    const stores = storesOf(calls);
    await expect(freezeStores({ ...stores, clock, drain })).rejects.toBe(refused);
    expect(calls).toEqual([
      "ledger frozen",
      "storage open",
      "orders open",
      "totals open",
      "ledger open",
    ]);
    expect(await stores.ledger.fence.read()).toEqual({ state: "open" });
    const opened = await stores.storage.fence.read();
    expect(opened).toEqual({ state: "open", token: expect.any(String) });
    for (const { storage } of stores.readModels) expect(await storage.fence.read()).toEqual(opened);
    const cut: string[] = [];
    const short = storesOf(cut, { storage: FROZEN, ledger: FROZEN });
    await expect(freezeStores({ ...short, clock, drain })).rejects.toBe(refused);
    expect(cut).toEqual(["ledger frozen"]);
    expect(await short.ledger.fence.read()).toMatchObject(FROZEN);
    const unledgered: string[] = [];
    await expect(
      freezeStores({ ...storesOf(unledgered), ledger: null, clock, drain }),
    ).rejects.toBe(refused);
    expect(unledgered).toEqual([]);
  });

  describe("beside another freeze of the tenant whose drain commits what the ledger holds", () => {
    // The stores two instances of one tenant share; the ledger's fence lowered once `lowering`
    // lets it.
    const sharedOf = (lowering: Promise<void> = Promise.resolve()) => {
      const calls: string[] = [];
      const stores = storesOf(calls);
      const { fence } = stores.ledger;
      const ledger = {
        fence: {
          read: fence.read,
          set: async (asked: TenantFence, options?: TenantFenceSetOptions) => {
            if (asked.state === "open") await lowering;
            return fence.set(asked, options);
          },
        },
      };
      return { ...stores, ledger };
    };
    const clock = createFixedClock(new Date(AT));
    const refused = new Error("an entry waits");

    it("leaves the ledger frozen with the database, though the drain that rejects lowers it after the other raised it", async () => {
      const shared = sharedOf();
      let release: () => void = () => undefined;
      const draining = new Promise<void>((resolve) => {
        release = resolve;
      });
      const other = freezeStores({ ...shared, clock, drain: () => draining });
      await expect(
        freezeStores({
          ...shared,
          clock,
          drain: async () => {
            throw refused;
          },
        }),
      ).rejects.toBe(refused);
      release();
      const { frozenAt } = await other;

      expect(await shared.ledger.fence.read()).toMatchObject(FROZEN);
      expect(await whollyFrozen(shared)).toBe(frozenAt);
    });

    it("leaves the ledger's fence raised when the other froze the database before it lowered it", async () => {
      let lower: () => void = () => undefined;
      const shared = sharedOf(
        new Promise<void>((resolve) => {
          lower = resolve;
        }),
      );
      const rejected = freezeStores({
        ...shared,
        clock,
        drain: async () => {
          throw refused;
        },
      }).catch((error: unknown) => error);
      // It has read the database open and waits to lower the ledger's fence.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const { frozenAt } = await freezeStores({ ...shared, clock, drain: async () => undefined });
      lower();

      expect(await rejected).toBe(refused);
      expect(await shared.ledger.fence.read()).toMatchObject(FROZEN);
      expect(await whollyFrozen(shared)).toBe(frozenAt);
    });
  });

  it("freezes one at a time on an instance, so the ledger's fence one lowers is never open while the other freezes the database", async () => {
    const calls: string[] = [];
    const stores = storesOf(calls);
    let lowered: () => void = () => undefined;
    const lowering = new Promise<void>((resolve) => {
      lowered = resolve;
    });
    // The ledger's fence as each raise of the database's found it.
    const ledgerAtFreeze: string[] = [];
    const freezer = createTenantFreezer({
      ...stores,
      storage: {
        fence: {
          read: stores.storage.fence.read,
          set: async (asked, options) => {
            if (asked.state === "frozen") {
              ledgerAtFreeze.push((await stores.ledger.fence.read()).state);
            }
            return stores.storage.fence.set(asked, options);
          },
        },
      },
      ledger: {
        fence: {
          read: stores.ledger.fence.read,
          set: async (asked, options) => {
            const fence = await stores.ledger.fence.set(asked, options);
            if (asked.state === "open") lowered();
            return fence;
          },
        },
      },
      clock: createFixedClock(new Date(AT)),
    });
    const refused = new Error("an entry waits");
    const rejected = freezer
      .freeze(async () => {
        throw refused;
      })
      .catch((error: unknown) => error);
    // Drained once the other lowered the ledger's fence, as it would beside it.
    const { frozenAt } = await freezer.freeze(() => lowering);

    expect(await rejected).toBe(refused);
    expect(ledgerAtFreeze).toEqual(["frozen"]);
    expect(await whollyFrozen(stores)).toBe(frozenAt);
  });

  it("lifts every fence, the key record's first and again once the database's is open, and the ledger's last, and refuses a forgotten tenant", async () => {
    const calls: string[] = [];
    await unfreezeStores(storesOf(calls, { storage: FROZEN, ledger: FROZEN }));
    expect(calls).toEqual([
      "keys open",
      "storage open",
      "keys open",
      "orders open",
      "totals open",
      "ledger open",
    ]);
    const refused: string[] = [];
    await expect(unfreezeStores(storesOf(refused, { storage: FORGOTTEN }))).rejects.toBeInstanceOf(
      TenantForgottenError,
    );
    expect(refused).toEqual([]);
    await expect(unfreezeStores(storesOf([], { ledger: FORGOTTEN }))).rejects.toBeInstanceOf(
      TenantForgottenError,
    );
    await expect(
      unfreezeStores({ ...storesOf([], { storage: FROZEN }), ledger: null, tenantKeys: null }),
    ).resolves.toBeUndefined();
  });

  it("refuses a tenant a forgetting fenced after the unfreeze first read its database", async () => {
    const stores = storesOf([], { storage: FROZEN });
    let reads = 0;
    const storage = {
      fence: {
        read: async () => {
          reads += 1;
          if (reads > 3) throw new Error("the fence is read again and again");
          const found = await stores.storage.fence.read();
          await stores.storage.fence.set(FORGOTTEN);
          return found;
        },
        set: stores.storage.fence.set,
      },
    };
    await expect(
      unfreezeStores({ ...stores, storage, ledger: null, tenantKeys: null }),
    ).rejects.toBeInstanceOf(TenantForgottenError);
  });

  it("leaves a read model's fence a forgetting raised as it is, freezing and lifting the others", async () => {
    const calls: string[] = [];
    const stores = storesOf(calls, { orders: FORGOTTEN });
    await freezeStores({
      ...stores,
      clock: createFixedClock(new Date(AT)),
      drain: async () => undefined,
    });
    await unfreezeStores(stores);
    expect(calls).toEqual([
      "ledger frozen",
      "storage frozen",
      `keys frozen ${AT}`,
      "totals frozen",
      "keys open",
      "storage open",
      "keys open",
      "totals open",
      "ledger open",
    ]);
    expect(await stores.readModels[0]?.storage.fence.read()).toEqual(FORGOTTEN);
  });

  it("finds the tenant wholly frozen only once every store is", async () => {
    const whole = { storage: FROZEN, orders: FROZEN, totals: FROZEN, ledger: FROZEN };
    expect(await whollyFrozen(storesOf([], whole))).toBe(AT);
    expect(await whollyFrozen({ ...storesOf([], whole), ledger: null })).toBe(AT);
    for (const open of ["storage", "orders", "totals", "ledger"]) {
      expect(
        await whollyFrozen(storesOf([], { ...whole, [open]: { state: "open" } })),
        open,
      ).toBeNull();
    }
    expect(await whollyFrozen(storesOf([], { ...whole, storage: FORGOTTEN }))).toBeNull();
  });
});

describe("what an instance knows of its tenant's freeze", () => {
  it("reads the fence again once the interval passed, or at once when asked, and says when it thawed", async () => {
    const clock = createFixedClock(new Date(AT));
    let fence: TenantFence = FROZEN;
    let reads = 0;
    const { logger, entries } = createRecordingLogger();
    const watch = createFenceWatch({
      storage: {
        fence: {
          read: async () => {
            reads += 1;
            return fence;
          },
          set: async (asked) => asked,
        },
      },
      clock,
      logger,
      frozen: true,
    });
    expect(watch.frozen()).toBe(true);
    fence = { state: "open" };
    await watch.check();
    expect([reads, watch.frozen()]).toEqual([0, true]);
    clock.advance(TENANT_CHECK_INTERVAL_MS - 1);
    await watch.check();
    expect(reads).toBe(0);
    clock.advance(1);
    await Promise.all([watch.check(), watch.check()]);
    expect([reads, watch.frozen()]).toEqual([1, false]);
    expect(entries.map(({ message }) => message)).toEqual([
      "the tenant is no longer frozen: its background work goes on",
    ]);
    fence = FROZEN;
    await watch.check({ now: true });
    expect([reads, watch.frozen()]).toEqual([2, true]);
    expect(entries).toHaveLength(1);
    // A clock set back reads again at once.
    clock.set(new Date(Date.parse(AT) - 1));
    await watch.check();
    expect(reads).toBe(3);
  });

  it("says nothing of a thaw when the tenant was never frozen", async () => {
    const clock = createFixedClock(new Date(AT));
    const { logger, entries } = createRecordingLogger();
    const watch = createFenceWatch({
      storage: { fence: { read: async () => ({ state: "open" }), set: async (asked) => asked } },
      clock,
      logger,
      frozen: false,
    });
    await watch.check({ now: true });
    expect(watch.frozen()).toBe(false);
    expect(entries).toEqual([]);
  });

  it("knows the tenant frozen from a write a freeze refused, and from no other error", async () => {
    const clock = createFixedClock(new Date(AT));
    const { logger, entries } = createRecordingLogger();
    let reads = 0;
    const watch = createFenceWatch({
      storage: {
        fence: {
          read: async () => {
            reads += 1;
            return FROZEN;
          },
          set: async (asked) => asked,
        },
      },
      clock,
      logger,
      frozen: false,
    });
    watch.refused(new Error("database down"));
    watch.refused(new TenantForgottenError("acme", AT));
    expect(watch.frozen()).toBe(false);
    clock.advance(TENANT_CHECK_INTERVAL_MS - 1);
    watch.refused(new TenantFrozenError("acme", AT));
    watch.refused(new TenantFrozenError("acme", AT));
    expect(watch.frozen()).toBe(true);
    expect(entries.map(({ message, fields }) => [message, fields])).toEqual([
      ["the tenant is frozen: its background work waits for it to thaw", { frozenAt: AT }],
    ]);
    // The refusal counts as a reading: the next one waits the interval from it.
    clock.advance(TENANT_CHECK_INTERVAL_MS - 1);
    await watch.check();
    expect(reads).toBe(0);
  });

  it("logs a write a fence refused as information, and any other error as an error", () => {
    const { logger, entries } = createRecordingLogger();
    const refused: unknown[] = [];
    const aware = fenceAwareLogger(logger, (error) => refused.push(error));
    const frozen = new TenantFrozenError("acme", AT);
    const forgotten = new TenantForgottenError("acme", AT);
    aware.error("a pass failed", { error: frozen, subscriber: "s" });
    aware.error("a pass failed", { error: forgotten });
    aware.error("a pass failed", { error: new Error("down") });
    aware.error("no fields");
    aware.warn("warned", { a: 1 });
    aware.info("told", { b: 2 });
    aware.debug("traced", { c: 3 });
    expect(refused).toEqual([frozen, forgotten]);
    expect(
      entries.map(({ level, message, fields }) => [
        level,
        message,
        fields?.errorName,
        fields?.fenced,
        fields?.subscriber ?? fields?.a ?? fields?.b ?? fields?.c,
      ]),
    ).toEqual([
      ["info", "a pass failed", "TenantFrozenError", "TENANT_FROZEN", "s"],
      ["info", "a pass failed", "TenantForgottenError", "TENANT_FORGOTTEN", undefined],
      ["error", "a pass failed", "Error", undefined, undefined],
      ["error", "no fields", undefined, undefined, undefined],
      ["warn", "warned", undefined, undefined, 1],
      ["info", "told", undefined, undefined, 2],
      ["debug", "traced", undefined, undefined, 3],
    ]);
  });
});

describe("keeping a freeze the tenant key record holds", () => {
  // `held` the fence of each database, the storage's first; the ledger's last when `ledger` holds one.
  const keeperOf = (
    record: () => Promise<string | null>,
    held: TenantFence[],
    ledger: TenantFence | null = null,
  ) => {
    const clock = createFixedClock(new Date(AT));
    const { logger, entries } = createRecordingLogger();
    const reads: string[] = [];
    const stores = [...held, ...(ledger === null ? [] : [ledger])].map((fence, index) => {
      let current = fence;
      return {
        fence: {
          read: async () => {
            called(reads, `read ${index}`);
            return current;
          },
          set: async (asked: TenantFence, options?: TenantFenceSetOptions) => {
            called(reads, `set ${index} ${asked.state}`);
            current = nextFence(current, asked, options);
            return current;
          },
        },
        current: () => current,
      };
    });
    const [storage, ...readModels] = stores.slice(0, held.length);
    if (storage === undefined) throw new Error("a database's fence is needed");
    const keeper = createFreezeKeeper({
      tenant: "acme",
      storage,
      readModels: () => readModels,
      ledger: stores[held.length] ?? null,
      record,
      clock,
      logger,
    });
    return { keeper, clock, entries, reads, stores };
  };

  it("raises again the fence a database shows open while the record says frozen, and logs it", async () => {
    const { keeper, entries, stores } = keeperOf(async () => AT, [{ state: "open" }, FROZEN]);
    expect(await keeper.keep()).toBe(true);
    expect(stores.map(({ current }) => current())).toEqual([
      { ...FROZEN, token: expect.any(String) },
      FROZEN,
    ]);
    expect(entries).toEqual([
      {
        level: "warn",
        message:
          "the tenant is frozen and a database's fence was open, as a copy restored by hand leaves it: raised again",
        fields: { tenant: "acme", frozenAt: AT, databases: 1 },
      },
    ]);
    expect(await keeper.keep()).toBe(false);
  });

  it("raises the ledger's fence before a database's, and lowers it last once a thaw lowered the record meanwhile", async () => {
    const raised = keeperOf(async () => AT, [{ state: "open" }], { state: "open" });
    expect(await raised.keeper.keep()).toBe(true);
    expect(raised.reads.filter((step) => step.startsWith("set"))).toEqual([
      "set 1 frozen",
      "set 0 frozen",
    ]);
    expect(raised.stores.map(({ current }) => current().state)).toEqual(["frozen", "frozen"]);
    const answers = [AT, AT, null];
    const thawed = keeperOf(async () => answers.shift() ?? null, [{ state: "open" }], {
      state: "open",
    });
    expect(await thawed.keeper.keep()).toBe(false);
    expect(thawed.reads.filter((step) => step.startsWith("set"))).toEqual([
      "set 1 frozen",
      "set 0 frozen",
      "set 0 open",
      "set 0 open",
      "set 1 open",
    ]);
    expect(thawed.stores.map(({ current }) => current().state)).toEqual(["open", "open"]);
  });

  it("lowers back the read models' fences it raised with the database's, once a thaw lowered the record meanwhile", async () => {
    const answers = [AT, AT, null];
    const { keeper, stores } = keeperOf(
      async () => answers.shift() ?? null,
      [{ state: "open" }, { state: "open" }],
      { state: "open" },
    );
    expect(await keeper.keep()).toBe(false);
    const [storage, readModel, ledger] = stores.map(({ current }) => current());
    expect(storage).toEqual({ state: "open", token: expect.any(String) });
    expect(readModel).toEqual(storage);
    expect(ledger).toEqual({ state: "open" });
  });

  it("raises nothing, and logs nothing, when another call changed each open fence after it read it", async () => {
    let fence: TenantFence = { state: "open" };
    const changed: TenantFence = { state: "open", token: "another call's" };
    const { logger, entries } = createRecordingLogger();
    const keeper = createFreezeKeeper({
      tenant: "acme",
      storage: {
        fence: {
          read: async () => fence,
          set: async (asked, options) => {
            fence = nextFence(changed, asked, options);
            return fence;
          },
        },
      },
      readModels: () => [],
      ledger: null,
      record: async () => AT,
      clock: createFixedClock(new Date(AT)),
      logger,
    });
    expect(await keeper.keep()).toBe(false);
    expect(fence).toEqual(changed);
    expect(entries).toEqual([]);
  });

  it("reads no fence while the record says the tenant is not frozen, and the record once an interval", async () => {
    let records = 0;
    const { keeper, clock, reads } = keeperOf(async () => {
      records += 1;
      return null;
    }, [{ state: "open" }]);
    expect(await keeper.keep()).toBe(false);
    expect(await keeper.keep()).toBe(false);
    expect([records, reads]).toEqual([1, []]);
    clock.advance(TENANT_CHECK_INTERVAL_MS - 1);
    await keeper.keep();
    expect(records).toBe(1);
    clock.advance(1);
    await keeper.keep();
    expect(records).toBe(2);
    // A clock set back reads it again at once.
    clock.set(new Date(Date.parse(AT) - 1));
    await keeper.keep();
    expect(records).toBe(3);
  });

  it("lowers back what it raised once a thaw lowered the record meanwhile", async () => {
    const answers = [AT, AT, null];
    const { keeper, stores, entries } = keeperOf(
      async () => answers.shift() ?? null,
      [{ state: "open" }],
    );
    expect(await keeper.keep()).toBe(false);
    expect(stores[0]?.current()).toEqual({ state: "open", token: expect.any(String) });
    expect(entries).toEqual([]);
    expect(await keeper.keep()).toBe(false);
  });

  it("forgets a freeze the record no longer holds once it reads it again, and reads no fence then", async () => {
    const { keeper, clock, reads } = keeperOf(async () => null, [{ state: "open" }]);
    keeper.recorded(AT);
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    expect(await keeper.keep()).toBe(false);
    expect(reads).toEqual([]);
  });

  it("raises nothing once the record, read again, says the freeze was lifted", async () => {
    const answers = [AT, null];
    const { keeper, reads } = keeperOf(async () => answers.shift() ?? null, [{ state: "open" }]);
    expect(await keeper.keep()).toBe(false);
    expect(reads).toEqual(["read 0"]);
    expect(await keeper.keep()).toBe(false);
    expect(reads).toEqual(["read 0"]);
  });

  it("raises nothing on a record it could not read, logged, and goes on with what it read before", async () => {
    let failing = false;
    let since: string | null = null;
    const { keeper, clock, stores, entries, reads } = keeperOf(async () => {
      if (failing) throw new Error("store down");
      return since;
    }, [{ state: "open" }]);
    expect(await keeper.keep()).toBe(false);
    since = AT;
    keeper.recorded(AT);
    failing = true;
    // Unread once the interval passed, the freeze it last knew of stands, and its fences are read.
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    expect(await keeper.keep()).toBe(false);
    expect(stores[0]?.current()).toEqual({ state: "open" });
    expect(reads).toEqual(["read 0"]);
    const unread = {
      level: "error",
      message: "the tenant key record could not be read for the tenant's freeze",
      fields: expect.objectContaining({ errorName: "Error", errorMessage: "store down" }),
    };
    expect(entries).toEqual([unread, unread]);
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    failing = false;
    expect(await keeper.keep()).toBe(true);
    keeper.recorded(null);
    expect(await keeper.keep()).toBe(false);
  });
});
