import { type Adapter, isAdapter, type Storage } from "../../adapter/adapter.ts";
import type {
  LineageName,
  StoredEventType,
  StoredEventTypeMarks,
} from "../../adapter/storage/event-store.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerPosition,
} from "../../adapter/storage/forget-ledger.ts";
import { ledgerEntryAheadOf } from "../../adapter/storage/forget-ledger-fields.ts";
import type { TenantKeyRecord } from "../../adapter/storage/tenant-key-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerEntryAheadError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type { ForgetLedgerPruneAccess } from "../../modules/audit.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type { Registry } from "../../modules/registry.ts";
import { validateRegistry } from "../../modules/validate.ts";
import type { AppEnv } from "../../register/index.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { checkNullReads } from "../aggregate/null-reads.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { storedLineageOf } from "../aggregate/stored-lineage.ts";
import { checkRetiredMarks, checkStoredTypes } from "../aggregate/stored-types.ts";
import { withEventGuard } from "../events/guarded-storage.ts";
import {
  type StreamNames,
  streamNamesOf,
  withLineage,
  withStreamNames,
} from "../events/stream-lineage.ts";
import { lawsOf } from "../laws/declared.ts";
import type { Law } from "../laws/law.ts";
import {
  buildProcesses,
  type ProcessesRuntime,
  processLineagesOf,
  resolvedProcessLineages,
} from "../process/build-processes.ts";
import { disclosureHeld, forgottenSince } from "../recipients/again.ts";
import {
  buildRecipients,
  type CurrentAddressFunction,
  currentAddress,
} from "../recipients/build.ts";
import { pendingCategories } from "../recipients/pending.ts";
import { guardedLogger } from "../shared/guarded-logger.ts";
import { RESTORE_COVERED } from "../shared/restores.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { tenantIdOf } from "../tenant.ts";
import { accessLogOf, ledgerPruneRecorder, recordedChange } from "./access.ts";
import { appliedEntryOf } from "./applied-record.ts";
import {
  buildPersonalCategories,
  checkRecordedCategories,
  type PersonalCategories,
} from "./categories.ts";
import { withEncryptedFilesUnder } from "./encrypted-files.ts";
import {
  type ForgetLedgerSource,
  openForgetLedger,
  openForgetLedgerThrough,
  physicalStoreOf,
  storeOf,
} from "./forget-ledger.ts";
import { askedIn, type ChangeBeforeLift } from "./intention.ts";
import { keySourcesOf } from "./key-hierarchy.ts";
import { landedCursorOf } from "./landing.ts";
import { createReaches } from "./placing.ts";
import {
  eitherReads,
  landedSince,
  type ReadLedger,
  type ReconciledReads,
  reconciledReadsOf,
} from "./reconciled-reads.ts";
import {
  type DatabaseStand,
  type DueKeysOfArgs,
  dueKeysOf,
  FORGET_LEDGER_PAGE,
  heldSince,
  landedReadFrom,
  restrictedSince,
  standOf,
  standsShortOf,
} from "./reconciliation.ts";
import { redactionSeals } from "./redaction.ts";
import { blockedRowOf } from "./redaction-parts.ts";
import { isWithdrawal, refusalRowOf, withdrawn } from "./redaction-withdrawal.ts";
import { createRenamedOrigins, type RenamedOriginsFunction } from "./renamed-origins.ts";
import { walkFingerprint } from "./resealing.ts";
import { restrictionDue } from "./restriction.ts";
import { retentionDueOf } from "./retention.ts";
import { withStoredMarks } from "./stored-marks.ts";
import { openTenantKeyStore } from "./tenant-key-source.ts";
import { createYetNamed } from "./yet-named.ts";

export type AppliedStorage = Pick<
  Storage,
  | "checkpointStore"
  | "eventStore"
  | "recipients"
  | "fence"
  | "personalKeys"
  | "persons"
  | "acceptedDeclaration"
  | "scheduler"
  | "deadLetterStore"
>;

// What the app decides an entry with, as its reconciliation does: its categories, what its
// aggregates' and processes' events mark personal, and its retention.
export interface ReconciliationRules {
  readonly categories: PersonalCategories;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  // The fingerprint of what the walk of this code goes through, `null` where it marks nothing.
  readonly fingerprint?: ((aggregates: AggregatesRuntime) => string | null) | undefined;
  readonly batchSize: number;
  // The key a disclosure's port goes by now, across the renames the code declares.
  readonly addressOf: CurrentAddressFunction;
}

// The rules of one database, with the names of its streams and what of their lineages refuses the
// code.
export interface DatabaseRules extends ReconciliationRules {
  readonly streams: { readonly names: StreamNames; readonly problems: readonly string[] };
}

export interface ReconciliationRulesOfArgs {
  readonly registry: Registry;
  readonly config: ResolvedConfig;
  /**
   * The categories the database recorded, as `buildPersonalCategories` takes them.
   */
  readonly recorded: readonly string[];
}

export interface ReconciliationRulesOfFunction {
  (args: ReconciliationRulesOfArgs): ReconciliationRules;
}

