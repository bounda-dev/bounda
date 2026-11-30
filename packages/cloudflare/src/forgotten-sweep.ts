import { forgetLedgerClearLogOf, type Logger, type Registry } from "@bounda-dev/core";
import {
  CLEARED_PREFIX,
  CLEARED_SWEEP_FIRST_MS,
  CLEARED_SWEEP_MAX_MS,
  type ClearedSweep,
  KV_FORGET_LEDGER_ROOT,
  landedPrefixOf,
  MARKS_PREFIX,
} from "./kv-ledger-layout.ts";
import { workersLogger } from "./logger.ts";

// The operations one sweep makes at most, lists and deletes, well within the thousand one
// invocation may make beside the rest of a scheduled run.
const SWEEP_OPERATIONS = 250;
const LIST_LIMIT = 1_000;

export interface SweepForgottenKvForgetLedgerArgs {
  readonly namespace: KVNamespace;
  /**
   * The app's registry, whose `app/audit.ts` receives a record of each tenant's keys removed;
   * without it, or without `app/audit.ts`, the records go to `logger`.
   */
  readonly registry?: Registry | undefined;
  /**
   * The Worker's `env`, as `onPersonalDataAccess` receives it.
   */
  readonly env: object;
  /**
   * Where the records go without `app/audit.ts`, and a record its hook fails to take. Defaults to
   * Workers Logs.
   */
  readonly logger?: Logger;
  /**
   * Whether the tenants' configurations name the namespace among `formerForgetLedgers`, as each
   * record says.
   */
  readonly former?: boolean;
  /**
   * Defaults to now.
   */
  readonly now?: number;
}

/**
 * The keys a sweep removed of one forgotten tenant.
 */
export interface KvForgottenTenantSwept {
  readonly tenant: string;
  readonly removed: number;
}

export interface KvForgottenSweep {
  readonly swept: readonly KvForgottenTenantSwept[];
  /**
   * `false` when it stopped within what one invocation may do, the rest left to the next sweep.
   */
  readonly done: boolean;
}

export interface SweepForgottenKvForgetLedgerFunction {
  (args: SweepForgottenKvForgetLedgerArgs): Promise<KvForgottenSweep>;
}

// The tenant a ledger's prefix names, as `kvForgetLedger` writes it, or the prefix itself.
const tenantOf = (prefix: string): string => {
  if (!prefix.startsWith(KV_FORGET_LEDGER_ROOT)) return prefix;
  // A split gives one part at least.
  const encoded = prefix.slice(KV_FORGET_LEDGER_ROOT.length).split("/")[0] as string;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return prefix;
  }
};

const sweepOf = (metadata: unknown): ClearedSweep => {
  const sweptAt: unknown =
    typeof metadata === "object" && metadata !== null ? Reflect.get(metadata, "sweptAt") : null;
  const every: unknown =
    typeof metadata === "object" && metadata !== null ? Reflect.get(metadata, "every") : null;
  return typeof sweptAt === "number" && typeof every === "number"
    ? { sweptAt, every }
    : { sweptAt: 0, every: 0 };
};

/**
 * Removes from a namespace a forgotten tenant's forget ledger keys that landed after its object
 * cleared the ledger, as a put still under way when the object was reset may: `createWorker`'s
 * `scheduled` runs it on every KV forget ledger its configuration names; a Worker of your own runs
 * it from its cron trigger. Each ledger is looked at again a while after its clear, less often each
 * time nothing landed, and at the next sweep after one where something did. A tenant whose keys it
 * removed is recorded in the access log as `clearForgetLedger` once its ledger holds nothing again,
 * `failed` for one it could not sweep. Resolves to what it removed, within what one invocation may do;
 * rejects with the first failure once every tenant due was tried, and throws `ConfigurationError`
 * when the registry's `app/audit.ts` does not export `onPersonalDataAccess`.
 */
export const sweepForgottenKvForgetLedger: SweepForgottenKvForgetLedgerFunction = async ({
  namespace,
  registry,
  env,
  logger = workersLogger,
  former = false,
  now = Date.now(),
}) => {
  const record = forgetLedgerClearLogOf({ registry, logger });
  let operations = 0;
  const listed = async (prefix: string): Promise<KVNamespaceListKey<unknown>[]> => {
    const keys: KVNamespaceListKey<unknown>[] = [];
    for (let cursor: string | undefined; ; ) {
      operations += 1;
      const page = await namespace.list({
        prefix,
        limit: LIST_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      keys.push(...page.keys);
      if (page.list_complete) return keys;
      cursor = page.cursor;
    }
  };
  const swept: KvForgottenTenantSwept[] = [];
  const failures: unknown[] = [];
  let done = true;
  for (const { name, metadata } of await listed(CLEARED_PREFIX)) {
    const { sweptAt, every } = sweepOf(metadata);
    if (now < sweptAt + every) continue;
    // A ledger's three lists and its key written again, before any delete.
    if (operations + 4 > SWEEP_OPERATIONS) {
      done = false;
      break;
    }
    const prefix = name.slice(CLEARED_PREFIX.length);
    const tenant = tenantOf(prefix);
    try {
      const keys = [
        ...(await listed(prefix)),
        ...(await listed(landedPrefixOf(prefix))),
        ...(await listed(`${MARKS_PREFIX}${prefix}`)),
      ].map((key) => key.name);
      const removed = keys.slice(0, Math.max(0, SWEEP_OPERATIONS - operations - 1));
      await Promise.all(removed.map((key) => namespace.delete(key)));
      operations += removed.length + 1;
      const whole = removed.length === keys.length;
      if (!whole) done = false;
      // Looked at again at the next sweep after something landed, else later each time.
      const next: ClearedSweep = {
        sweptAt: now,
        every:
          keys.length > 0
            ? 0
            : Math.min(CLEARED_SWEEP_MAX_MS, Math.max(CLEARED_SWEEP_FIRST_MS, every * 2)),
      };
      await namespace.put(name, "", { metadata: next });
      if (removed.length > 0) swept.push({ tenant, removed: removed.length });
      // Recorded once the ledger holds nothing of the tenant again, as its own clear is.
      if (removed.length > 0 && whole) await record({ env, tenant, outcome: "ok", former });
    } catch (error) {
      failures.push(error);
      await record({ env, tenant, outcome: "failed", error, former });
    }
  }
  if (failures.length > 0) throw failures[0];
  return { swept, done };
};
