import { describe, expect, it } from "vitest";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { TenantFence } from "../../adapter/storage/tenant-fence.ts";
import { forgetLedgerContract } from "../../adapter/testing/forget-ledger.contract.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import {
  boundForgetLedger,
  defineForgetLedger,
  openForgetLedger,
  openForgetLedgerThrough,
} from "./forget-ledger.ts";

describe("a forget ledger bounded in time", () => {
  it("names the fence's read or set, or the read by landing, that did not answer in time", async () => {
    const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
    const never = new Promise<never>(() => undefined);
    const ledger = boundForgetLedger({
      ledger: {
        append: async () => undefined,
        read: async () => [],
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        readLanded: () => never,
        fence: { read: () => never, set: () => never },
      },
      timeoutMs: 1_000,
      clock,
    });
    const reading = ledger.fence.read();
    const setting = ledger.fence.set({ state: "open" });
    const landing = ledger.readLanded?.({ limit: 1 });
    clock.advance(1_000);
    await expect(reading).rejects.toMatchObject({ operation: "fence.read", timeoutMs: 1_000 });
    await expect(setting).rejects.toMatchObject({ operation: "fence.set" });
    await expect(landing).rejects.toMatchObject({ operation: "readLanded" });
  });

  it("tells the store the ledger it bounds tells, and none when it tells none", () => {
    const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
    const ledger = {
      append: async () => undefined,
      read: async () => [],
      readLanded: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: {
        read: async () => ({ state: "open" as const }),
        set: async (fence: TenantFence) => fence,
      },
    };
    const store = {};
    expect(
      boundForgetLedger({ ledger: { ...ledger, storeId: store }, timeoutMs: 1_000, clock }).storeId,
    ).toBe(store);
    expect("storeId" in boundForgetLedger({ ledger, timeoutMs: 1_000, clock })).toBe(false);
  });
});

