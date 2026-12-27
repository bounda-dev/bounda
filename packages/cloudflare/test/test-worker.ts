import { DurableObject } from "cloudflare:workers";
import { createSequentialIdGenerator, type Registry } from "@bounda-dev/core";
import { masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
import { cloudflare } from "../src/definition.ts";
import { createBoundaKeeper, createBoundaObject, createWorker } from "../src/index.ts";
import type { BoundaKeeperClass } from "../src/keeper.ts";
import { durableObjectForgetLedger, durableObjectTenantKeys } from "../src/keeper-stores.ts";
import { kvTenantKeys } from "../src/tenant-keys.ts";
import {
  categorizedRegistry,
  processRegistry,
  quietRegistry,
  regionRegistry,
  registry,
  SNAPSHOT_EVERY,
  slicedRegistry,
  twoLawsRegistry,
} from "./app.ts";
import { clock } from "./clock.ts";
import { recordingLogger } from "./logs.ts";

// Every object's keys: the master key in the Worker's `BOUNDA_MASTER_KEY`, each tenant's key in
// the `TENANT_KEYS` KV namespace, under the object's name or id.
const keys = {
  keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
  tenantKeys: kvTenantKeys({ binding: "TENANT_KEYS" }),
};

// A keeper whose alarm is armed and read as ever, but fires only when a test calls it. Its tests
// append entries already due on the wall clock, whose alarm workerd fires as soon as the event loop
// turns: it would prune them, or wake their tenant's object, beside what the test does.
const alarmHeld = (Keeper: BoundaKeeperClass): BoundaKeeperClass =>
  class extends Keeper {
    constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
      let at: number | null = null;
      Object.assign(ctx.storage, {
        setAlarm: async (time: number | Date) => {
          at = Number(time);
        },
        getAlarm: async () => at,
        deleteAlarm: async () => {
          at = null;
        },
      } satisfies Partial<DurableObjectStorage>);
      super(ctx, env);
    }
  };

// The keys of a class's objects with their forget ledger, in the Worker's memory as a test app
// keeps it, one for each class: no test restores what it would answer for.
const ledgered = () => ({ ...keys, forgetLedger: { store: memory() } });

/**
 * The object under test: the order app on the Durable Object's own SQLite.
 */
export const Store = createBoundaObject({
  registry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
  passesPerAlarm: 20,
});

/**
 * The same app with a process besides the policy.
 */
export const ProcessStore = createBoundaObject({
  registry: processRegistry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
  passesPerAlarm: 20,
});

/**
 * The same app without policies or processes.
 */
export const QuietStore = createBoundaObject({
  registry: quietRegistry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
});

/**
 * The same app without policies or processes, forgetting a person an hour after their last
 * activity.
 */
export const RetainedStore = createBoundaObject({
  registry: quietRegistry,
  config: { storage: cloudflare(), runtime: { personalData: { ...ledgered(), retention: "1h" } } },
  clock,
});

/**
 * An app with two categories of personal data, each with a retention of its own.
 */
export const CategorizedStore = createBoundaObject({
  registry: categorizedRegistry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
});

const LAWS: Readonly<Record<string, readonly ["gdpr"] | readonly ["lgpd"]>> = {
  "acme-es": ["gdpr"],
  "acme-br": ["lgpd"],
};

/**
 * An app under two laws, some of whose tenants are under one of them alone.
 */
export const LawsStore = createBoundaObject({
  registry: twoLawsRegistry,
  config: {
    storage: cloudflare(),
    runtime: {
      personalData: {
        ...ledgered(),
        // This package's types are of an app under the GDPR alone.
        laws: ({ tenant }) => LAWS[tenant] as readonly ["gdpr"] | undefined,
      },
    },
  },
  clock,
});

/**
 * The same app without policies or processes, whose tenant's key a test forgets or rotates.
 */
export const WrappedStore = createBoundaObject({
  registry: quietRegistry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
});

/**
 * The same app without policies or processes, recording every forgetting in its tenant's keeper of
 * `KEEPER` and rebuilding one event per slice, whose objects the witness tests watch.
 */
export const WitnessedStore = createBoundaObject({
  registry: quietRegistry,
  config: {
    storage: cloudflare(),
    runtime: {
      personalData: {
        ...keys,
        forgetLedger: { store: durableObjectForgetLedger({ storage: cloudflare() }) },
      },
    },
  },
  clock,
  eventsPerRebuildSlice: 1,
});

/**
 * The same app without policies and with a second read model, in small steps: one event per
 * batch, per rebuild slice and per alarm pass. Its ids are sequential and its logs are what the
 * tests read.
 */
export const SlicedStore = createBoundaObject({
  registry: slicedRegistry,
  config: {
    storage: cloudflare(),
    runtime: { dispatcher: { batchSize: 1 }, personalData: ledgered() },
  },
  clock,
  eventsPerRebuildSlice: 1,
  passesPerAlarm: 1,
  ids: createSequentialIdGenerator({ prefix: "sliced" }),
  logger: recordingLogger,
});