// Built from the registry and the configuration as an app builds them at its start, refused as it
// refuses them; no port is needed, since what an event marks is all a redaction reads of its
// aggregate.
export const reconciliationRulesOf: ReconciliationRulesOfFunction = ({
  registry: given,
  config,
  recorded,
}) => {
  const registry = validateRegistry(given);
  const aggregates = buildAggregates({ registry, ports: {} });
  const categories = buildPersonalCategories({
    module: registry.personalData,
    retention: config.runtime.personalData.retention,
    laws: config.runtime.personalData.laws,
    recorded,
  });
  const processes = buildProcesses({ registry, aggregates, config });
  return {
    categories,
    aggregates,
    processes,
    fingerprint: (marked) => walkFingerprint({ aggregates: marked, processes }),
    batchSize: config.runtime.dispatcher.batchSize,
    // No implementation is built: where a disclosure is held is all a prune reads of them.
    addressOf: currentAddress(
      buildRecipients({
        registry,
        categories,
        ports: { chosen: {}, implementation: async () => undefined },
      }),
    ),
  };
};

export interface WithRecordedMarksFunction {
  (rules: ReconciliationRules, marks: readonly StoredEventTypeMarks[]): ReconciliationRules;
}

export interface DatabaseRulesOfArgs extends Omit<ReconciliationRulesOfArgs, "recorded"> {
  readonly recorded: RecordedByDatabase;
}

export interface DatabaseRulesOfFunction {
  (args: DatabaseRulesOfArgs): DatabaseRules;
}

// The rules of one database, built from what it recorded: the categories it holds keys in, of which
// a category recorded since is one only newer code declares, and the marks a redaction of a
// retired type reads, by the identity it recorded for each event's lineage.
export const databaseRulesOf: DatabaseRulesOfFunction = ({ registry, config, recorded }) => {
  const rules = reconciliationRulesOf({ registry, config, recorded: recorded.categories });
  const lineage = storedLineageOf({
    aggregates: rules.aggregates,
    processes: processLineagesOf({ registry, aggregates: rules.aggregates }),
    names: recorded.lineage,
    types: recorded.types,
  });
  const processes = resolvedProcessLineages(
    processLineagesOf({ registry, aggregates: lineage.aggregates }),
    lineage.processes,
  );
  const names = streamNamesOf({ aggregates: lineage.aggregates, processes });
  return {
    ...withRecordedMarks(
      { ...rules, aggregates: withStreamNames(lineage.aggregates, names) },
      recorded.marks,
    ),
    streams: { names, problems: lineage.problems },
  };
};

// The rules with the marks the database recorded, which a redaction of a retired type reads.
export const withRecordedMarks: WithRecordedMarksFunction = (rules, marks) => ({
  ...rules,
  aggregates: withStoredMarks(rules.aggregates, marks),
});

export interface PruneAsAppliedArgs {
  readonly ledger: Pick<ForgetLedger, "read" | "fence" | "readLanded" | "readMark"> &
    Required<Pick<ForgetLedger, "prune">>;
  // Whether the tenant is known forgotten outside the ledger, as its tenant key store knows it.
  readonly forgotten: () => Promise<boolean>;
  // `null` for a database that holds no table yet.
  readonly withStorage: <T>(work: (storage: AppliedStorage | null) => Promise<T>) => Promise<T>;
  // Asked once a database is open.
  readonly rules: () => ReconciliationRules;
  readonly keepForMs: number;
  readonly now: Date;
  // Whether the database's reconciliation reads this ledger, as it reads the one its configuration
  // names: its cursor then says what it will not read again. Another goes an entry only once the
  // database holds what it records or nothing can apply it.
  readonly followed: boolean;
  // With `named`, whether the configuration names it among `formerForgetLedgers`, opened for the
  // tenant itself: what its reconciliation reads there is not stranded. Asked only to tell that.
  readonly former?: () => Promise<boolean>;
  // Not followed, the ledger the configuration names, opened only to tell whether an entry kept
  // is stranded.
  readonly named?: <T>(work: (ledger: ReadLedger) => Promise<T>) => Promise<T>;
  readonly pageSize?: number;
}

export interface PrunedAsApplied {
  readonly before: string;
  readonly entries: number;
  // `before` stopped short of `keepFor`, at the oldest entry the database has yet to apply.
  readonly unapplied: boolean;
}

export interface PruneAsAppliedFunction {
  (args: PruneAsAppliedArgs): Promise<PrunedAsApplied>;
}

export interface HeldEntryFunction {
  (
    storage: Pick<AppliedStorage, "eventStore" | "recipients" | "checkpointStore">,
    entry: ForgetLedgerEntry,
    // The key a disclosure's port goes by now.
    addressOf: CurrentAddressFunction,
  ): Promise<boolean>;
}

// Whether the database holds what the entry records: its event, or, for a disclosure, which has
// none, the disclosure. Not a redaction applied in part, whose blocked row stays while a target it
// left holds anything.
export const heldEntry: HeldEntryFunction = async (storage, entry, addressOf) => {
  const { personId, disclosure } = entry;
  if (disclosure !== undefined) {
    return disclosureHeld(await storage.recipients.disclosures(personId), disclosure, addressOf);
  }
  const held = await storage.eventStore.readOne({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    eventId: entry.eventId,
  });
  if (held === null) return false;
  return (
    entry.redaction === undefined ||
    (await storage.checkpointStore.get(blockedRowOf(entry.eventId))) === 0
  );
};

export interface AppliesNowFunction {
  (
    storage: AppliedStorage,
    entry: ForgetLedgerEntry,
    rules: ReconciliationRules,
    now: Date,
    // Where the entry was read.
    ledger: Pick<ForgetLedger, "read">,
  ): Promise<boolean>;
}

