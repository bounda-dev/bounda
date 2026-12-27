import { isAdapter } from "../../adapter/adapter.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { configForTenant } from "../../config/define-config.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { ProjectConfig } from "../../config/types.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { lawsOf } from "../laws/declared.ts";
import { tenantIdOf } from "../tenant.ts";
import {
  type ForgetLedgerSource,
  type LedgerThrough,
  openForgetLedger,
  openForgetLedgerThrough,
} from "./forget-ledger.ts";
import {
  databaseRulesOf,
  type ReconciliationRules,
  reconciliationRulesOf,
  refused,
  strandedEntries,
  withTenantStorage,
} from "./ledger-prune.ts";
import { eitherReads, type ReconciledReads, reconciledReadsOf } from "./reconciled-reads.ts";
import { entryUnderCurrentNames } from "./redaction-targets.ts";
import { reachTenants, type UnreachedTenant } from "./tenant-reach.ts";

export interface ListStrandedForgetLedgerEntriesArgs {
  /**
   * What `bounda.config.ts` exports, as `loadProject` gives it in `projectConfig`.
   */
  readonly config: ProjectConfig;
  /**
   * The project's registry, as `loadProject` gives it: what decides, as the app's reconciliation
   * does, whether an entry still applies.
   */
  readonly registry: Registry;
  /**
   * The environment the forget ledgers, the key wrapper and the tenant key stores read, such as
   * `process.env`. Defaults to none.
   */
  readonly env?: AppEnv;
  /**
   * The tenant whose entries to list. Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * Tenants to reach beside those the stores list, as the `tenants` export of `bounda.config.ts`
   * names them: their configurations may name stores that hold the tenant's entries.
   */
  readonly tenants?: readonly string[];
  /**
   * Defaults to the current time.
   */
  readonly now?: Date;
}

export interface StrandedForgetLedgerEntries {
  readonly tenant: string;
  /**
   * The entries, each once: of the ledger the configuration names, then of every other store
   * reached, each in the ledger's order.
   */
  readonly entries: readonly ForgetLedgerEntry[];
  /**
   * The tenants reached whose stores could not be listed, or whose store could not be opened for
   * the tenant: a store only they name may hold entries `entries` lacks.
   */
  readonly unreached: readonly UnreachedTenant[];
}

export interface ListStrandedForgetLedgerEntriesFunction {
  (args: ListStrandedForgetLedgerEntriesArgs): Promise<StrandedForgetLedgerEntries>;
}

const NOTHING_READ: ReconciledReads = { reads: async () => false };

interface ReachedStore {
  readonly source: ForgetLedgerSource;
  readonly store: unknown;
  readonly through: string;
  // Whether the tenant's own configuration names it among `formerForgetLedgers`.
  readonly former: boolean;
}

/**
 * The entries of a tenant no app of it applies: what `bounda forget-ledger stranded` prints, for
 * `bounda forget-ledger apply` to apply again. An entry is listed when the tenant's database lacks
 * what it records, something would still apply it, as the app's reconciliation decides with the
 * registry, and no reconciliation reads it: it is in a store the configuration no longer names, as
 * one it named before its ledger moved, and the ledger it names lacks it, or holds it only from
 * before where the database's reconciliation reads; or it is in that ledger, before there; or in a
 * store it names among `formerForgetLedgers`, before where the reconciliation reads that one. A
 * forgetting for inactivity is left to the retention, which decides it again on its own. Every
 * store reached as `listForgetLedgerTenants` reaches them is read for the tenant's entries, through
 * the ledger of the tenant whose configuration opened it when that opens another store for this
 * tenant, as `ForgetLedger.forTenant` does, and the tenant's database is opened as `migrateTables`
 * opens it. Rejects with `ConfigurationError`
 * without a forget ledger, in force or former, for a storage only its host opens, and for a
 * registry the app refuses at its start.
 */
