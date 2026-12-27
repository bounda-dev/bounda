import { describe, expect, it } from "vitest";
import type { AdapterDefinition } from "../adapter/adapter-definition.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { gdpr } from "../kernel/laws/gdpr.ts";
import { defineForgetLedger } from "../kernel/personal-data/forget-ledger.ts";
import { masterKey } from "../kernel/personal-data/master-key.ts";
import { defineTenantKeyStore } from "../kernel/personal-data/tenant-key-source.ts";
import { keepsNothing } from "../kernel/test-support.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import {
  DEFAULT_DEAD_LETTER_RETENTION_MS,
  DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
  DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
  DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS,
} from "./defaults.ts";
import { resolveConfig } from "./schema.ts";

const sqlite: AdapterDefinition<"sqlite", { path: string }> = {
  kind: "bounda-adapter",
  name: "sqlite",
  options: { path: "./data.db" },
};

const postgres: AdapterDefinition<"postgresql", { url: string }> = {
  kind: "bounda-adapter",
  name: "postgresql",
  options: { url: "postgres://localhost/app" },
};

const keyWrapper = masterKey({ from: "BOUNDA_MASTER_KEY" });
const tenantKeys = defineTenantKeyStore(() => createMemoryTenantKeyStore());
const formerKeys = defineTenantKeyStore(() => createMemoryTenantKeyStore());
const forgetLedger = defineForgetLedger(() => ({
  append: async () => {},
  read: async () => [],
  readLanded: async () => [],
  readMark: async () => [],
  raiseMark: async () => undefined,
  clear: async () => true,
  fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
}));

const formerLedger = defineForgetLedger(forgetLedger.create);
const message = (config: unknown): string => {
  try {
    resolveConfig(config as never, [gdpr], null);
  } catch (error) {
    if (error instanceof ConfigurationError) return error.message;
    throw error;
  }
  throw new Error("expected resolveConfig to throw");
};

