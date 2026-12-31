import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { RetainKeyArgs } from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { CategoryAheadError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { ForgetAccess } from "../../modules/audit.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
  type PersonalDataForgottenReason,
} from "../../modules/bounda-events.ts";
import type { ForgetOptions } from "../../modules/personal-data.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import { noteForgotten } from "../read-model/clear-seals.ts";
import { addressed } from "../recipients/addressing.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import { forgottenFrom } from "../recipients/forgotten.ts";
import { recipientsOf } from "../recipients/listing.ts";
import { actedBy, startedBy } from "../shared/causation.ts";
import { appendSystemEvent } from "../system-events.ts";
import { type Keeping, keepingAgain, keepingOf } from "./accepted-declaration.ts";
import type { ChangeReport } from "./access.ts";
import { lastActivity } from "./activity.ts";
import {
  checkCategoryNames,
  type PersonalCategories,
  type StoredCategoryName,
} from "./categories.ts";
import { untoldEnded } from "./ended-moves.ts";
import { coveredBy, type ForgetIntention, type ForgetIntentions } from "./intention.ts";
import { untoldOrigins } from "./key-origins.ts";
import { checkPersonId, throughFreeze, transactRetrying } from "./transact.ts";

/**
 * What a forgetting covers: the person as a whole, some of their categories, or, for a category's
 * retention, some of their keys by fingerprint.
 */
export type ForgetScope =
  | { readonly kind: "whole" }
  | { readonly kind: "categories"; readonly categories: readonly string[] }
  | { readonly kind: "keys"; readonly fingerprints: readonly string[] };

export interface ForgetWithinArgs {
  readonly transaction: StorageTransaction;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly personId: string;
  readonly intention: ForgetIntention;
  readonly context: CausationContext;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly scope: ForgetScope;
  /**
   * How many events a read of the person's last activity takes at once.
   */
  readonly batchSize: number;
  /**
   * The caller found already, in this transaction, the intention's event not held and a key the
   * scope covers named by it.
   */
  readonly checked?: boolean;
  /**
   * Keys made for what it reached under one given to the person since, which stays in force: kept
   * already, they go unless it keeps their category.
   */
  readonly own?: readonly string[] | undefined;
  /**
   * Keys made, kept already, for what it ended that the database holds under others: they go,
   * whatever it keeps of their category, which may be another's data.
   */
  readonly ended?: readonly string[] | undefined;
  /**
   * Keys made, kept already, for what it kept that the database holds in the clear: they stay.
   */
  readonly kept?: readonly string[] | undefined;
  /**
   * The categories of what it reached that is in the clear, or sealed under another's key, for the
   * walk to end.
   */
  readonly parted?: readonly string[] | undefined;
  /**
   * Those something is still sealed under, once what it reached is where it was then; any where left
   * out.
   */
  readonly sealing?: ReadonlySet<string> | undefined;
  /**
   * Those of what it kept that a move took elsewhere since, in its days: they stay, though those are
   * over by now, for the walk to take it there.
   */
  readonly movedOn?: ReadonlySet<string> | undefined;
}

export interface Forgotten {
  /**
   * How many keys went for good.
   */
  readonly destroyed: number;
  readonly payload: PersonalDataForgottenPayload;
  readonly event: StoredEvent;
}

/**
 * The forgetting the intention names is in the store already, committed by a reconciliation
 * meanwhile.
 */
export interface HeldForgetting {
  readonly held: StoredEvent;
}

// A key in force of a category an erasure exemption keeps outlives a request while its retention
// runs from the person's last activity, read past what the retention recorded so it is never cut
// short; a person never seen active is taken as active now.
const keptUntil = async (
  args: ForgetWithinArgs,
  keeping: Keeping,
  category: string,
  activity: () => Promise<string | null>,
): Promise<{ readonly lastActiveAt: string; readonly until: number }> => {
  const lastActiveAt = (await activity()) ?? args.clock.now().toISOString();
  return { lastActiveAt, until: keeping.endOf(category, Date.parse(lastActiveAt)) };
};