// The changes of the person's restrictions the ledger holds, read only for an entry one of them
// may hold; `null` when the person has an entry only newer code knows.
const askedOnce = async (
  ledger: Pick<ForgetLedger, "read">,
  entry: ForgetLedgerEntry,
): Promise<readonly ChangeBeforeLift[] | null> => {
  if (!heldSince(entry)) return [];
  const asked = await askedIn(ledger, entry.personId);
  return asked instanceof ForgetLedgerEntryAheadError ? null : asked;
};

// One for the rules of a database, which reads its events once for every entry.
const renamedOrigins = new WeakMap<ReconciliationRules, RenamedOriginsFunction>();

const renamedBy = (rules: ReconciliationRules): RenamedOriginsFunction => {
  const renamed = renamedOrigins.get(rules) ?? createRenamedOrigins(rules);
  renamedOrigins.set(rules, renamed);
  return renamed;
};

const walks = new WeakMap<ReconciliationRules, Pick<DueKeysOfArgs, "marks" | "yetNamed">>();

// What tells how far the walk of these rules went, and whose may be what it has yet to name.
const walkOf = (rules: ReconciliationRules): Pick<DueKeysOfArgs, "marks" | "yetNamed"> => {
  const walk = walks.get(rules) ?? {
    marks: rules.fingerprint?.(rules.aggregates) ?? undefined,
    yetNamed: createYetNamed(rules),
  };
  walks.set(rules, walk);
  return walk;
};

// Whether a reconciliation reading the entry now would apply anything of it, decided by the checks
// each kind's is applied again with, whether or not the database holds it.
export const appliesNow: AppliesNowFunction = async (storage, entry, rules, now, ledger) => {
  // Only the newer code that knows what it records can tell: read as a forgetting, it would not be.
  if (ledgerEntryAheadOf(entry) !== null) return true;
  const { personId, disclosure, redaction, restriction } = entry;
  if (disclosure !== undefined) {
    const { events } = await storage.eventStore.load({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
    });
    return !forgottenSince(events, { forgottenAt: entry.forgottenAt, disclosure });
  }
  if (redaction !== undefined) {
    if (isWithdrawal(entry) || (await withdrawn(ledger, entry))) return false;
    if ((await storage.checkpointStore.get(refusalRowOf(entry.eventId))) > 0) return false;
    return redactionSeals({
      eventStore: storage.eventStore,
      keys: storage.personalKeys,
      aggregates: rules.aggregates,
      processes: rules.processes,
      personId,
      targets: redaction.events,
      redaction: entry.eventId,
    });
  }
  if (restriction !== undefined) return restrictionDue(storage, { ...entry, restriction });
  // Only the newer code that declares the category can tell whether it holds the forgetting.
  if (entry.categories?.some((category) => rules.categories.ahead(category))) return true;
  const retentionDue = retentionDueOf({
    categories: rules.categories,
    batchSize: rules.batchSize,
  });
  const due = dueKeysOf({
    entry,
    categories: rules.categories,
    retentionDue,
    clock: { now: () => now },
    batchSize: rules.batchSize,
    reaches: createReaches({ ...rules, retentionDue }),
    renamed: renamedBy(rules),
    ...walkOf(rules),
  });
  const keys = await due(storage);
  if (keys === null) return false;
  const asked = await askedOnce(ledger, entry);
  // Only newer code can tell what an entry of the person it wrote keeps restricted.
  return asked === null || !(await restrictedSince(entry, keys, async () => asked));
};

// Whether the next reconciliation of the database leaves the entry as it is, as `appliedEntryOf`
// gives it, and no restore count reads it: the database holds what it records, or, for a
// disclosure, the forgetting since that removed it. An intention whose commit the database lacks
// may never have happened: it is left as is when the reconciliation would apply nothing of it,
// and the database stands where it was written or further. A commit it lacks tells a restore,
// unless written by the time the latest restore was counted: it is left as is too when the
// reconciliation would apply nothing of it.
const leftAsIs = async (
  storage: AppliedStorage,
  listed: ForgetLedgerEntry,
  stand: () => Promise<DatabaseStand>,
  covered: () => Promise<number>,
  rules: ReconciliationRules,
  now: Date,
  ledger: Pick<ForgetLedger, "read">,
): Promise<boolean> => {
  const entry = appliedEntryOf(listed);
  if (await heldEntry(storage, entry, rules.addressOf)) return true;
  if (entry.disclosure === undefined) {
    // A record of a hand application tells a restore by its own commit and when it was made, as
    // the reconciliation reads it, not by those of the entry it applied.
    if (listed.committed !== false) {
      if (Date.parse(listed.forgottenAt) > (await covered())) return false;
    } else if (entry.reached !== undefined && standsShortOf(await stand(), entry.reached)) {
      return false;
    }
  }
  return !(await appliesNow(storage, entry, rules, now, ledger));
};

export interface StrandedEntriesArgs {
  // `null` for a database without Bounda's tables, which has applied none.
  readonly storage: AppliedStorage | null;
  // Asked once a database holds Bounda's tables.
  readonly rules: () => ReconciliationRules;
  readonly now: Date;
  // The ledger walked, past `after` and before `until`.
  readonly ledger: Pick<ForgetLedger, "read">;
  readonly reads: ReconciledReads;
  readonly after?: ForgetLedgerPosition | undefined;
  readonly until?: string | undefined;
  readonly limit: number;
  readonly pageSize?: number;
}