/**
 * The same app without policies or processes, snapshotting an order every few events, its state
 * fingerprinted as the generator would.
 */
export const SnapshotStore = createBoundaObject({
  registry: {
    ...quietRegistry,
    aggregates: {
      order: { ...quietRegistry.aggregates.order, stateFingerprint: "cost" },
    },
  },
  config: {
    storage: cloudflare(),
    runtime: {
      overrides: { order: { snapshot: { every: SNAPSHOT_EVERY } } },
      personalData: ledgered(),
    },
  },
  clock,
});

/**
 * The app without policies, with an implementation its `create` builds from the object's `env`.
 */
export const RegionStore = createBoundaObject({
  registry: regionRegistry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
});

const eu = cloudflare({ binding: "EU_STORE", jurisdiction: "eu" });
const unboundEu = cloudflare({ binding: "UNBOUND", jurisdiction: "eu" });
// The master key, declared in the EU with every other store of the EU objects.
const euKeyWrapper = masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" });

/**
 * The app without policies or processes, kept in the EU, which workerd cannot do: its own binding
 * in its `env` tells it so, and it starts without one. Its keys and ledger are in the EU keeper.
 */
export const EuStore = createBoundaObject({
  registry: quietRegistry,
  config: {
    storage: eu,
    runtime: {
      personalData: {
        keyWrapper: euKeyWrapper,
        tenantKeys: durableObjectTenantKeys({ storage: eu, binding: "EU_KEEPER" }),
        forgetLedger: { store: durableObjectForgetLedger({ storage: eu, binding: "EU_KEEPER" }) },
      },
    },
  },
  clock,
});

/**
 * The same, with no binding of its own in its `env`: nothing tells it workerd has no
 * jurisdictions, so it refuses to start outside the EU.
 */
export const UnboundEuStore = createBoundaObject({
  registry: quietRegistry,
  config: {
    storage: unboundEu,
    runtime: {
      personalData: {
        keyWrapper: euKeyWrapper,
        tenantKeys: durableObjectTenantKeys({ storage: unboundEu, binding: "EU_KEEPER" }),
      },
    },
  },
  clock,
});

const { literals: _, ...olderOrder } = quietRegistry.aggregates.order;

/**
 * The quiet app with the registry an older `bounda generate` wrote, which the object refuses to
 * start on.
 */
export const OlderStore = createBoundaObject({
  registry: { ...quietRegistry, aggregates: { order: olderOrder } } as unknown as Registry,
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  clock,
});

/**
 * The keeper of the EU objects' keys and ledgers, which starts where workerd has no jurisdictions
 * as they do.
 */
export const EuKeeper = createBoundaKeeper({ config: { storage: eu }, registry: quietRegistry });

/**
 * A keeper with no binding of the app in its `env`, which refuses every call outside the EU.
 */
export const UnboundEuKeeper = createBoundaKeeper({
  config: { storage: unboundEu },
  registry: quietRegistry,
});

/**
 * A keeper with no binding of the app in its `env` whose tenant keys are kept in the US under a
 * safeguard and whose ledger stays in the EU with the objects: it refuses each store's calls
 * outside that store's jurisdiction.
 */
export const UnboundSplitKeeper = createBoundaKeeper({
  registry: quietRegistry,
  config: {
    storage: unboundEu,
    runtime: {
      personalData: {
        tenantKeys: durableObjectTenantKeys({
          storage: unboundEu,
          binding: "UNBOUND_SPLIT_KEEPER",
          jurisdiction: "us",
          safeguard: "data-privacy-framework",
        }),
        forgetLedger: {
          store: durableObjectForgetLedger({ storage: unboundEu, binding: "UNBOUND_SPLIT_KEEPER" }),
        },
      },
    },
  },
});

/**
 * The keeper of every tenant's key and ledger kept in no jurisdiction.
 */
export const Keeper = alarmHeld(
  createBoundaKeeper({
    config: { storage: cloudflare() },
    registry: quietRegistry,
    logger: recordingLogger,
  }),
);

const kept = cloudflare({ binding: "KEPT_STORE" });

/**
 * The keeper of the keys and ledgers of `KeptStore`'s objects alone, so the Worker's schedule
 * wakes none of the tenants other tests keep.
 */
export const KeptKeeper = createBoundaKeeper({
  config: { storage: kept },
  registry: quietRegistry,
});

/**
 * The configuration of an app whose tenant keys and ledger the keeper holds.
 */
export const keptConfig = {
  storage: kept,
  runtime: {
    personalData: {
      keyWrapper: keys.keyWrapper,
      tenantKeys: durableObjectTenantKeys({ storage: kept, binding: "KEPT_KEEPER" }),
      forgetLedger: { store: durableObjectForgetLedger({ storage: kept, binding: "KEPT_KEEPER" }) },
    },
  },
};

/**
 * The app without policies or processes, its tenant's key and ledger in the keeper.
 */
export const KeptStore = createBoundaObject({ registry: quietRegistry, config: keptConfig, clock });

/**
 * The Worker of the objects whose keys the keeper holds.
 */