describe("a tenant's ledger in a store another tenant's configuration opened", () => {
  // A definition that picks a store by tenant, `alpha`'s and a default one, which logs what it
  // opens and closes.
  const setUp = ({
    forTenant = "same",
    failClose,
    refuses,
  }: {
    readonly forTenant?: "same" | "none" | "other" | "throws";
    readonly failClose?: string;
    // A tenant the definition opens no store for.
    readonly refuses?: string;
  } = {}) => {
    const log: string[] = [];
    const ledgerIn = (store: string, tenant: string): ForgetLedger => ({
      storeId: store,
      append: async () => undefined,
      read: async () => [],
      readLanded: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
      close: async () => {
        log.push(`close ${store}/${tenant}`);
        if (failClose === `${store}/${tenant}`) throw new Error(`${store}/${tenant} did not close`);
      },
      ...(forTenant === "none" || store === "default"
        ? {}
        : {
            forTenant: async (other: string) => {
              if (forTenant === "throws") throw new Error("no ledger for it");
              log.push(`give ${store}/${other}`);
              return ledgerIn(forTenant === "other" ? "default" : store, other);
            },
          }),
    });
    const source = defineForgetLedger(({ tenant }) => {
      if (tenant === refuses) throw new Error(`no store for ${tenant}`);
      const store = tenant === "alpha" ? "alpha-store" : "default";
      log.push(`open ${store}/${tenant}`);
      return ledgerIn(store, tenant);
    });
    const through = (tenant: string, via: string, store?: unknown) =>
      openForgetLedgerThrough({
        source,
        storage: memory(),
        env: {},
        tenant,
        through: via,
        ...(store === undefined ? {} : { store }),
      });
    return { log, through };
  };

  it("opens the tenant's own when it is through itself", async () => {
    const { log, through } = setUp();
    const opened = await through("alpha", "alpha");
    expect(opened.given).toBe(false);
    await opened.close();
    expect(log).toEqual(["open alpha-store/alpha", "close alpha-store/alpha"]);
  });

  it("opens the tenant's own when it keeps its entries in that store, closing the other tenant's", async () => {
    const { log, through } = setUp();
    const opened = await through("beta", "gamma");
    expect(opened.ledger.storeId).toBe("default");
    expect(opened.given).toBe(false);
    await opened.close();
    expect(log).toEqual([
      "open default/beta",
      "open default/gamma",
      "close default/gamma",
      "close default/beta",
    ]);
    // Told the store, it opens the other tenant's only when needed.
    log.length = 0;
    await (await through("beta", "gamma", "default")).close();
    expect(log).toEqual(["open default/beta", "close default/beta"]);
  });

  it("asks the other tenant's ledger for the tenant's in its store, and closes both", async () => {
    for (const store of [undefined, "alpha-store"]) {
      const { log, through } = setUp();
      const opened = await through("beta", "alpha", store);
      expect(opened.ledger.storeId).toBe("alpha-store");
      expect(opened.given).toBe(true);
      await opened.close();
      expect(log).toEqual([
        "open default/beta",
        ...(store === undefined ? ["open alpha-store/alpha", "close default/beta"] : []),
        ...(store === undefined ? [] : ["close default/beta", "open alpha-store/alpha"]),
        "give alpha-store/beta",
        "close alpha-store/beta",
        "close alpha-store/alpha",
      ]);
    }
  });

  it("refuses, closing all it opened, a store it cannot reach for the tenant, or one forTenant opens elsewhere", async () => {
    for (const [forTenant, message, given] of [
      [
        "none",
        "A forget ledger's store holds entries of beta that its configuration does not open for it: give that store's ledger forTenant()",
        [],
      ],
      [
        "other",
        "A forget ledger's forTenant() gave a ledger that does not tell the same store by its storeId",
        ["give alpha-store/beta", "close default/beta"],
      ],
      ["throws", "no ledger for it", []],
    ] as const) {
      const { log, through } = setUp({ forTenant });
      await expect(through("beta", "alpha")).rejects.toThrow(message);
      expect(log).toEqual([
        "open default/beta",
        "open alpha-store/alpha",
        "close default/beta",
        ...given,
        "close alpha-store/alpha",
      ]);
    }
    const { through } = setUp({ forTenant: "none" });
    await expect(through("beta", "alpha")).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("asks the other tenant's ledger though the definition opens nothing for the tenant, and rejects with why it did not when nothing reaches it", async () => {
    const { log, through } = setUp({ refuses: "beta" });
    const opened = await through("beta", "alpha");
    expect(opened.ledger.storeId).toBe("alpha-store");
    await opened.close();
    expect(log).toEqual([
      "open alpha-store/alpha",
      "give alpha-store/beta",
      "close alpha-store/beta",
      "close alpha-store/alpha",
    ]);
    const unreached = setUp({ refuses: "beta", forTenant: "none" });
    await expect(unreached.through("beta", "alpha")).rejects.toMatchObject({
      message: "no store for beta",
    });
    expect(unreached.log).toEqual(["open alpha-store/alpha", "close alpha-store/alpha"]);
    // Through itself, what the definition refuses rejects.
    await expect(setUp({ refuses: "beta" }).through("beta", "beta")).rejects.toThrow(
      "no store for beta",
    );
  });

  it("closes the tenant's own, and rejects, when the other tenant's cannot be opened", async () => {
    const { log, through } = setUp({ refuses: "alpha" });
    await expect(through("beta", "alpha")).rejects.toMatchObject({ message: "no store for alpha" });
    expect(log).toEqual(["open default/beta", "close default/beta"]);
  });

  it("closes the tenant's own, and rejects, when the other tenant's does not close", async () => {
    const { log, through } = setUp({ failClose: "default/gamma" });
    await expect(through("beta", "gamma")).rejects.toThrow("default/gamma did not close");
    expect(log).toEqual([
      "open default/beta",
      "open default/gamma",
      "close default/gamma",
      "close default/beta",
    ]);
  });

  it("closes the other tenant's though the one given does not close", async () => {
    const { log, through } = setUp({ failClose: "alpha-store/beta" });
    const opened = await through("beta", "alpha");
    await expect(opened.close()).rejects.toThrow("alpha-store/beta did not close");
    expect(log.slice(-2)).toEqual(["close alpha-store/beta", "close alpha-store/alpha"]);
  });
});

describe("a forget ledger that opens another tenant's by forTenant", () => {
  forgetLedgerContract({
    create: async () => {
      const ledgers = createMemoryForgetLedgers();
      const open = (tenant: string): ForgetLedger => ({
        ...ledgers.ledgerOf(tenant),
        storeId: ledgers,
        forTenant: async (other) => open(other),
      });
      return async (tenant) => open(tenant);
    },
  });
});

describe("a forget ledger that declares how late its reads show a write", () => {
  // Declared at runtime, as a ledger of your own written before Bounda refused it in its types.
  const lagging = (closed: string[], name: string): ForgetLedger => ({
    ...createMemoryForgetLedgers().ledgerOf("acme"),
    ...({ visibilityDelayMs: 60_000 } as object),
    close: async () => {
      closed.push(name);
    },
  });

  it("is refused when opened, with a configuration error that names the change, and closed", async () => {
    const closed: string[] = [];
    const sources = [
      defineForgetLedger(() => lagging(closed, "defined")),
      { ...memory(), createForgetLedger: async () => lagging(closed, "adapter") },
    ];
    for (const source of sources) {
      const opening = openForgetLedger({ source, storage: memory(), env: {}, tenant: "acme" });
      await expect(opening).rejects.toBeInstanceOf(ConfigurationError);
      await expect(opening).rejects.toThrow(
        /declares visibilityDelayMs, which Bounda no longer takes: a forget ledger must show every write it accepted to the next read/,
      );
    }
    expect(closed).toEqual(["defined", "adapter"]);
  });

  it("is refused without readLanded, with a configuration error that names the change, and closed", async () => {
    const closed: string[] = [];
    const byTime = (name: string): ForgetLedger => {
      const { readLanded: _, ...ledger } = createMemoryForgetLedgers().ledgerOf("acme");
      return {
        ...(ledger as ForgetLedger),
        close: async () => {
          closed.push(name);
        },
      };
    };
    const sources = [
      defineForgetLedger(() => byTime("defined")),
      { ...memory(), createForgetLedger: async () => byTime("adapter") },
    ];
    for (const source of sources) {
      const opening = openForgetLedger({ source, storage: memory(), env: {}, tenant: "acme" });
      await expect(opening).rejects.toBeInstanceOf(ConfigurationError);
      await expect(opening).rejects.toThrow(
        /has no readLanded, which every forget ledger now gives: read by time, an entry that lands after a reconciliation read past its time is never applied again after a restore/,
      );
    }
    expect(closed).toEqual(["defined", "adapter"]);
  });

  it("is refused when another tenant's ledger gives it by forTenant, closing all it opened", async () => {
    // A store told by text names the configuration's scope; one told by an object does not.
    const objectStore = {};
    for (const [alphaStore, closes, given] of [
      ["alpha-store", true, "lagging"],
      [objectStore, true, "lagging"],
      // One that cannot be closed is refused all the same.
      ["alpha-store", false, "lagging"],
      // Nor one without readLanded, scoped or not.
      ["alpha-store", true, "byTime"],
      [objectStore, true, "byTime"],
    ] as const) {
      const closed: string[] = [];
      const source = defineForgetLedger(({ tenant }) => ({
        ...createMemoryForgetLedgers().ledgerOf(tenant),
        storeId: tenant === "alpha" ? alphaStore : "default",
        forTenant: async (other: string) => {
          const refused = lagging(closed, `given ${other}`);
          const { close: _, ...unclosable } = refused;
          const { readLanded: __, visibilityDelayMs: ___, ...byTime } = refused;
          return {
            ...((given === "byTime" ? byTime : closes ? refused : unclosable) as ForgetLedger),
            storeId: alphaStore,
          };
        },
        close: async () => {
          closed.push(tenant);
        },
      }));
      await expect(
        openForgetLedgerThrough({
          source,
          storage: memory(),
          env: {},
          tenant: "beta",
          through: "alpha",
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      expect(closed).toEqual(closes ? ["beta", "given beta", "alpha"] : ["beta", "alpha"]);
    }
  });
});