export interface StrandedEntriesFunction {
  (args: StrandedEntriesArgs): Promise<readonly ForgetLedgerEntry[]>;
}

// The entries, up to `limit`, that the database lacks, that something would still apply, and that
// no app of the tenant reads: in the ledger the configuration names, those before where its
// reconciliation reads; in another, those it lacks or holds only before there. A forgetting for
// inactivity is the retention's, which decides it again on its own. A database without Bounda's
// tables lacks every one, and an app applies there what it applies once it creates them.
export const strandedEntries: StrandedEntriesFunction = async ({
  storage,
  rules,
  now,
  ledger,
  reads,
  after: from,
  until,
  limit,
  pageSize = FORGET_LEDGER_PAGE,
}) => {
  const found: ForgetLedgerEntry[] = [];
  let after = from;
  for (;;) {
    const page = await ledger.read({ ...(after === undefined ? {} : { after }), limit: pageSize });
    for (const entry of page) {
      if (until !== undefined && entry.forgottenAt >= until) return found;
      // Only a forgetting is for inactivity.
      if (entry.reason === "retention") continue;
      // Refused when it was asked, in a database without Bounda's tables too: nothing applies it.
      const asked = appliedEntryOf(entry);
      if (isWithdrawal(asked) || (await withdrawn(ledger, asked))) continue;
      if (storage !== null) {
        const applied = appliedEntryOf(entry);
        if (await heldEntry(storage, applied, rules().addressOf)) continue;
        if (!(await appliesNow(storage, applied, rules(), now, ledger))) continue;
      }
      if (await reads.reads(appliedEntryOf(entry))) continue;
      found.push(entry);
      if (found.length >= limit) return found;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < pageSize) return found;
    after = last;
  }
};

// Where a prune stops short of `keepFor`: at the oldest entry the database has yet to apply.
interface Unapplied {
  readonly before: string;
}

interface AppliedBefore {
  // The oldest entry's time, `null` when none is older than `keepFor`.
  readonly oldest: string | null;
  readonly cutoff: string;
  readonly unapplied: Unapplied | null;
  readonly stranded: boolean;
}

// How far the ledger can be pruned: the entries older than `keepFor` the database can no longer
// need, those its reconciliation will not read again and those it applied. A copy restored brought
// its own cursor back, so what it lacks stays until a start applies it. In a ledger the database
// does not follow, whether an entry kept is stranded is told in the same look, before anything goes.
const appliedBefore = async ({
  ledger,
  forgotten,
  withStorage,
  rules,
  keepForMs,
  now,
  followed,
  named,
  former,
  pageSize = FORGET_LEDGER_PAGE,
}: PruneAsAppliedArgs): Promise<AppliedBefore> => {
  const cutoff = new Date(now.getTime() - keepForMs).toISOString();
  const [oldest] = await ledger.read({ limit: 1 });
  if (oldest === undefined || oldest.forgottenAt >= cutoff) {
    return { oldest: null, cutoff, unapplied: null, stranded: false };
  }
  const nothing = { unapplied: null, stranded: false };
  // A forgotten tenant's database may be gone already, or open under keys destroyed with it.
  const found =
    (await ledger.fence.read()).state === "forgotten" || (await forgotten())
      ? nothing
      : await withStorage(async (storage) => {
          if (storage !== null && (await storage.fence.read()).state === "forgotten") {
            return nothing;
          }
          const unapplied =
            storage === null
              ? { before: oldest.forgottenAt }
              : await oldestUnapplied(storage, { ledger, rules, now, followed, cutoff, pageSize });
          if (unapplied === null || followed || named === undefined) {
            return { unapplied, stranded: false };
          }
          const checkpoints = storage?.checkpointStore ?? null;
          const stranded = await named(async (own) => {
            const reads = await reconciledReadsOf({ ledger: own, checkpoints, pageSize });
            return (
              (
                await strandedEntries({
                  storage,
                  rules,
                  now,
                  ledger,
                  reads:
                    former !== undefined && (await former())
                      ? eitherReads(
                          reads,
                          await reconciledReadsOf({ ledger, checkpoints, pageSize }),
                        )
                      : reads,
                  after: { forgottenAt: unapplied.before, eventId: "" },
                  until: cutoff,
                  limit: 1,
                  pageSize,
                })
              ).length > 0
            );
          });
          return { unapplied, stranded };
        });
  return { oldest: oldest.forgottenAt, cutoff, ...found };
};

interface OldestUnappliedArgs {
  readonly ledger: ReadLedger & Pick<ForgetLedger, "read">;
  readonly rules: () => ReconciliationRules;
  readonly now: Date;
  readonly followed: boolean;
  readonly cutoff: string;
  readonly pageSize: number;
}