export const listStrandedForgetLedgerEntries: ListStrandedForgetLedgerEntriesFunction = async ({
  config,
  registry,
  env = {},
  tenant: asked,
  tenants = [],
  now = new Date(),
}) => {
  const tenant = tenantIdOf(asked);
  const tenantConfig = configForTenant({ config, tenant });
  const laws = lawsOf(registry.personalData);
  const resolved = resolveConfig(tenantConfig, laws, tenant);
  const ledgerConfig = resolved.runtime.personalData.forgetLedger;
  if (ledgerConfig === null && resolved.runtime.personalData.formerForgetLedgers.length === 0) {
    throw refused(
      "Listing stranded entries needs runtime.personalData.forgetLedger or formerForgetLedgers",
    );
  }
  const { storage } = resolved;
  if (!isAdapter(storage)) {
    throw refused(
      "The storage is opened only by its host, as a Durable Object's is: its app applies the forget ledger",
    );
  }
  const reached: ReachedStore[] = [];
  const { ledgers, unreached } = await reachTenants({
    config,
    laws,
    env,
    first: tenant,
    firstConfig: tenantConfig,
    tenants,
    listLedger: async (ledger, source, store, through, former) => {
      reached.push({ source, store, through, former: former && through === tenant });
      // A store that cannot list its tenants is read for this tenant's entries all the same.
      return (await ledger.tenants?.()) ?? [];
    },
  });
  const own = ledgers.get(tenant);
  const keepForMs = ledgerConfig?.keepForMs ?? undefined;
  const reconcileEveryMs = ledgerConfig?.reconcileEveryMs;
  let rules: ReconciliationRules | undefined;
  // Without a ledger in force, none whose reconciliation reads anything, as an empty one.
  const named =
    ledgerConfig === null
      ? null
      : await openForgetLedger({
          source: ledgerConfig.store,
          storage,
          env,
          tenant,
          keepForMs,
          reconcileEveryMs,
        });
  // What a store reached could not be opened for the tenant with: it may hold entries `entries`
  // lacks, as one only its tenant's ledger reaches.
  const unopened: UnreachedTenant[] = [];
  try {
    const entries = await withTenantStorage({
      config: tenantConfig,
      laws,
      env,
      tenant,
      rules: (recorded) => {
        const database = databaseRulesOf({ registry, config: resolved, recorded });
        rules = database;
        return database;
      },
      work: async (database) => {
        const reads =
          named === null
            ? NOTHING_READ
            : await reconciledReadsOf({
                ledger: named,
                checkpoints: database?.checkpointStore ?? null,
              });
        const listed = (ledger: ForgetLedger, read: ReconciledReads = reads) =>
          strandedEntries({
            storage: database,
            // Built once the database is open; one without Bounda's tables asks for none.
            rules: () => {
              rules ??= reconciliationRulesOf({ registry, config: resolved, recorded: [] });
              return rules;
            },
            now,
            ledger,
            reads: read,
            limit: Number.POSITIVE_INFINITY,
          });
        const found = named === null ? [] : [...(await listed(named))];
        const seen = new Set(found.map(({ eventId }) => eventId));
        for (const { source, store, through, former } of reached) {
          if (store === own) continue;
          let opened: LedgerThrough;
          try {
            opened = await openForgetLedgerThrough({
              source,
              storage,
              env,
              tenant,
              keepForMs,
              reconcileEveryMs,
              through,
              store,
            });
          } catch (error) {
            unopened.push({ tenant: through, error });
            continue;
          }
          try {
            // A former store the app opens for the tenant itself is read by its reconciliation.
            const read =
              former && !opened.given
                ? eitherReads(
                    reads,
                    await reconciledReadsOf({
                      ledger: opened.ledger,
                      checkpoints: database?.checkpointStore ?? null,
                    }),
                  )
                : reads;
            for (const entry of await listed(opened.ledger, read)) {
              if (seen.has(entry.eventId)) continue;
              seen.add(entry.eventId);
              found.push(entry);
            }
          } finally {
            await opened.close();
          }
        }
        return found;
      },
    });
    // A redaction's events named as they read now, as a dead letter names its event; their fields as
    // recorded, in the shape applying the entry again reads them.
    let names: Pick<ReconciliationRules, "aggregates" | "processes"> | undefined;
    const current = entries.map((entry) => {
      if (entry.redaction === undefined) return entry;
      names ??= rules ?? reconciliationRulesOf({ registry, config: resolved, recorded: [] });
      return entryUnderCurrentNames(names, entry);
    });
    return { tenant, entries: current, unreached: [...unreached, ...unopened] };
  } finally {
    await named?.close?.();
  }
};