/**
 * The person holds a key the intention does not name, given to them after it was written, or one
 * under which a move it does not name ended a value since, or to which one took it.
 */
export const STALE_INTENTION: "stale" = "stale";

export type ForgetOutcome = Forgotten | HeldForgetting | typeof STALE_INTENTION;

export interface ForgetWithinFunction {
  (args: ForgetWithinArgs): Promise<ForgetOutcome>;
}

/**
 * Forgets what `scope` covers on the transaction given, and appends `PersonalDataForgotten` to the
 * person's stream, with the id, time and reason of the intention: whoever reads the event finds
 * the fields gone already. A key in force of a category an erasure exemption keeps is retained
 * instead while its retention has not run out, when the person or the category is what was asked
 * for, and after an objection a key kept earlier that no exemption it spares keeps goes; a key
 * named by fingerprint goes whatever it is. The scheduled commands, dead letters and snapshots
 * that hold the person's data under a key no longer in force go in the same transaction, and the
 * remembered answers sealed under one are erased, every one that names them when they are
 * forgotten as a whole; the event names the commands and the letters. A person without a key is
 * forgotten all the same, since read models may hold what their events carried in the clear.
 */
export const forgetWithin: ForgetWithinFunction = async (args) => {
  const { transaction, ids, clock, personId, intention, context, categories, scope } = args;
  const listed = () =>
    recipientsOf({ storage: transaction, recipients: args.recipients, categories, personId });
  const { checked = false } = args;
  const { fingerprints } = intention;
  if (fingerprints !== undefined && !checked) {
    const applied = await transaction.eventStore.readOne({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      eventId: intention.eventId,
    });
    if (applied !== null) return { held: applied };
  }
  const now = clock.now();
  const current = await keepingOf(transaction, categories);
  // One checked already is applied again: what it keeps goes by the rules and the moves that waited
  // when it was asked for, and how long, as ever since, by those of now.
  const keeping = checked ? await keepingAgain(transaction, categories, intention) : current;
  // A key the scope covers that the intention does not name was given to the person after it: a
  // caller that checked the intention already keeps it.
  const covered = coveredBy(
    scope,
    await transaction.personalKeys.list(personId),
    keeping.ends(intention.reason),
  );
  const { own = [], ended = [], kept = [], parted = [] } = args;
  const asked = covered.filter(
    ({ key }) =>
      !own.includes(key.fingerprint) &&
      !ended.includes(key.fingerprint) &&
      !kept.includes(key.fingerprint) &&
      (fingerprints === undefined || fingerprints.includes(key.fingerprint)),
  );
  if (!checked && asked.length < covered.length) return STALE_INTENTION;
  // A move ended a value under one of them, or took one to it, after it was written: the ledger is to
  // say so before the key, which alone does, is gone.
  if (
    !checked &&
    fingerprints !== undefined &&
    (untoldEnded(asked, intention.endedMoves).length > 0 ||
      untoldOrigins(asked, intention.origins).length > 0)
  ) {
    return STALE_INTENTION;
  }
  // Newer code declares the category, and may keep its key: nothing goes until that code runs.
  const ahead =
    scope.kind === "keys" ? undefined : asked.find(({ category }) => categories.ahead(category));
  if (ahead !== undefined) throw new CategoryAheadError(ahead.category);
  let activity: Promise<string | null> | undefined;
  const lastActive = (): Promise<string | null> => {
    activity ??= lastActivity({
      persons: transaction.persons,
      eventStore: transaction.eventStore,
      person: personId,
      batchSize: args.batchSize,
    });
    return activity;
  };
  // What the recipients were listed with goes with the data, counted by recipient: who it was
  // is kept by the event alone.
  const before = await listed();
  // The key goes first: a snapshot written beside the transaction then either waits for it and
  // is forgotten with the rest, or finds no key in force and is never written. The scheduled
  // commands go before the dead letters: a worker giving one up writes its letter and settles its
  // claim together, so either this waits for it and then finds the letter, or the claim is lost
  // and the letter rolls back.
  // The keys a reseal replaced by those asked go with them, and are named with them: a read model
  // not rebuilt since, or a copy restored from before the reseal, holds them.
  const replaced = await transaction.personalKeys.predecessors(
    personId,
    asked.map(({ key }) => key.fingerprint),
  );
  const gone = new Set<string>();
  const expired = new Set<string>();
  let destroyed = 0;
  // Since when and from what activity on it keeps a key of the category, `null` when it does not.
  const keptAs = async (category: string, fingerprint: string): Promise<RetainKeyArgs | null> => {
    if (scope.kind === "keys" || !keeping.keeps(category, intention.reason)) return null;
    const { until, lastActiveAt } = await keptUntil(args, current, category, lastActive);
    // Its days may have been over by then under a rule that has been made longer since.
    const over =
      checked &&
      intention.outcome === undefined &&
      keeping.endOf(category, Date.parse(lastActiveAt)) <= Date.parse(intention.forgottenAt);
    const { outcome, origins = [] } = checked ? intention : {};
    // It kept what a move had taken elsewhere by the rules of there, and by those of then. One that
    // seals nothing here goes: what its database ended of it later would find nothing of it.
    const heldIn =
      args.sealing?.has(fingerprint) === false
        ? []
        : [
            category,
            ...origins.flatMap(({ category: there, from }) =>
              from.includes(fingerprint) ? [there] : [],
            ),
          ].filter((there) => outcome?.retained.includes(there));
    const ends = [until, ...heldIn.map((there) => keeping.endOf(there, Date.parse(lastActiveAt)))];
    const stays = args.movedOn?.has(fingerprint) === true || Math.max(...ends) > now.getTime();
    return stays && !over ? { since: now.toISOString(), lastActiveAt } : null;
  };
  for (const { category, key, retainedSince } of asked) {
    const from = await keptAs(category, key.fingerprint);
    if (from !== null) {
      await transaction.personalKeys.retain(personId, key.fingerprint, from);
      continue;
    }
    if (await transaction.personalKeys.remove(personId, key.fingerprint)) destroyed += 1;
    // What an objection ends of an earlier forgetting is forgotten now, not expired.
    (retainedSince === null || scope.kind !== "keys" ? gone : expired).add(category);
  }
  // Their category is not forgotten: the key given since stays in force.
  for (const fingerprint of [...own, ...ended]) {
    const made = await transaction.personalKeys.find(personId, fingerprint);
    if (made === null) continue;
    if (own.includes(fingerprint) && (await keptAs(made.category, fingerprint)) !== null) continue;
    if (await transaction.personalKeys.remove(personId, fingerprint)) destroyed += 1;
    if (scope.kind === "keys") expired.add(made.category);
  }
  // A forgetting as a whole keeps nothing, unless a caller that checked its intention left a key
  // given after it in force; that key's category is then neither whole nor forgotten.
  const after = await transaction.personalKeys.list(personId);
  const inForce = after.filter(({ retainedSince }) => retainedSince === null);
  const inForceKeys = inForce.map(({ key }) => key.fingerprint);
  const keep = [
    ...inForceKeys,
    ...(await transaction.personalKeys.predecessors(personId, inForceKeys)),
  ];
  const inForceAfter = new Set(inForce.map(({ category }) => category));
  const retainedAfter = new Set(
    after.filter(({ retainedSince }) => retainedSince !== null).map(({ category }) => category),
  );
  await transaction.snapshotStore.forget(personId, keep);
  await transaction.idempotencyStore.forget(personId, keep);
  const cancelled = await transaction.scheduler.forget(personId, keep);
  const letters = await transaction.deadLetterStore.forget(personId, keep);
  const named: readonly string[] =
    scope.kind === "whole"
      ? categories.all.map(({ name }) => name)
      : scope.kind === "categories"
        ? scope.categories
        : [...new Set([...gone, ...parted])];
  const payload: PersonalDataForgottenPayload = {
    personId,
    reason: intention.reason,
    whole: scope.kind === "whole" && inForceKeys.length === 0,
    categories: named.filter(
      (category) =>
        gone.has(category) ||
        parted.includes(category) ||
        (!retainedAfter.has(category) && !inForceAfter.has(category)),
    ) as StoredCategoryName[],
    retained: (scope.kind === "keys"
      ? []
      : named.filter((category) => retainedAfter.has(category))) as StoredCategoryName[],
    expired: [...expired] as StoredCategoryName[],
    fingerprints: [
      ...asked.map(({ key }) => key.fingerprint),
      ...own,
      ...ended,
      ...kept,
      ...replaced,
    ],
    cancelledCommands: cancelled.map(({ dedupeKey, command }) => ({
      commandId: scheduledCommandId(dedupeKey) ?? dedupeKey,
      type: command.type,
    })),
    removedDeadLetters: letters.map(({ id, handler }) => ({ id, commandType: handler })),
  };
  const event = await appendSystemEvent({
    eventStore: transaction.eventStore,
    categories: transaction.personalKeys,
    ids,
    clock,
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    type: PERSONAL_DATA_FORGOTTEN_EVENT,
    payload: await addressed(
      transaction,
      { type: PERSONAL_DATA_FORGOTTEN_EVENT, payload },
      currentAddress(args.recipients),
    ),
    context,
    person: personId,
    identity: { id: intention.eventId, timestamp: intention.forgottenAt },
  });
  await noteForgotten(transaction.checkpointStore, event.position);
  // Only a recipient that received data, or may have, is counted.
  if (before.some(({ status }) => status !== "declared")) {
    const counted = forgottenFrom({ before, after: await listed() });
    if (counted.length > 0) await transaction.recipients.countForgotten(counted);
  }
  return { destroyed, payload, event };
};

