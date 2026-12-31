import type { Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ForgetLedgerUnavailableError, type ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { RedactAccess } from "../../modules/audit.ts";
import {
  BOUNDA_AGGREGATE,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";
import { storedTypeOf } from "../aggregate/as-stored.ts";
import { storedStreamName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { holderOf, shapeRuntimeOf } from "../aggregate/stored-types.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { actedBy, startedBy } from "../shared/causation.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { ChangeReport } from "./access.ts";
import { sealedKeys } from "./commands.ts";
import type { PersonalKey } from "./crypto.ts";
import { categoryOf, createDisposableKey, isSealed } from "./crypto.ts";
import { failureText, openTextWith } from "./errors.ts";
import type { ForgetIntentions } from "./intention.ts";
import { olderShapeOf } from "./older-shapes.ts";
import { eventPlaces } from "./places.ts";
import {
  checkReachable,
  currentNamingOf,
  quotingText,
  type Redacted,
  type RedactedValue,
  type RedactionScrubPayload,
  type RedactOutcome,
  type RedactWithinArgs,
  type RefusedRedaction,
  type RewritesFunction,
  redactedMatcher,
  scrubKeyHolders,
  scrubPlaces,
  scrubStores,
} from "./redaction.ts";
import { checkRedactionTargets, targetUnderCurrentName } from "./redaction-targets.ts";
import { type IntendedRedaction, redactTogether } from "./redaction-together.ts";
import { withdrawalOf } from "./redaction-withdrawal.ts";
import { openCopy } from "./sealed-copy.ts";
import { unlessElsewhere } from "./sealed-place.ts";
import { checkPersonId, throughFreeze, transactRetrying } from "./transact.ts";
import type { PersonalKeys, PersonalKeyWrapping } from "./wrapped-keys.ts";

// What a redaction needs of the app, beside what it is asked.
export interface Redactions {
  readonly storage: Pick<
    Storage,
    | "transact"
    | "eventStore"
    | "personalKeys"
    | "subscriberFailures"
    | "scheduler"
    | "deadLetterStore"
    | "checkpointStore"
    | "acceptedDeclaration"
  >;
  readonly wrapping: PersonalKeyWrapping;
  readonly intentions: Pick<ForgetIntentions, "record">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly addressOf: RedactWithinArgs["addressOf"];
  // Whether a forget ledger keeps the intentions, which only a refusal row stops a reconciliation
  // from applying.
  readonly ledgered: boolean;
  readonly rewrites: RewritesFunction;
  readonly storesWalked?: RedactWithinArgs["storesWalked"];
  readonly categories?: RedactWithinArgs["categories"];
  readonly retentionDue?: RedactWithinArgs["due"];
  readonly endedTold?: RedactWithinArgs["told"];
  // Told every value a redaction made unreadable, as it read before: a test's witness.
  readonly onRedacted?:
    | ((personId: string, values: readonly unknown[], key: PersonalKey) => void)
    | undefined;
}

export interface RedactIntendedArgs {
  readonly redactions: Redactions;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
  readonly identity: { readonly id: string; readonly timestamp: string };
  readonly context: CausationContext;
  readonly strict: boolean;
  // Whether the intention goes to the forget ledger first: not for one the ledger holds already.
  readonly record: boolean;
  // Whether those beside it go there first.
  readonly recordBeside?: boolean;
  // Those of the person still to apply that name an event this one names too, which commit with it,
  // as `redactTogether` tells; none for a strict one.
  readonly beside?: readonly IntendedRedaction[];
  // The ids of the events it leaves in the shape they are stored in, as `RedactWithinArgs` tells.
  readonly heldBack?: ReadonlySet<string> | undefined;
  // Told what each of those did, once committed, but one left to its own turn.
  readonly besideDone?: (eventId: string, did: BesideDone) => void;
}

// Of a redaction applied beside another, whether it applied whole, or found nothing left to seal.
export type BesideDone = "applied" | "nothing";

export interface RedactIntendedFunction {
  (args: RedactIntendedArgs): Promise<Exclude<RedactOutcome, RefusedRedaction>>;
}

// How many times the withdrawal of a refused redaction is offered to the forget ledger before
// `redact` gives up on it.
export const WITHDRAWAL_ATTEMPTS = 3;
// The wait on the app's clock before the second attempt, doubled before each one after it.
export const WITHDRAWAL_BACKOFF_MS = 100;

const waited = (clock: Clock, milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    clock.after(milliseconds, resolve);
  });

// A redaction its transaction refused committed its refusal row there, which no transaction after
// it applies past; the ledger keeps the withdrawal too, for a database restored from before it.
const withdrawRefused = async (
  { intentions, logger, clock }: Redactions,
  intention: { readonly personId: string; readonly eventId: string; readonly forgottenAt: string },
  refused: ValidationError,
): Promise<never> => {
  let failure: unknown;
  for (let attempt = 1; attempt <= WITHDRAWAL_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await waited(clock, WITHDRAWAL_BACKOFF_MS * 2 ** (attempt - 2));
    const taken = await intentions.record(withdrawalOf(intention)).then(
      () => true,
      (error: unknown) => {
        // The ledger's own error: the intentions wrap it as a forgetting the ledger did not take.
        failure = error instanceof ForgetLedgerUnavailableError ? error.cause : error;
        return false;
      },
    );
    if (taken) throw refused;
  }
  logger.warn("a redaction was refused but the forget ledger did not take the refusal", {
    personId: intention.personId,
    eventId: intention.eventId,
    error: refused,
  });
  throw new ForgetLedgerUnavailableError(failure, "refusal", refused.message);
};

// Each target named as the store holds its event, when it names it by any name of its lineage, as
// the redaction itself names it: code from before a rename, beside this code while it deploys or on
// a copy restored, reads the ledger's entry by the name it knows. Any other is left as asked, to be
// refused or skipped as it is.
const asStored = async (
  eventStore: Pick<EventStore, "readOne">,
  names: Pick<Redactions, "aggregates" | "processes">,
  targets: readonly RedactedEvent[],
): Promise<readonly RedactedEvent[]> => {
  const named: RedactedEvent[] = [];
  for (const target of targets) {
    const event = await eventStore.readOne({
      aggregateType: target.aggregateType,
      aggregateId: target.aggregateId,
      eventId: target.id,
    });
    const reads = event !== null && targetUnderCurrentName(names, target).type === event.type;
    named.push(
      reads
        ? {
            ...target,
            aggregateType: storedStreamName(names, target.aggregateType),
            type: storedTypeOf(event),
          }
        : target,
    );
  }
  return named;
};

// Unwraps, ahead of a transaction that redacts for the person or scrubs their stores, every key
// it opens: theirs, one a reseal superseded too, and those of whoever else their scheduled
// commands and dead letters are sealed under, so it never waits on a remote key service.
const unwrapAhead = async ({ storage, wrapping }: Redactions, personId: string): Promise<void> => {
  await wrapping.over(storage.personalKeys).heldAllOf(await scrubKeyHolders({ storage, personId }));
};

// Records the intention in the forget ledger, when there is one, then redacts in a transaction of
// its own, with the intention's id and time: the ledger and the store name one redaction by one
// id, so a reconciliation that finds the event skips the entry.
export const redactIntended: RedactIntendedFunction = async ({
  redactions,
  personId,
  targets,
  identity,
  context,
  strict,
  record,
  recordBeside = false,
  beside = [],
  heldBack,
  besideDone,
}) => {
  const { storage, wrapping, intentions, aggregates, processes, ids, clock } = redactions;
  const intended = [{ targets, identity, context }, ...beside];
  for (const one of [...(recordBeside ? beside : []), ...(record ? intended.slice(0, 1) : [])]) {
    await intentions.record({
      personId,
      categories: null,
      eventId: one.identity.id,
      forgottenAt: one.identity.timestamp,
      reason: "requested",
      redaction: {
        events: await asStored(storage.eventStore, { aggregates, processes }, one.targets),
      },
      ...actedBy(one.context.actor),
    });
  }
  await unwrapAhead(redactions, personId);
  const [outcome = null, ...others] = await throughFreeze<readonly (RedactOutcome | undefined)[]>({
    work: () =>
      transactRetrying({
        storage,
        concurrencyRetries: redactions.concurrencyRetries,
        work: (transaction) =>
          redactTogether({
            transaction,
            keys: wrapping.over(transaction.personalKeys),
            aggregates,
            processes,
            ids,
            clock,
            personId,
            intended,
            heldBack,
            strict,
            addressOf: redactions.addressOf,
            // One the ledger holds already was read there, by a reconciliation that applies it again.
            kept: !record || redactions.ledgered,
            rewrites: redactions.rewrites,
            storesWalked: redactions.storesWalked,
            categories: redactions.categories,
            due: redactions.retentionDue,
            told: redactions.endedTold,
          }),
      }),
    // What a freeze committed of the intention, as the reconciliation does.
    committed: async () => {
      const held = await storage.eventStore.readOne({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        eventId: identity.id,
      });
      return held === null ? null : [{ held }];
    },
  });
  // Only `redact` redacts strictly, and it records its intention first.
  if (outcome !== null && "refused" in outcome) {
    return withdrawRefused(
      redactions,
      { personId, eventId: identity.id, forgottenAt: identity.timestamp },
      outcome.refused,
    );
  }
  for (const committed of [outcome, ...others]) told(redactions, personId, committed ?? null);
  for (const [index, { identity: one }] of beside.entries()) {
    const other = others[index];
    if (other === null) besideDone?.(one.id, "nothing");
    else if (other !== undefined && "values" in other && other.blocked === null) {
      besideDone?.(one.id, "applied");
    }
  }
  return outcome;
};

// Tells what a redaction did, once it committed.
const told = (redactions: Redactions, personId: string, outcome: RedactOutcome): void => {
  if (outcome !== null && "values" in outcome) {
    logRedacted(redactions.logger, outcome);
    if (outcome.widened.length > 0) {
      redactions.logger.warn(
        "a redaction sealed fields beside those it names, which this code cannot tell from them: an erasure seals what may hold the person's data rather than leave it readable",
        { personId, eventId: outcome.event.id, events: outcome.widened },
      );
    }
    redactions.onRedacted?.(
      personId,
      outcome.values.map(({ value }) => value),
      outcome.disposable,
    );
  }
};

const logRedacted = (logger: Logger, { payload, event }: Redacted): void => {
  logger.info("personal data redacted", {
    personId: payload.personId,
    events: payload.events.length,
    fields: payload.events.reduce((count, { fields }) => count + fields.length, 0),
    categories: payload.categories,
    cancelledCommands: payload.cancelledCommands.length,
    removedDeadLetters: payload.removedDeadLetters.length,
    ...actedBy(event.metadata.actor),
  });
};

const dispatchOf = (
  personId: string,
  event: StoredEvent | null,
  version: number,
): StoredDispatch => ({
  scheduled: false,
  aggregateType: BOUNDA_AGGREGATE,
  aggregateId: personId,
  version,
  eventIds: event === null ? [] : [event.id],
  eventTypes: event === null ? [] : [event.type],
  position: event?.position ?? 0,
});

export interface RedactPersonalDataArgs {
  readonly redactions: Redactions;
  readonly personId: string;
  // As a client takes it, checked here.
  readonly options: { readonly events?: unknown } | undefined;
  readonly actor?: string | undefined;
  readonly report: ChangeReport<NonNullable<RedactAccess["detail"]>>;
}

export interface RedactPersonalDataFunction {
  (args: RedactPersonalDataArgs): Promise<StoredDispatch>;
}

// What the access log records of a redaction: ids, categories and counts, never a value or whose.
const redactionDetail = (event: StoredEvent | null): NonNullable<RedactAccess["detail"]> => {
  if (event === null) {
    return {
      eventId: null,
      events: 0,
      fields: 0,
      categories: [],
      cancelledCommands: 0,
      removedDeadLetters: 0,
      recipients: 0,
    };
  }
  const payload = event.payload as PersonalDataRedactedPayload;
  return {
    eventId: event.id,
    events: payload.events.length,
    fields: payload.events.reduce((total, { fields }) => total + fields.length, 0),
    categories: payload.categories,
    cancelledCommands: payload.cancelledCommands.length,
    removedDeadLetters: payload.removedDeadLetters.length,
    recipients: payload.recipients?.length ?? 0,
  };
};

// `redact` of a client: `redactIntended`, as a request of the person, refusing what it cannot
// reach. Nothing left to redact appends nothing, and resolves with the stream's version.
export const redactPersonalData: RedactPersonalDataFunction = async ({
  redactions,
  personId,
  options,
  actor,
  report,
}) => {
  checkPersonId(personId, "redact");
  const targets = checkRedactionTargets({
    aggregates: redactions.aggregates,
    processes: redactions.processes,
    events: options?.events,
  });
  await checkReachable({
    eventStore: redactions.storage.eventStore,
    checkpoints: redactions.storage.checkpointStore,
    acceptedDeclaration: redactions.storage.acceptedDeclaration,
    personalKeys: redactions.storage.personalKeys,
    keys: redactions.wrapping.over(redactions.storage.personalKeys),
    aggregates: redactions.aggregates,
    processes: redactions.processes,
    rewrites: redactions.rewrites,
    categories: redactions.categories,
    personId,
    targets,
  });
  report.changing();
  const outcome = await redactIntended({
    redactions,
    personId,
    targets,
    identity: {
      id: redactions.ids.next(),
      timestamp: redactions.clock.now().toISOString(),
    },
    context: startedBy(redactions.ids.next(), actor),
    strict: true,
    record: true,
  });
  // Strict, it never waits.
  if (outcome === null || "waiting" in outcome) {
    const { version } = await redactions.storage.eventStore.load({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      fromVersion: Number.MAX_SAFE_INTEGER,
    });
    report.changed(redactionDetail(null));
    return dispatchOf(personId, null, version);
  }
  const event = "held" in outcome ? outcome.held : outcome.event;
  report.changed(redactionDetail(event));
  return dispatchOf(personId, event, event.version);
};

export interface SettleRedactionArgs {
  readonly redactions: Redactions;
  readonly entry: ScheduledCommand;
  readonly batchSize: number;
}

export interface SettleRedactionFunction {
  (args: SettleRedactionArgs): Promise<void>;
}

const openValues = async (
  keys: PersonalKeys,
  { dedupeKey, command }: ScheduledCommand,
  logger: Logger,
): Promise<readonly RedactedValue[]> => {
  const { personId, values } = command.payload as RedactionScrubPayload;
  const places = scrubPlaces({ dedupeKey, personId });
  const opened: RedactedValue[] = [];
  for (const [index, sealed] of values.entries()) {
    const read = await unlessElsewhere(
      openCopy({ sealed, at: places("values", index), keyOf: keys.opened }),
      (error) =>
        logger.warn(
          "an old value a redaction kept does not open; the redaction settles without looking for it",
          { redaction: dedupeKey, error },
        ),
    );
    if (read !== null) opened.push({ category: categoryOf(sealed), ...read });
  }
  return opened;
};

type Naming = Pick<RedactedEvent, "fields" | "schemaVersion" | "current">;

// Of an event an instance not yet upgraded wrote in an older shape, the fields of its current shape
// that hold an old value: the names a redaction reaches them by as an export gives them, whichever
// shape it finds the event in, with the schema version of that shape.
const currentHolding = (
  aggregates: AggregatesRuntime,
  event: StoredEvent,
  opened: Readonly<Record<string, unknown>>,
  equal: (value: unknown) => boolean,
): Naming => {
  const current = olderShapeOf({ event, aggregates })?.shapesOf(opened)?.at(-1);
  const runtime = shapeRuntimeOf({ aggregates, event });
  if (!isRecord(current) || runtime === null) return { fields: [] };
  return {
    fields: Object.keys(current).filter((field) => equal(current[field])),
    schemaVersion: runtime.schemaVersion,
  };
};

// The stored fields that hold an old value, where no field of the current shape holds it as it is,
// as an upcast that trims or lowercases it leaves it: named as stored, for code before the change,
// and as the current shape names what they give beside, for the walk writes the event so.
const storedHolding = (
  aggregates: AggregatesRuntime,
  event: StoredEvent,
  opened: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): Naming => {
  const current = currentNamingOf({ aggregates, event, payload: opened, fields });
  return {
    fields,
    schemaVersion: event.metadata.schemaVersion,
    ...(current === null ? {} : { current }),
  };
};

// The person's events appended after the redaction whose sealed fields hold an old value: a
// command or a reaction that read it just before the redaction committed wrote it after, or an
// instance not yet upgraded wrote it in a type now retired, or of an aggregate or a process this
// code no longer has, or in an older shape. Each is reached by its envelopes, whatever its type
// marks.
const writtenSince = async (
  redactions: Redactions,
  keys: PersonalKeys,
  payload: RedactionScrubPayload,
  equal: (value: unknown) => boolean,
  batchSize: number,
): Promise<readonly RedactedEvent[]> => {
  const { storage, aggregates } = redactions;
  const found: RedactedEvent[] = [];
  const keyOf = sealedKeys(keys);
  for (let after = payload.position; ; ) {
    const batch = await storage.eventStore.readByPerson({
      person: payload.personId,
      afterPosition: after,
      limit: batchSize,
    });
    for (const event of batch) {
      const holder = holderOf(event);
      if (holder === null) continue;
      const places = eventPlaces(aggregates, event);
      const opened: Record<string, unknown> = { ...holder };
      const holding: string[] = [];
      for (const field of Object.keys(holder)) {
        const stored = holder[field];
        if (!isSealed(stored)) continue;
        const read = await unlessElsewhere(
          openCopy({ sealed: stored, at: places(field), keyOf }),
          (error) =>
            redactions.logger.warn(
              "an event holds a sealed value that does not open there; the redaction leaves it as stored",
              { eventId: event.id, field, error },
            ),
        );
        opened[field] = read?.value ?? null;
        if (read !== null && equal(read.value)) holding.push(field);
      }
      const current = currentHolding(aggregates, event, opened, equal);
      const named =
        current.fields.length > 0 ? current : storedHolding(aggregates, event, opened, holding);
      if (named.fields.length > 0) {
        found.push({
          id: event.id,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          type: event.type,
          ...named,
        });
      }
    }
    const last = batch.at(-1);
    if (last === undefined || batch.length < batchSize) return found;
    after = last.position;
  }
};

// Settles a redaction's scrub entry once every read model passed its `PersonalDataRedacted`: what
// work running when it committed wrote of the old values after it is made unreadable too, the
// events with another redaction, the scheduled commands, dead letters and subscribers' last
// failures as the redaction did, and the entry goes with the old values it kept.
export const settleRedaction: SettleRedactionFunction = async ({
  redactions,
  entry,
  batchSize,
}) => {
  const { storage, wrapping, aggregates, ids, clock, concurrencyRetries } = redactions;
  const payload = entry.command.payload as RedactionScrubPayload;
  const { personId } = payload;
  const outside = wrapping.over(storage.personalKeys);
  const values = await openValues(outside, entry, redactions.logger);
  if (values.length > 0) {
    const matcher = redactedMatcher(personId, values);
    const since = await writtenSince(redactions, outside, payload, matcher.equal, batchSize);
    // One that waits stays in the forget ledger, whose reconciliation applies it then.
    if (since.length > 0) {
      await redactIntended({
        redactions,
        personId,
        targets: since,
        identity: { id: ids.next(), timestamp: clock.now().toISOString() },
        context: entry.context,
        strict: false,
        record: true,
      });
    }
    const disposable = await createDisposableKey();
    await unwrapAhead(redactions, personId);
    const late = await transactRetrying({
      storage,
      concurrencyRetries,
      work: (transaction) =>
        scrubStores({
          transaction,
          keys: wrapping.over(transaction.personalKeys),
          aggregates,
          personId,
          matcher,
          disposable,
        }),
    });
    // No event names what goes now: the log is its only record, by ids.
    if (late.cancelledCommands.length + late.removedDeadLetters.length > 0) {
      redactions.logger.warn("work running at a redaction stored an old value; it is gone", {
        personId,
        cancelledCommands: late.cancelledCommands.map(({ commandId }) => commandId),
        removedDeadLetters: late.removedDeadLetters.map(({ id }) => id),
      });
    }
    const open = openTextWith(sealedKeys(outside));
    // The failures on the person's events, those whose delivery read their data, and those kept
    // in the clear: another person's text is theirs, sealed under their keys.
    for (const failure of await storage.subscriberFailures.list()) {
      const reads = failure.readPersons?.includes(personId) === true;
      if (failure.person !== personId && failure.person !== null && !reads) continue;
      const text = await quotingText(failureText(failure), open, matcher, personId, disposable);
      if (text !== null) {
        await storage.subscriberFailures.reseal(failure.subscriber, {
          eventId: failure.eventId,
          ...text,
        });
      }
    }
  }
};