// The oldest entry before `cutoff` the database has yet to apply: of those its reconciliation
// reads, when it follows the ledger, those landed since it last read, whatever their time; else
// from the oldest.
const oldestUnapplied = async (
  storage: AppliedStorage,
  { ledger, rules, now, followed, cutoff, pageSize }: OldestUnappliedArgs,
): Promise<Unapplied | null> => {
  const applied = rules();
  // Read after the page, as the reconciliation reads it.
  const standAfter = () => {
    let read: Promise<DatabaseStand> | undefined;
    return () => {
      read ??= standOf(storage);
      return read;
    };
  };
  // Read once: a restore counted beside the prune moves it later, which would only let more go.
  let coveredRead: Promise<number> | undefined;
  const covered = (): Promise<number> => {
    coveredRead ??= storage.checkpointStore.get(RESTORE_COVERED);
    return coveredRead;
  };
  if (followed) {
    const from = landedReadFrom(await landedCursorOf(ledger, storage.checkpointStore));
    let before: string | null = null;
    const landed = { readLanded: ledger.readLanded.bind(ledger) };
    for await (const page of landedSince(landed, from, pageSize)) {
      const stand = standAfter();
      for (const entry of page) {
        if (entry.forgottenAt >= cutoff || (before !== null && entry.forgottenAt >= before)) {
          continue;
        }
        if (!(await leftAsIs(storage, entry, stand, covered, applied, now, ledger)))
          before = entry.forgottenAt;
      }
    }
    return before === null ? null : { before };
  }
  let after: ForgetLedgerPosition | undefined;
  for (;;) {
    const page = await ledger.read({ ...(after === undefined ? {} : { after }), limit: pageSize });
    const stand = standAfter();
    for (const entry of page) {
      if (entry.forgottenAt >= cutoff) return null;
      if (!(await leftAsIs(storage, entry, stand, covered, applied, now, ledger))) {
        return { before: entry.forgottenAt };
      }
    }
    const last = page.at(-1);
    if (last === undefined || page.length < pageSize) return null;
    after = last;
  }
};

const removeApplied = async (
  ledger: Required<Pick<ForgetLedger, "prune">>,
  { oldest, cutoff, unapplied }: AppliedBefore,
  changing: () => void = () => undefined,
): Promise<PrunedAsApplied> => {
  const before = unapplied?.before ?? cutoff;
  let entries = 0;
  if (oldest !== null && before > oldest) {
    changing();
    entries = await ledger.prune({ before });
  }
  return { before, entries, unapplied: unapplied !== null };
};

// Removes the entries older than `keepFor` the database can no longer need.
export const pruneAsApplied: PruneAsAppliedFunction = async (args) =>
  removeApplied(args.ledger, await appliedBefore(args));

export interface PruneTenantForgetLedgerArgs {
  /**
   * The project's configuration for the tenant, as `loadProject` resolves it.
   */
  readonly config: Config;
  /**
   * The project's registry, as `loadProject` gives it: what decides, as the app's reconciliation
   * does, whether an intention whose commit never happened still applies.
   */
  readonly registry: Registry;
  /**
   * The environment the forget ledger, the key wrapper and the tenant key store read, such as
   * `process.env`. Defaults to none.
   */
  readonly env?: AppEnv;
  /**
   * The tenant whose entries to prune. Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * The forget ledger's store to prune the tenant's entries in, as `listForgetLedgerTenants`
   * gives it in `stores`: one the configuration no longer names as its ledger.
   * Defaults to the one the configuration names; a store given is that one only as `stores` tells
   * it, an adapter of the same kind with the same options or the same definition.
   */
  readonly store?: ForgetLedgerSource;
  /**
   * The tenant whose configuration opened `store`, as `listForgetLedgerTenants` gives it in
   * `stores`: the tenant's entries are pruned in the store `store` opens for it, reached through
   * that tenant's ledger's `forTenant` when `store` opens another for the tenant. Defaults to the
   * tenant.
   */
  readonly through?: string;
  /**
   * Defaults to the current time.
   */
  readonly now?: Date;
  /**
   * Where the access log's record of the prune goes when the registry has no `bounda.audit.ts`, at
   * `info`, and where a record its hook fails to take goes, at `error`.
   */
  readonly logger: Logger;
  /**
   * Whether a log line quotes the error it names, as `runtime.telemetry.errorText` says for an app:
   * what the host resolves, such as `BOUNDA_ERROR_TEXT`. Defaults to `"omit"`.
   */
  readonly errorText?: ErrorText | undefined;
  /**
   * Who prunes, named in the record, as `as` names who acts.
   */
  readonly actor?: string | undefined;
}

export interface PrunedTenantForgetLedger {
  readonly tenant: string;
  /**
   * How many entries it removed.
   */
  readonly entries: number;
  /**
   * The store holds no entry of the tenant older than this any more: `keepFor` before `now`, or,
   * when `unapplied`, the time of the oldest entry the tenant's database has yet to apply.
   */
  readonly before: string;
  /**
   * Whether entries older than `keepFor` are kept because the tenant's database has not applied
   * them, as a copy restored while the app was stopped has not: an app of the tenant applies them
   * at its start, after which they go, unless `stranded`.
   */
  readonly unapplied: boolean;
  /**
   * Whether the store pruned is the one the configuration names. In another, which no app of the
   * tenant reads, an entry goes only once the database holds what it records or nothing can apply
   * it, whatever the database has read of its own ledger.
   */
  readonly named: boolean;
  /**
   * Whether the store pruned is one the configuration names among `formerForgetLedgers`, opened for
   * the tenant itself, whose app reads it and prunes it past `keepFor` on its own.
   */
  readonly former: boolean;
  /**
   * Whether, in a store the configuration does not name, `unapplied` kept an entry something
   * would still apply that no app of the tenant reads: the ledger the configuration names lacks
   * it, or holds it from before what the database's reconciliation reads again. It stays unapplied
   * until applied again by hand, as `listStrandedForgetLedgerEntries` lists it and `applyAgain`
   * applies it.
   */
  readonly stranded: boolean;
}