export interface ForgetIntendedArgs {
  readonly storage: Pick<
    Storage,
    "transact" | "personalKeys" | "eventStore" | "acceptedDeclaration"
  >;
  readonly intentions: ForgetIntentions;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly concurrencyRetries: number;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly batchSize: number;
  readonly personId: string;
  readonly scope: ForgetScope;
  readonly reason: PersonalDataForgottenReason;
  readonly context: CausationContext;
}

export interface ForgetIntendedFunction {
  (args: ForgetIntendedArgs): Promise<Forgotten | HeldForgetting>;
}

/**
 * Records the intention, then forgets in a transaction of its own. A key given to the person
 * between the two takes a new intention that names it: each round needs a forgetting of the same
 * person to commit in between, so the rounds end when those do.
 */
export const forgetIntended: ForgetIntendedFunction = async ({
  storage,
  intentions,
  ids,
  clock,
  concurrencyRetries,
  categories,
  recipients,
  batchSize,
  personId,
  scope,
  reason,
  context,
}) => {
  for (;;) {
    const keeping = await keepingOf(storage, categories);
    const intention = await intentions.intend({
      personId,
      reason,
      scope,
      ends: keeping.ends(reason),
      keys: storage.personalKeys,
      actor: context.actor,
    });
    const outcome = await throughFreeze<ForgetOutcome>({
      work: () =>
        transactRetrying({
          storage,
          concurrencyRetries,
          work: (transaction) =>
            forgetWithin({
              transaction,
              ids,
              clock,
              personId,
              intention,
              context,
              categories,
              recipients,
              scope,
              batchSize,
            }),
        }),
      committed: async () => {
        const held = await storage.eventStore.readOne({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: personId,
          eventId: intention.eventId,
        });
        return held === null ? null : { held };
      },
    });
    if (outcome !== STALE_INTENTION) return outcome;
  }
};