export const keptWorker = createWorker({ config: keptConfig, tenantOf: () => "default" });

const moved = cloudflare({ binding: "MOVED_STORE" });

/**
 * The prefix the moved app's tenants' keys are kept under now, in `TENANT_KEYS`.
 */
export const MOVED_KEYS_PREFIX = "bounda/moved-tenant-keys/";

/**
 * The prefix they were kept under before, in `TENANT_KEYS`.
 */
export const FORMER_KEYS_PREFIX = "bounda/former-tenant-keys/";

export const FormerKeeper = createBoundaKeeper({
  config: { storage: moved },
  registry: quietRegistry,
});

/**
 * An app whose tenants' keys moved to another prefix of `TENANT_KEYS`, from the one before and
 * from the keepers of `FORMER_KEEPER`.
 */
export const movedConfig = {
  storage: moved,
  runtime: {
    personalData: {
      keyWrapper: keys.keyWrapper,
      tenantKeys: kvTenantKeys({ binding: "TENANT_KEYS", prefix: MOVED_KEYS_PREFIX }),
      formerTenantKeys: [
        kvTenantKeys({ binding: "TENANT_KEYS", prefix: FORMER_KEYS_PREFIX }),
        durableObjectTenantKeys({ storage: moved, binding: "FORMER_KEEPER" }),
        // The store in force again: never a former one.
        kvTenantKeys({ binding: "TENANT_KEYS", prefix: MOVED_KEYS_PREFIX }),
      ],
      forgetLedger: { store: memory() },
    },
  },
};

export const MovedStore = createBoundaObject({
  registry: quietRegistry,
  config: movedConfig,
  clock,
});

/**
 * The Worker of the objects whose keys moved.
 */
export const movedWorker = createWorker({ config: movedConfig, tenantOf: () => "default" });

const ledgerMoved = cloudflare({ binding: "LEDGER_MOVED_STORE" });

export const FormerLedgerKeeper = alarmHeld(
  createBoundaKeeper({
    config: { storage: ledgerMoved },
    registry: quietRegistry,
  }),
);

export const LedgerKeeper = createBoundaKeeper({
  config: { storage: ledgerMoved },
  registry: quietRegistry,
});

/**
 * An app whose tenants' forget ledger entries were kept, before, in the keepers of
 * `FORMER_LEDGER_KEEPER`, and now in those of `LEDGER_KEEPER`.
 */
export const ledgerMovedConfig = {
  storage: ledgerMoved,
  runtime: {
    personalData: {
      ...keys,
      forgetLedger: {
        store: durableObjectForgetLedger({ storage: ledgerMoved, binding: "LEDGER_KEEPER" }),
      },
      formerForgetLedgers: [
        durableObjectForgetLedger({ storage: ledgerMoved, binding: "FORMER_LEDGER_KEEPER" }),
        // The ledger in force again: never a former one.
        durableObjectForgetLedger({ storage: ledgerMoved, binding: "LEDGER_KEEPER" }),
      ],
    },
  },
};

export const LedgerMovedStore = createBoundaObject({
  registry: quietRegistry,
  config: ledgerMovedConfig,
  clock,
  logger: recordingLogger,
});

/**
 * How long the keepers of `KEPT_FOR_KEEPER` keep each entry of `KeptForStore`'s ledgers.
 */
export const KEPT_FOR_MS = 30 * 24 * 60 * 60_000;

const keptFor = cloudflare({ binding: "KEPT_FOR_STORE" });

export const KeptForKeeper = alarmHeld(
  createBoundaKeeper({
    config: { storage: keptFor },
    registry: quietRegistry,
  }),
);

/**
 * An app whose tenants' ledgers the keeper keeps for `KEPT_FOR_MS`, on the wall clock, as the
 * keeper's alarm runs.
 */
export const KeptForStore = createBoundaObject({
  registry: quietRegistry,
  config: {
    storage: keptFor,
    runtime: {
      personalData: {
        ...keys,
        forgetLedger: {
          store: durableObjectForgetLedger({ storage: keptFor, binding: "KEPT_FOR_KEEPER" }),
          keepFor: "30d",
        },
      },
    },
  },
});

/**
 * A keeper whose tenants' objects refuse to start, and one whose Worker has no binding for them:
 * neither wakes a tenant's object.
 */
export const RefusedKeeper = alarmHeld(
  createBoundaKeeper({
    config: { storage: cloudflare({ binding: "OLDER_STORE" }) },
    registry: quietRegistry,
    logger: recordingLogger,
  }),
);

export const UnboundKeeper = alarmHeld(
  createBoundaKeeper({
    config: { storage: cloudflare({ binding: "NO_STORE" }) },
    registry: quietRegistry,
    logger: recordingLogger,
  }),
);

/**
 * An object with no app in it: an empty SQLite for the storage contracts.
 */
export class Bare extends DurableObject {}

export default createWorker({
  config: { storage: cloudflare(), runtime: { personalData: ledgered() } },
  tenantOf: (request) => request.headers.get("x-bounda-tenant") ?? "default",
});