export interface PruneTenantForgetLedgerFunction {
  (args: PruneTenantForgetLedgerArgs): Promise<PrunedTenantForgetLedger>;
}

export interface RefusedFunction {
  (message: string): ConfigurationError;
}

export const refused: RefusedFunction = (message) => runtimeText(new ConfigurationError(message));

export interface PrunableArgs {
  readonly config: Config;
  // Those the caller's app is under.
  readonly laws: readonly Law[];
  readonly env: AppEnv;
  readonly tenant: string;
  // Opened in place of the store the configuration names, as it opens for `through`.
  readonly store?: ForgetLedgerSource | undefined;
  readonly through?: string | undefined;
}

export interface Prunable {
  readonly ledger: ForgetLedger;
  readonly close: () => Promise<void>;
  // Whether another tenant's ledger gave it by `forTenant`.
  readonly given: boolean;
  readonly prune: NonNullable<ForgetLedger["prune"]>;
  readonly keepForMs: number;
  readonly reconcileEveryMs: number;
  readonly resolved: ResolvedConfig;
  readonly source: ForgetLedgerSource;
  // The store the configuration names.
  readonly named: ForgetLedgerSource;
}

export interface PrunableFunction {
  (args: PrunableArgs): Promise<Prunable>;
}

// The ledger the configuration names for the tenant, or the store given, with its `keepFor`,
// refused when there is nothing for an operator to prune.
export const prunable: PrunableFunction = async ({ config, laws, env, tenant, store, through }) => {
  const resolved = resolveConfig(config, laws, tenant);
  const ledgerConfig = resolved.runtime.personalData.forgetLedger;
  if (ledgerConfig === null) {
    throw refused("Pruning the forget ledger needs runtime.personalData.forgetLedger");
  }
  const { keepForMs, reconcileEveryMs } = ledgerConfig;
  if (keepForMs === null) {
    throw refused(
      "Pruning the forget ledger needs runtime.personalData.forgetLedger.keepFor: without it, entries are kept until their tenant is forgotten",
    );
  }
  const source = store ?? ledgerConfig.store;
  const { ledger, close, given } = await openForgetLedgerThrough({
    source,
    storage: resolved.storage,
    env,
    tenant,
    keepForMs,
    reconcileEveryMs,
    through: (store === undefined ? undefined : through) ?? tenant,
  });
  const { prune } = ledger;
  if (prune === undefined) {
    await close();
    throw refused("The forget ledger expires its entries on its own: there is nothing to prune");
  }
  return {
    ledger,
    close,
    given,
    prune,
    keepForMs,
    reconcileEveryMs,
    resolved,
    source,
    named: ledgerConfig.store,
  };
};

/**
 * Prunes a tenant's forget ledger past `keepFor` with no app of the tenant running: what
 * `bounda forget-ledger prune` runs, for a tenant whose app does not run to prune it in its
 * periodic reconciliation. It removes only what the tenant's database no longer needs: an entry
 * older than `keepFor` stays until the database has applied it, or, for an intention whose commit
 * never happened, until nothing can apply it, as the app's reconciliation decides with the
 * registry, so a copy restored while the app was stopped is forgotten again at the next start.
 * Given a `store` the configuration no longer names, it prunes the tenant's entries there, keeping
 * each one the database does not hold that something could still apply, and tells in `stranded`
 * whether one it keeps is read by no app: an app reads a store its configuration names among
 * `formerForgetLedgers` from where its reconciliation last read that store. Safe beside running instances of the tenant.
 * It opens the tenant's database as `migrateTables` does, through the tenant's keys, only when an
 * entry older than `keepFor` is there; a tenant its ledger or its tenant key store knows forgotten
 * it prunes past `keepFor` alone, without opening its database. Rejects with `ConfigurationError`
 * without a forget ledger or `keepFor`, for a store that expires its entries on its own, for a
 * storage only its host opens, and for a registry the app refuses at its start, once it opens the
 * database. Given another `store` than the one the configuration names, as their ledgers'
 * `storeId` tells them apart, it rejects, pruning nothing, when the ledger the configuration names
 * cannot be opened, or read once it keeps an entry.
 */
export const pruneTenantForgetLedger: PruneTenantForgetLedgerFunction = async ({
  config,
  registry,
  env = {},
  tenant: asked,
  store,
  through,
  now = new Date(),
  logger,
  errorText = "omit",
  actor,
}) => {
  const tenant = tenantIdOf(asked);
  const recordAccess = accessLogOf({ registry, logger: guardedLogger(logger, errorText) })(
    env,
    tenant,
  );
  // An actor `as` would refuse is named nowhere, as what it refuses may be an email.
  let by: string | undefined;
  return recordedChange(
    (outcome, error, detail: ForgetLedgerPruneAccess["detail"]) =>
      recordAccess({
        operation: "pruneForgetLedger",
        detail,
        actor: by,
        persons: [],
        personCount: 0,
        outcome,
        error,
      }),
    async (report) => {
      if (actor !== undefined) checkActor(actor);
      by = actor;
      const pruned = await pruneOpened({
        config,
        registry,
        env,
        tenant,
        store,
        through,
        now,
        changing: report.changing,
      });
      report.changed({
        before: pruned.before,
        entries: pruned.entries,
        named: pruned.named,
        former: pruned.former,
      });
      return pruned;
    },
  );
};