export interface LogForgottenFunction {
  (logger: Logger, forgotten: Forgotten): void;
}

export const logForgotten: LogForgottenFunction = (logger, { destroyed, payload, event }) => {
  logger.info("personal data forgotten", {
    personId: payload.personId,
    reason: payload.reason,
    whole: payload.whole,
    categories: payload.categories,
    retained: payload.retained,
    expired: payload.expired,
    destroyedKeys: destroyed,
    cancelledCommands: payload.cancelledCommands.length,
    removedDeadLetters: payload.removedDeadLetters.length,
    ...actedBy(event.metadata.actor),
  });
};

export interface ForgettingDetailFunction {
  (event: StoredEvent, handler: string | null): NonNullable<ForgetAccess["detail"]>;
}

/**
 * What the access log records of a `PersonalDataForgotten`: ids, categories and counts, never
 * the person's id.
 */
export const forgettingDetail: ForgettingDetailFunction = (event, handler) => {
  const payload = event.payload as PersonalDataForgottenPayload;
  return {
    eventId: event.id,
    reason: payload.reason,
    whole: payload.whole,
    categories: payload.categories,
    retained: payload.retained,
    expired: payload.expired,
    cancelledCommands: payload.cancelledCommands.length,
    removedDeadLetters: payload.removedDeadLetters.length,
    recipients: payload.recipients?.length ?? 0,
    handler,
  };
};