describe("resolveConfig", () => {
  it("keeps resolved dead letters and subscribers' last failures 30 days when their retention is left out", () => {
    const day = 86_400_000;
    expect(DEFAULT_DEAD_LETTER_RETENTION_MS).toBe(30 * day);
    expect(DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS).toBe(30 * day);
  });

  it("runs the check of storage and of every read model's adapter, handed the names of the app's laws, and refuses what they refuse", () => {
    const checked: string[] = [];
    const checking = (name: string, refusal?: string): AdapterDefinition => ({
      ...memory(),
      check: (config, laws) => {
        checked.push(`${name}:${config.storage === storage}:${laws.join("+")}`);
        if (refusal !== undefined) throw new ConfigurationError(refusal);
      },
    });
    const storage = checking("storage");
    resolveConfig(
      { storage, readModels: { orders: checking("orders") } },
      [gdpr, keepsNothing],
      null,
    );
    expect(checked).toEqual(["storage:true:gdpr+keeps-nothing", "orders:true:gdpr+keeps-nothing"]);
    expect(() =>
      resolveConfig(
        { storage, readModels: { orders: checking("orders", "kept elsewhere") } },
        [gdpr],
        null,
      ),
    ).toThrow(new ConfigurationError("kept elsewhere"));
  });

  it("fills every default from a minimal config", () => {
    const resolved = resolveConfig({ storage: sqlite }, [gdpr], null);
    expect(resolved.storage).toBe(sqlite);
    expect(resolved.readModels).toEqual({});
    expect(resolved.ports).toEqual({});
    expect(resolved.runtime).toEqual({
      role: "all",
      commands: { concurrencyRetries: 3, timeoutMs: 30_000, idempotencyKeyLifetimeMs: 86_400_000 },
      policies: {
        retry: { strategy: "exponential", maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 },
        timeoutMs: 30_000,
        maxChainDepth: 25,
      },
      processes: {
        retry: { strategy: "exponential", maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 },
        timeoutMs: 604_800_000,
        handlerTimeoutMs: 30_000,
      },
      dispatcher: {
        pollIntervalMs: 100,
        idleIntervalMs: 30_000,
        batchSize: 100,
        projectionBatchTimeMs: 250,
        backoff: { baseDelayMs: 1_000, maxDelayMs: 30_000 },
        catchUp: { timeoutMs: 2_000, pollIntervalMs: 15 },
      },
      personalData: {
        laws: ["gdpr"],
        retention: null,
        keyWrapper: null,
        tenantKeys: null,
        formerTenantKeys: [],
        forgetLedger: null,
        formerForgetLedgers: [],
      },
      deadLetters: { retentionMs: DEFAULT_DEAD_LETTER_RETENTION_MS },
      subscriberFailures: { retentionMs: DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS },
      telemetry: { errorText: "omit" },
      overrides: {},
    });
  });

  it("converts durations to milliseconds and keeps explicit values", () => {
    const resolved = resolveConfig(
      {
        storage: postgres,
        readModels: { "users-directory": sqlite },
        runtime: {
          role: "worker",
          commands: { concurrencyRetries: 0, timeout: "5s", idempotencyKeyLifetime: "1h" },
          policies: {
            retry: { strategy: "fixed", maxAttempts: 5, baseDelay: "2s" },
            timeout: "1m",
          },
          processes: { timeout: "48h", handlerTimeout: "2m" },
          dispatcher: {
            pollInterval: 250,
            idleInterval: "1m",
            batchSize: 10,
            projectionBatchTime: "2s",
            backoff: { baseDelay: "500ms", maxDelay: "1m" },
            catchUp: { timeout: "5s", pollInterval: 50 },
          },
          personalData: {
            retention: "30d",
            keyWrapper,
            tenantKeys,
            formerTenantKeys: [formerKeys],
            forgetLedger: {
              store: forgetLedger,
              reconcileEvery: "1m",
              keepFor: "90d",
              timeout: "3s",
            },
            formerForgetLedgers: [formerLedger],
          },
          deadLetters: { retention: "7d" },
          subscriberFailures: { retention: "2d" },
        },
        ports: { order: { inventory: "http" } },
      },
      [gdpr],
      null,
    );
    expect(resolved.runtime.role).toBe("worker");
    expect(resolved.runtime.commands).toEqual({
      concurrencyRetries: 0,
      timeoutMs: 5_000,
      idempotencyKeyLifetimeMs: 3_600_000,
    });
    expect(resolved.runtime.policies.retry).toEqual({
      strategy: "fixed",
      maxAttempts: 5,
      baseDelayMs: 2_000,
      maxDelayMs: 30_000,
    });
    expect(resolved.runtime.policies.timeoutMs).toBe(60_000);
    expect(resolved.runtime.processes.timeoutMs).toBe(172_800_000);
    expect(resolved.runtime.processes.handlerTimeoutMs).toBe(120_000);
    expect(resolved.runtime.dispatcher).toEqual({
      pollIntervalMs: 250,
      idleIntervalMs: 60_000,
      batchSize: 10,
      projectionBatchTimeMs: 2_000,
      backoff: { baseDelayMs: 500, maxDelayMs: 60_000 },
      catchUp: { timeoutMs: 5_000, pollIntervalMs: 50 },
    });
    expect(resolved.runtime.personalData).toEqual({
      laws: ["gdpr"],
      retention: { months: 0, ms: 2_592_000_000 },
      keyWrapper,
      tenantKeys,
      formerTenantKeys: [formerKeys],
      forgetLedger: {
        store: forgetLedger,
        reconcileEveryMs: 60_000,
        keepForMs: 7_776_000_000,
        timeoutMs: 3_000,
      },
      formerForgetLedgers: [formerLedger],
    });
    expect(resolved.runtime.deadLetters).toEqual({ retentionMs: 604_800_000 });
    expect(resolved.runtime.subscriberFailures).toEqual({ retentionMs: 172_800_000 });
    const ledgerDatabase = memory();
    const defaulted = resolveConfig(
      {
        storage: sqlite,
        runtime: { personalData: { forgetLedger: { store: ledgerDatabase } } },
      },
      [gdpr],
      null,
    ).runtime.personalData.forgetLedger;
    expect(defaulted).toEqual({
      store: ledgerDatabase,
      reconcileEveryMs: DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
      keepForMs: null,
      timeoutMs: DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
    });
    expect(defaulted?.store).toBe(ledgerDatabase);
    expect(resolved.readModels["users-directory"]).toBe(sqlite);
    expect(resolved.ports.order?.inventory).toBe("http");
  });

  it("resolves per-aggregate overrides on top of the global values", () => {
    const resolved = resolveConfig(
      {
        storage: sqlite,
        runtime: {
          commands: { timeout: "10s" },
          policies: { maxChainDepth: 10, timeout: "20s" },
          overrides: {
            order: { policies: { maxChainDepth: 3 } },
            payment: { commands: { timeout: "1m" }, processes: { handlerTimeout: "5m" } },
          },
        },
      },
      [gdpr],
      null,
    );
    expect(resolved.forAggregate("order")).toEqual({
      commands: { timeoutMs: 10_000 },
      policies: {
        retry: { strategy: "exponential", maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 30_000 },
        timeoutMs: 20_000,
        maxChainDepth: 3,
      },
      processes: resolved.runtime.processes,
      snapshot: null,
    });
    expect(resolved.forAggregate("payment").commands).toEqual({ timeoutMs: 60_000 });
    expect(resolved.forAggregate("payment").processes).toEqual({
      ...resolved.runtime.processes,
      handlerTimeoutMs: 300_000,
    });
    expect(resolved.forAggregate("customer")).toEqual({
      commands: { timeoutMs: 10_000 },
      policies: resolved.runtime.policies,
      processes: resolved.runtime.processes,
      snapshot: null,
    });
    expect(resolved.forAggregate("customer").policies.maxChainDepth).toBe(10);
  });

  it("resolves the snapshot settings of an aggregate that opts in, and none for the rest", () => {
    const resolved = resolveConfig(
      {
        storage: sqlite,
        runtime: {
          overrides: {
            order: { snapshot: { every: 200 } },
            payment: { snapshot: { every: 50, verify: 0, version: 2 }, commands: { timeout: 1 } },
            customer: {},
          },
        },
      },
      [gdpr],
      null,
    );
    expect(resolved.forAggregate("order").snapshot).toEqual({
      every: 200,
      verify: 0.01,
      version: 1,
    });
    expect(resolved.forAggregate("payment").snapshot).toEqual({
      every: 50,
      verify: 0,
      version: 2,
    });
    expect(resolved.forAggregate("customer").snapshot).toBeNull();
    expect(resolved.forAggregate("ledger").snapshot).toBeNull();
  });

  it("rejects malformed snapshot settings with their path", () => {
    const snapshot = (value: unknown) =>
      message({ storage: sqlite, runtime: { overrides: { order: { snapshot: value } } } });
    expect(snapshot({})).toContain("runtime.overrides.order.snapshot.every:");
    expect(snapshot({ every: 0 })).toContain("runtime.overrides.order.snapshot.every:");
    expect(snapshot({ every: 1.5 })).toContain("runtime.overrides.order.snapshot.every:");
    expect(snapshot({ every: 10, verify: 2 })).toContain(
      "runtime.overrides.order.snapshot.verify:",
    );
    expect(snapshot({ every: 10, verify: -1 })).toContain(
      "runtime.overrides.order.snapshot.verify:",
    );
    expect(snapshot({ every: 10, version: 0 })).toContain(
      "runtime.overrides.order.snapshot.version:",
    );
    expect(snapshot({ every: 10, sample: 1 })).toMatch(
      /runtime\.overrides\.order\.snapshot: .*sample/,
    );
    expect(() =>
      resolveConfig(
        {
          storage: sqlite,
          runtime: { overrides: { order: { snapshot: { every: 10, verify: 1, version: 1 } } } },
        },
        [gdpr],
        null,
      ),
    ).not.toThrow();
  });

  it("rejects a storage that is not an adapter definition", () => {
    expect(message({ storage: { path: "./x.db" } })).toContain(
      "storage: Expected an adapter definition such as sqlite({ ... })",
    );
    expect(message({})).toContain("storage:");
  });

  it("rejects malformed durations with their path", () => {
    expect(message({ storage: sqlite, runtime: { policies: { timeout: "7 days" } } })).toContain(
      'runtime.policies.timeout: Invalid duration: "7 days"',
    );
  });

  it("rejects a handler timeout of nothing", () => {
    expect(message({ storage: sqlite, runtime: { commands: { timeout: 0 } } })).toContain(
      "runtime.commands.timeout: Expected a duration longer than 0",
    );
    expect(
      message({
        storage: sqlite,
        runtime: { overrides: { order: { policies: { timeout: "0s" } } } },
      }),
    ).toContain("runtime.overrides.order.policies.timeout: Expected a duration longer than 0");
    expect(
      message({ storage: sqlite, runtime: { processes: { handlerTimeout: "0s" } } }),
    ).toContain("runtime.processes.handlerTimeout: Expected a duration longer than 0");
    expect(message({ storage: sqlite, runtime: { personalData: { retention: 0 } } })).toContain(
      "runtime.personalData.retention: Expected a retention longer than 0",
    );
    expect(
      message({ storage: sqlite, runtime: { personalData: { retention: "1.5y" as "1y" } } }),
    ).toContain("runtime.personalData.retention: Invalid retention");
    expect(message({ storage: sqlite, runtime: { personalData: { retention: "0mo" } } })).toContain(
      "runtime.personalData.retention: Expected a retention longer than 0",
    );
    expect(
      resolveConfig(
        { storage: sqlite, runtime: { personalData: { retention: "1mo" } } },
        [gdpr],
        null,
      ).runtime.personalData.retention,
    ).toEqual({ months: 1, ms: 0 });
    expect(message({ storage: sqlite, runtime: { deadLetters: { retention: 0 } } })).toContain(
      "runtime.deadLetters.retention: Expected a duration longer than 0",
    );
    expect(
      message({ storage: sqlite, runtime: { subscriberFailures: { retention: "0s" } } }),
    ).toContain("runtime.subscriberFailures.retention: Expected a duration longer than 0");
    expect(
      message({ storage: sqlite, runtime: { personalData: { keyWrapper: "BOUNDA_MASTER_KEY" } } }),
    ).toContain(
      'runtime.personalData.keyWrapper: Expected a key wrapper such as masterKey({ from: "BOUNDA_MASTER_KEY" })',
    );
    for (const tenantKeys of [sqlite, "./keys.db", { kind: "bounda-tenant-key-store" }, null]) {
      expect(message({ storage: sqlite, runtime: { personalData: { tenantKeys } } })).toContain(
        'runtime.personalData.tenantKeys: Expected a tenant key store such as sqlite({ path: "./keys/tenant-keys.db" }) or one from defineTenantKeyStore',
      );
    }
    for (const former of [sqlite, "./keys.db", null]) {
      expect(
        message({
          storage: sqlite,
          runtime: { personalData: { formerTenantKeys: [tenantKeys, former] } },
        }),
      ).toContain(
        'runtime.personalData.formerTenantKeys.1: Expected a tenant key store such as sqlite({ path: "./keys/tenant-keys.db" }) or one from defineTenantKeyStore',
      );
    }
    expect(
      message({ storage: sqlite, runtime: { personalData: { formerTenantKeys: tenantKeys } } }),
    ).toContain("runtime.personalData.formerTenantKeys");
    for (const former of [sqlite, "./ledger.db", { kind: "bounda-forget-ledger" }, null]) {
      expect(
        message({
          storage: sqlite,
          runtime: { personalData: { formerForgetLedgers: [forgetLedger, former] } },
        }),
      ).toContain(
        'runtime.personalData.formerForgetLedgers.1: Expected an adapter such as sqlite({ path: "./ledger/forget-ledger.db" }) or a forget ledger such as durableObjectForgetLedger({ storage })',
      );
    }
    expect(
      message({
        storage: sqlite,
        runtime: { personalData: { formerForgetLedgers: forgetLedger } },
      }),
    ).toContain("runtime.personalData.formerForgetLedgers");
    expect(
      message({
        storage: memory(),
        runtime: {
          personalData: {
            forgetLedger: { store: forgetLedger },
            formerForgetLedgers: [forgetLedger],
          },
        },
      }),
    ).toBe(
      "runtime.personalData.formerForgetLedgers[0] is the ledger in force, runtime.personalData.forgetLedger.store: name only the ledgers the entries were kept in before",
    );
    const storage = memory();
    expect(
      message({
        storage,
        runtime: { personalData: { formerForgetLedgers: [formerLedger, storage] } },
      }),
    ).toBe(
      "runtime.personalData.formerForgetLedgers[1] points at the storage's own database, where no forget ledger was ever kept: remove it",
    );
    // Another memory store, and another definition, are other stores.
    expect(() =>
      resolveConfig(
        {
          storage,
          runtime: {
            personalData: {
              forgetLedger: { store: forgetLedger },
              formerForgetLedgers: [memory(), formerLedger],
            },
          },
        },
        [gdpr],
        null,
      ),
    ).not.toThrow();
    for (const store of [sqlite, "./ledger.db", { kind: "bounda-forget-ledger" }, null]) {
      expect(
        message({ storage: sqlite, runtime: { personalData: { forgetLedger: { store } } } }),
      ).toContain(
        'runtime.personalData.forgetLedger.store: Expected an adapter such as sqlite({ path: "./ledger/forget-ledger.db" }) or a forget ledger such as durableObjectForgetLedger({ storage })',
      );
    }
    expect(
      message({ storage: sqlite, runtime: { personalData: { forgetLedger: forgetLedger } } }),
    ).toContain("runtime.personalData.forgetLedger");
    for (const [option, value] of [
      ["reconcileEvery", 0],
      ["keepFor", "0s"],
      ["timeout", 0],
    ] as const) {
      expect(
        message({
          storage: sqlite,
          runtime: { personalData: { forgetLedger: { store: forgetLedger, [option]: value } } },
        }),
      ).toContain(`runtime.personalData.forgetLedger.${option}: Expected a duration longer than 0`);
    }
    // Gone: the ledger is always strict, which a configuration that still names it is told.
    for (const strict of [true, false, "yes"]) {
      expect(
        message({
          storage: sqlite,
          runtime: { personalData: { forgetLedger: { store: forgetLedger, strict } } },
        }),
      ).toBe(
        "Invalid bounda.config.ts:\n  runtime.personalData.forgetLedger.strict: strict is gone: the forget ledger is always strict, so nothing is forgotten, restricted, redacted or disclosed that it has not taken, and the app does not start until it is reconciled; remove the option",
      );
    }
    const keeping = (forgetLedgerOptions: object) =>
      message({
        storage: sqlite,
        runtime: {
          personalData: { forgetLedger: { store: forgetLedger, ...forgetLedgerOptions } },
        },
      });
    const tooShort =
      "runtime.personalData.forgetLedger.keepFor: Expected keepFor longer than reconcileEvery, or entries go before a round reads them";
    expect(keeping({ keepFor: "5m" })).toContain(tooShort);
    expect(keeping({ reconcileEvery: "1h", keepFor: "1h" })).toContain(tooShort);
    for (const forgetLedgerOptions of [
      { reconcileEvery: "1h", keepFor: "61m" },
      { keepFor: "6m" },
    ] as const) {
      expect(
        resolveConfig(
          {
            storage: sqlite,
            runtime: {
              personalData: { forgetLedger: { store: forgetLedger, ...forgetLedgerOptions } },
            },
          },
          [gdpr],
          null,
        ).runtime.personalData.forgetLedger?.keepForMs,
      ).toBeGreaterThan(0);
    }
  });

  it("takes whether the telemetry carries error text, and no mode it does not know", () => {
    expect(
      resolveConfig(
        { storage: sqlite, runtime: { telemetry: { errorText: "include" } } },
        [gdpr],
        null,
      ).runtime.telemetry,
    ).toEqual({ errorText: "include" });
    expect(
      resolveConfig({ storage: sqlite, runtime: { telemetry: {} } }, [gdpr], null).runtime
        .telemetry,
    ).toEqual({ errorText: "omit" });
    expect(message({ storage: sqlite, runtime: { telemetry: { errorText: "all" } } })).toMatch(
      /runtime\.telemetry\.errorText/,
    );
    expect(message({ storage: sqlite, runtime: { telemetry: { text: "include" } } })).toMatch(
      /runtime\.telemetry: .*text/,
    );
  });

  it("rejects unknown keys anywhere", () => {
    expect(message({ storage: sqlite, storag: sqlite })).toMatch(/Unrecognized key/);
    expect(message({ storage: sqlite, rootDir: "src" })).toMatch(/Unrecognized key.*rootDir/);
    expect(message({ storage: sqlite, runtime: { rol: "web" } })).toMatch(/runtime: .*rol/);
    expect(
      message({
        storage: sqlite,
        runtime: { overrides: { order: { commands: { concurrencyRetries: 1 } } } },
      }),
    ).toMatch(/runtime\.overrides\.order\.commands: .*concurrencyRetries/);
    expect(
      message({ storage: sqlite, runtime: { overrides: { order: { personalData: {} } } } }),
    ).toMatch(/runtime\.overrides\.order: .*personalData/);
  });

  it("rejects out-of-range numbers and empty implementation names", () => {
    expect(message({ storage: sqlite, runtime: { policies: { maxChainDepth: 0 } } })).toContain(
      "runtime.policies.maxChainDepth",
    );
    expect(message({ storage: sqlite, ports: { order: { inventory: "" } } })).toContain(
      "ports.order.inventory",
    );
  });

  it("lists every problem in one error", () => {
    const text = message({
      storage: sqlite,
      runtime: { role: "batch", dispatcher: { batchSize: 0 } },
    });
    expect(text).toContain("runtime.role");
    expect(text).toContain("runtime.dispatcher.batchSize");
  });
});