export interface NamesFormerArgs {
  readonly sources: readonly ForgetLedgerSource[];
  // The store pruned, and the ledger opened from it.
  readonly source: ForgetLedgerSource;
  readonly ledger: Pick<ForgetLedger, "storeId">;
  readonly open: (source: ForgetLedgerSource) => Promise<ForgetLedger>;
}

export interface NamesFormerFunction {
  (args: NamesFormerArgs): Promise<boolean>;
}

// Whether `sources` name the store, as the walks tell stores apart: by kind and options or
// definition, else by the `storeId` each opens, which a configuration resolved anew for a tenant
// gives though its definitions are other objects. One that cannot be opened names nothing.
export const namesFormer: NamesFormerFunction = async ({ sources, source, ledger, open }) => {
  if (sources.some((each) => storeOf(each) === storeOf(source))) return true;
  const store = physicalStoreOf(ledger, source);
  for (const each of sources) {
    let opened: ForgetLedger;
    try {
      opened = await open(each);
    } catch {
      continue;
    }
    try {
      if (physicalStoreOf(opened, each) === store) return true;
    } finally {
      // A probe: its close failing changes nothing of what it told.
      await opened.close?.().catch(() => undefined);
    }
  }
  return false;
};

interface PruneOpenedArgs {
  readonly config: Config;
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly store: ForgetLedgerSource | undefined;
  readonly through: string | undefined;
  readonly now: Date;
  // Before the prune, past which a rejection may follow a change.
  readonly changing: () => void;
}

const pruneOpened = async ({
  config,
  registry,
  env,
  tenant,
  store,
  through,
  now,
  changing,
}: PruneOpenedArgs): Promise<PrunedTenantForgetLedger> => {
  const laws = lawsOf(registry.personalData);
  const opened = await prunable({
    config,
    laws,
    env,
    tenant,
    store,
    through: through === undefined ? undefined : tenantIdOf(through),
  });
  const { ledger, prune, keepForMs, reconcileEveryMs, resolved } = opened;
  const { storage } = resolved;
  // The ledger the configuration names, when another is pruned: opened once, when first needed.
  let named: Promise<ForgetLedger> | undefined;
  const namedLedger = (): Promise<ForgetLedger> => {
    named ??= openForgetLedger({
      source: opened.named,
      storage,
      env,
      tenant,
      keepForMs,
      reconcileEveryMs,
    });
    return named;
  };
  try {
    if (!isAdapter(storage)) {
      throw refused(
        "The storage is opened only by its host, as a Durable Object's is: its app prunes the forget ledger",
      );
    }
    // The same store, though given by another definition, as their ledgers tell; opened for the
    // tenant from what the configuration names, the one it opens.
    const followed =
      (!opened.given && storeOf(opened.source) === storeOf(opened.named)) ||
      physicalStoreOf(ledger, opened.source) === physicalStoreOf(await namedLedger(), opened.named);
    let rules: ReconciliationRules | undefined;
    // Opened for the tenant itself, as its app opens it; told once, when first asked.
    let formerTold: Promise<boolean> | undefined;
    const namedFormer = (): Promise<boolean> => {
      formerTold ??= (async () =>
        !followed &&
        !opened.given &&
        (await namesFormer({
          sources: resolved.runtime.personalData.formerForgetLedgers,
          source: opened.source,
          ledger,
          open: (source) =>
            openForgetLedger({ source, storage, env, tenant, keepForMs, reconcileEveryMs }),
        })))();
      return formerTold;
    };
    // Read as the database's reconciliation reads it, in the order the ledger took its writes.
    const pruning = {
      read: ledger.read.bind(ledger),
      readMark: ledger.readMark.bind(ledger),
      fence: ledger.fence,
      prune: prune.bind(ledger),
      readLanded: ledger.readLanded.bind(ledger),
    };
    // Told before anything goes, so a ledger the configuration names that cannot be read prunes
    // nothing.
    const applied = await appliedBefore({
      ledger: pruning,
      keepForMs,
      now,
      followed,
      named: async (work) => work(await namedLedger()),
      former: namedFormer,
      // Built once the database is open, as `withStorage` builds them; one without Bounda's
      // tables, which has recorded nothing, asks for none.
      rules: () => {
        rules ??= reconciliationRulesOf({ registry, config: resolved, recorded: [] });
        return rules;
      },
      forgotten: async () =>
        ((
          await tenantRecordOf({
            storage,
            personalData: resolved.runtime.personalData,
            env,
            tenant,
          })
        )?.forgotten ?? null) !== null,
      withStorage: (work) =>
        withTenantStorage({
          config,
          laws,
          env,
          tenant,
          rules: (recorded) => {
            const database = databaseRulesOf({ registry, config: resolved, recorded });
            rules = database;
            return database;
          },
          work,
        }),
    });
    return {
      tenant,
      ...(await removeApplied(pruning, applied, changing)),
      named: followed,
      former: await namedFormer(),
      stranded: applied.stranded,
    };
  } finally {
    try {
      await opened.close();
    } finally {
      const own = await named?.catch(() => undefined);
      await own?.close?.();
    }
  }
};

// The tenant key store's record of the tenant, `null` for none or for a configuration that keeps
// none.
const tenantRecordOf = async ({
  storage,
  personalData,
  env,
  tenant,
}: {
  readonly storage: Adapter;
  readonly personalData: ResolvedConfig["runtime"]["personalData"];
  readonly env: AppEnv;
  readonly tenant: string;
}): Promise<TenantKeyRecord | null> => {
  const { tenantKeys } = keySourcesOf({ storage, personalData });
  if (tenantKeys === null) return null;
  const keys = await openTenantKeyStore({ source: tenantKeys, storage, env });
  try {
    return await keys.get(tenant);
  } finally {
    await keys.close?.();
  }
};