export interface ForgottenDispatchFunction {
  (event: StoredEvent): StoredDispatch;
}

export const forgottenDispatch: ForgottenDispatchFunction = (event) => ({
  scheduled: false,
  aggregateType: BOUNDA_AGGREGATE,
  aggregateId: event.aggregateId,
  version: event.version,
  eventIds: [event.id],
  eventTypes: [event.type],
  position: event.position,
});

export interface ForgetPersonalDataArgs {
  readonly storage: Storage;
  readonly intentions: ForgetIntentions;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly batchSize: number;
  readonly personId: string;
  readonly options?: ForgetOptions | undefined;
  readonly actor?: string | undefined;
  readonly report?: ChangeReport<NonNullable<ForgetAccess["detail"]>>;
}

export interface ForgetPersonalDataFunction {
  (args: ForgetPersonalDataArgs): Promise<StoredDispatch>;
}

export interface ForgetScopeOfArgs {
  readonly categories: PersonalCategories;
  readonly options: ForgetOptions | undefined;
}

export interface ForgetScopeOfFunction {
  (args: ForgetScopeOfArgs): ForgetScope;
}

/**
 * The scope of `forget(personId, options)`: the person as a whole without `categories`. Throws
 * `ValidationError` for categories that are empty or that the app does not have.
 */
export const forgetScopeOf: ForgetScopeOfFunction = ({ categories, options }) =>
  options?.categories === undefined
    ? { kind: "whole" }
    : {
        kind: "categories",
        categories: checkCategoryNames({
          categories,
          asked: options.categories,
          operation: "forget",
        }),
      };

export interface ForgetReasonOfFunction {
  (options: ForgetOptions | undefined): PersonalDataForgottenReason;
}

/**
 * The reason `forget(personId, options)` records: `objection` with `objection: true`. Throws
 * `ValidationError` for an `objection` that is not a boolean.
 */
export const forgetReasonOf: ForgetReasonOfFunction = (options) => {
  const objection = options?.objection;
  if (objection !== undefined && typeof objection !== "boolean") {
    throw new ValidationError("forget takes objection as true or false", [
      { path: ["objection"], message: "Expected a boolean" },
    ]);
  }
  return objection === true ? "objection" : "requested";
};

/**
 * `forget` of a client: `forgetIntended`, as a request of the person or after their objection.
 */
export const forgetPersonalData: ForgetPersonalDataFunction = async ({
  storage,
  intentions,
  ids,
  clock,
  logger,
  concurrencyRetries,
  categories,
  recipients,
  batchSize,
  personId,
  options,
  actor,
  report,
}) => {
  checkPersonId(personId, "forget");
  const scope = forgetScopeOf({ categories, options });
  const reason = forgetReasonOf(options);
  const correlationId = ids.next();
  report?.changing();
  const forgotten = await forgetIntended({
    storage,
    intentions,
    ids,
    clock,
    concurrencyRetries,
    categories,
    recipients,
    batchSize,
    personId,
    scope,
    reason,
    context: startedBy(correlationId, actor),
  });
  const event = "held" in forgotten ? forgotten.held : forgotten.event;
  report?.changed(forgettingDetail(event, null));
  if (!("held" in forgotten)) logForgotten(logger, forgotten);
  return forgottenDispatch(event);
};