export interface RecordedByDatabase {
  readonly marks: readonly StoredEventTypeMarks[];
  readonly categories: readonly string[];
  readonly lineage: readonly LineageName[];
  // The catalogue as the database keeps it, under no lineage.
  readonly types: readonly StoredEventType[];
}

export interface WithTenantStorageArgs<T> {
  readonly config: Config;
  // Those the app whose registry gives `rules` is under.
  readonly laws: readonly Law[];
  readonly env: AppEnv;
  readonly tenant: string;
  // Asked once the database is open, with what it recorded, to check what it holds as an app's
  // start does.
  readonly rules: (recorded: RecordedByDatabase) => DatabaseRules;
  // `null` for a database that holds no table yet.
  readonly work: (storage: AppliedStorage | null) => Promise<T>;
}

export interface WithTenantStorageFunction {
  <T>(args: WithTenantStorageArgs<T>): Promise<T>;
}

// The tenant's database, opened as `migrateTables` opens it, through the tenant's keys, and closed
// after `work`; a database without Bounda's tables has applied nothing, and stays without them.
export const withTenantStorage: WithTenantStorageFunction = ({
  config,
  laws,
  env,
  tenant,
  rules,
  work,
}) =>
  withEncryptedFilesUnder({
    config,
    laws,
    env,
    tenant,
    work: async (keyed) => {
      const adapter = resolveConfig(keyed, laws, tenant).storage as Adapter;
      const versions = await adapter.schemaVersions();
      if (versions.some(({ scope, version }) => scope === "storage" && version === 0)) {
        return work(null);
      }
      const created = await adapter.createStorage();
      try {
        // What a frozen tenant's pending declarations name, as if they were written.
        const resolved = resolveConfig(config, laws, tenant);
        const pending = (
          await tenantRecordOf({
            storage: resolved.storage as Adapter,
            personalData: resolved.runtime.personalData,
            env,
            tenant,
          })
        )?.pendingRecipients;
        const recorded = [
          ...new Set([
            ...(await created.personalKeys.recordedCategories()),
            ...pendingCategories(pending ?? []),
          ]),
        ];
        const lineage = await created.eventStore.lineageNames();
        const held = await created.eventStore.types();
        // The names of the streams first: the marks and the catalogue are read under them.
        const { streams } = rules({ marks: [], categories: recorded, lineage, types: held });
        const storage = withLineage({ storage: created, names: streams.names });
        const { aggregates: built, categories } = rules({
          marks: await storage.eventStore.marksOf(),
          categories: recorded,
          lineage,
          types: held,
        });
        const types = await storage.eventStore.types();
        const stored = checkStoredTypes({
          types,
          aggregates: built,
          lineage: { problems: streams.problems },
          streams: streams.names,
        });
        // A forgotten tenant's start records no marks: nothing of it is sealed again.
        if ((await created.fence.read()).state !== "forgotten") {
          checkRetiredMarks({ types, aggregates: built, lineageNames: lineage });
        }
        checkNullReads({ aggregates: built });
        checkRecordedCategories({ categories, recorded });
        return await work(withEventGuard({ storage, aggregates: built, stored }));
      } finally {
        await created.close();
      }
    },
  });

export interface ForgetLedgerPruneLogOfArgs {
  /**
   * The project's registry, whose `bounda.audit.ts` receives each record; without it, the records
   * go to `logger` at `info`.
   */
  readonly registry: Registry;
  readonly logger: Logger;
  /**
   * Defaults to the wall clock.
   */
  readonly clock?: Clock | undefined;
}

export interface ForgetLedgerPruneRecord {
  /**
   * What `onPersonalDataAccess` receives as `env`: `process.env`, or the Worker's.
   */
  readonly env: object;
  readonly tenant: string;
  /**
   * The time no entry left is older than.
   */
  readonly before: string;
  /**
   * How many entries the prune removed.
   */
  readonly entries: number;
}

export interface RecordForgetLedgerPrune {
  (record: ForgetLedgerPruneRecord): Promise<void>;
}

export interface ForgetLedgerPruneLogOfFunction {
  (args: ForgetLedgerPruneLogOfArgs): RecordForgetLedgerPrune;
}

/**
 * The access log of a forget ledger that prunes itself past `keepFor`, out of any app, as the
 * keeper of `@bounda-dev/cloudflare` does on its alarm: each prune that removed an entry is
 * recorded as `pruneForgetLedger`, `actor` `null`, and one that removed none is not. The function
 * it returns never rejects: a record the hook fails to take goes to `logger` at `error`. Throws
 * `ConfigurationError` when the registry's `bounda.audit.ts` does not export
 * `onPersonalDataAccess`.
 */
export const forgetLedgerPruneLogOf: ForgetLedgerPruneLogOfFunction = ({
  registry,
  logger,
  clock,
}) => {
  const accessLog = accessLogOf({ registry, logger, clock });
  return async ({ env, tenant, before, entries }) =>
    ledgerPruneRecorder(accessLog(env as AppEnv, tenant))({
      outcome: "ok",
      error: undefined,
      before,
      entries,
    });
};
