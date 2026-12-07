import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type PersonalKeyStore,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import {
  BOUNDA_AGGREGATE,
  type CancelledCommand,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
  type RemovedDeadLetter,
} from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { addressed } from "../recipients/addressing.ts";
import { causedBy } from "../shared/causation.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import {
  leavesIn,
  matches,
  type Needle,
  needlesOf,
  sameValueText,
} from "../shared/value-search.ts";
import { appendSystemEvent } from "../system-events.ts";
import type { StoredCategoryName } from "./categories.ts";
import {
  heldCommandFields,
  type KeyOfFunction,
  openCommandPayload,
  sealedKeys,
} from "./commands.ts";
import {
  categoryOf,
  createDisposableKey,
  isSealed,
  type PersonalKey,
  seal,
  unseal,
} from "./crypto.ts";
import { openTextWith, textPersons } from "./errors.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import { lifecycleStateOf } from "./process-state.ts";
import { redactionReach, unsealedFor } from "./redaction-targets.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import { eventMarksOf } from "./stored-marks.ts";
import type { PersonalKeys } from "./wrapped-keys.ts";

// The scheduler command type of the runtime's entry that keeps what a redaction made unreadable,
// sealed as the events held it, until every read model has written `null` over its copies and
// every one that projects an event type it reached was rebuilt from after it: the worker drives
// those rebuilds and completes the entry then. It names no person, so a `forget` leaves it to that
// end, its values unreadable once their key is gone.
export const REDACTION_SCRUB_COMMAND: "bounda.RedactionScrub" = "bounda.RedactionScrub";

export interface RedactionScrubKeyFunction {
  (eventId: string): string;
}

export const redactionScrubKey: RedactionScrubKeyFunction = (eventId) => `redaction:${eventId}`;

// The payload of that entry: the old values as the events held them, under the person's keys,
// the position of the `PersonalDataRedacted` every read model has to pass first, and the event
// types it reached, `<aggregate>.<event>`, which tell the read models to rebuild.
export interface RedactionScrubPayload {
  readonly personId: string;
  readonly position: number;
  readonly values: readonly SealedValue[];
  readonly types: readonly string[];
}

// A value a redaction made unreadable, as it read before.
export interface RedactedValue {
  readonly category: string;
  readonly value: unknown;
  // The envelope the event held, `null` for a value it held in the clear.
  readonly sealed: SealedValue | null;
}

export interface RedactWithinArgs {
  readonly transaction: StorageTransaction;
  // The transaction's keys, unwrapped.
  readonly keys: PersonalKeys;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
  readonly identity: { readonly id: string; readonly timestamp: string };
  readonly context: CausationContext;
  // The key a port goes by now, of any it had: the recipients told are addressed by it.
  readonly portOf: (port: string) => string;
  // Whether an event the store does not hold, of another type or about another person, and a
  // field it cannot reach, are refused with `ValidationError`, as a client asking for them is;
  // skipped otherwise, as a redaction applied again to a copy that predates the event is.
  readonly strict: boolean;
  // Whether a strict refusal commits its row in place of the redaction, as it does once a forget
  // ledger holds the intention; without, nothing could apply the intention, and it rolls back.
  readonly refusals: boolean;
}

export interface Redacted {
  readonly event: StoredEvent;
  readonly payload: PersonalDataRedactedPayload;
  readonly values: readonly RedactedValue[];
  // The key the values went in under, which no store keeps.
  readonly disposable: PersonalKey;
}

// The redaction the identity names is in the store already, committed by a reconciliation
// meanwhile.
export interface HeldRedaction {
  readonly held: StoredEvent;
}

// A strict redaction its transaction refused, which committed its refusal row and nothing else.
export interface RefusedRedaction {
  readonly refused: ValidationError;
}

// `null` when nothing asked for held a value a key of the person still opened, or the intention
// was refused before.
export type RedactOutcome = Redacted | HeldRedaction | RefusedRedaction | null;

export interface RedactWithinFunction {
  (args: RedactWithinArgs): Promise<RedactOutcome>;
}

interface Resealed {
  readonly event: StoredEvent;
  readonly payload: unknown;
  readonly fields: readonly string[];
}

// Why the event the target names cannot be redacted for the person, `null` when it can.
const unreachable = (
  event: StoredEvent | null,
  target: RedactedEvent,
  personId: string,
): string | null => {
  if (event === null) return "the store holds no such event";
  if (event.type !== target.type) return `it is a ${event.type}, not a ${target.type}`;
  return event.person === personId ? null : `it does not name the person ${personId}`;
};

const refusal = (target: RedactedEvent, why: string): ValidationError =>
  new ValidationError(`redact cannot reach the event ${target.id}: ${why}`, [
    { path: ["events"], message: why },
  ]);

// Throws the refusal for the first field the target names that the event holds neither sealed for
// the person nor in the clear where `marks` mark it.
const checkFields = (
  holder: Readonly<Record<string, unknown>>,
  marks: PersonalMarks | null,
  target: RedactedEvent,
  personId: string,
): void => {
  for (const field of target.fields) {
    const unsealed = unsealedFor(holder, field, personId);
    const marked =
      holder[field] !== undefined &&
      !isSealed(holder[field]) &&
      marks?.fields.includes(field) === true;
    if (unsealed !== null && !marked) throw refusal(target, unsealed);
  }
};

interface ReachedTarget {
  readonly event: StoredEvent;
  // `null` where nothing marks the event: a retired type no set the store recorded marks.
  readonly marks: PersonalMarks | null;
  // The payload, or, for a process's lifecycle event, the state it carries.
  readonly holder: Readonly<Record<string, unknown>>;
  readonly lifecycle: boolean;
}

interface ReachTargetArgs {
  readonly eventStore: Pick<EventStore, "readOne">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly target: RedactedEvent;
  readonly strict: boolean;
}

// The target's event with what its marks make personal, `null` for one a redaction leaves: one the
// store does not hold, of another type or person, or that holds nothing. `strict` refuses those,
// and a field `checkFields` refuses.
const reachTarget = async ({
  eventStore,
  aggregates,
  processes,
  personId,
  target,
  strict,
}: ReachTargetArgs): Promise<ReachedTarget | null> => {
  const event = await eventStore.readOne({
    aggregateType: target.aggregateType,
    aggregateId: target.aggregateId,
    eventId: target.id,
  });
  const why = unreachable(event, target, personId);
  if (why !== null && strict) throw refusal(target, why);
  if (why !== null || event === null) return null;
  // A retired type, which no schema marks, is marked by the sets the store recorded for it.
  const marks =
    redactionReach({ aggregates, processes, aggregateType: event.aggregateType, type: event.type })
      ?.marks ?? eventMarksOf({ aggregates, event });
  const lifecycle = processOfStream(event.aggregateType) !== null;
  const holder = lifecycle ? lifecycleStateOf(event.payload) : event.payload;
  if (strict) checkFields(isRecord(holder) ? holder : {}, marks, target, personId);
  if (!isRecord(holder)) return null;
  return { event, marks, holder, lifecycle };
};

export interface CheckReachableArgs {
  // The store as written, which holds the envelopes and the marks recorded.
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
}

export interface CheckReachableFunction {
  (args: CheckReachableArgs): Promise<void>;
}

// Throws `ValidationError` for the first target `redactWithin` would refuse, before anything is
// recorded: a redaction refused here never reaches the ledger, whose reconciliation would apply it.
// Each field is reached sealed for the person, or held in the clear where the type marks it now
// or, for a retired type, where a set the store recorded marks it. A store whose marks no longer
// settle a retired type refuses it as the start does. `redactWithin`, strict, checks it all again
// by what its transaction reads, so marks that changed in between refuse it there, once its
// intention is in the ledger: `redactIntended` withdraws it there before the refusal is told.
export const checkReachable: CheckReachableFunction = async ({
  eventStore,
  aggregates: started,
  processes,
  personId,
  targets,
}) => {
  const aggregates = await withFreshMarks({ eventStore, aggregates: started });
  for (const target of targets) {
    await reachTarget({ eventStore, aggregates, processes, personId, target, strict: true });
  }
};

type SealableField<K> =
  | {
      readonly field: string;
      readonly clear: unknown;
      readonly category: string;
      readonly sealed: null;
    }
  | { readonly field: string; readonly sealed: SealedValue; readonly key: K };

// The fields of the target that hold a value a redaction makes unreadable: one sealed for the
// person under a key `keyOf` finds, or one the marks name held in the clear. A field the type no
// longer marks, or a retired type's no recorded set marks, is reached by its envelope alone, as a
// ledger's entry recorded while it was marked asks after a restore; one in the clear is left alone.
const sealableFields = async <K>(
  { marks, holder }: ReachedTarget,
  target: RedactedEvent,
  personId: string,
  keyOf: (fingerprint: string) => Promise<K | null>,
): Promise<readonly SealableField<K>[]> => {
  const found: SealableField<K>[] = [];
  for (const field of target.fields) {
    const stored = holder[field];
    if (stored === undefined || stored === null) continue;
    if (!isSealed(stored)) {
      if (marks?.fields.includes(field) === true) {
        found.push({ field, clear: stored, category: fieldCategory(marks, field), sealed: null });
      }
      continue;
    }
    if (stored.$personal.person !== personId) continue;
    const key = await keyOf(stored.$personal.key);
    if (key !== null) found.push({ field, sealed: stored, key });
  }
  return found;
};

export interface RedactionSealsArgs {
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types">;
  // The store as written: a key it finds is one the person's keys open.
  readonly keys: Pick<PersonalKeyStore, "find">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
}

export interface RedactionSealsFunction {
  (args: RedactionSealsArgs): Promise<boolean>;
}

// Whether `redactWithin` applying the redaction again would make a field unreadable, without
// opening a key: what decides whether a redaction's intention still applies.
export const redactionSeals: RedactionSealsFunction = async ({
  keys,
  personId,
  targets,
  ...rest
}) => {
  const aggregates = await withFreshMarks(rest);
  for (const target of targets) {
    const reached = await reachTarget({ ...rest, aggregates, personId, target, strict: false });
    if (reached === null) continue;
    const fields = await sealableFields(reached, target, personId, (fingerprint) =>
      keys.find(personId, fingerprint),
    );
    if (fields.length > 0) return true;
  }
  return false;
};

// Seals under `disposable`, in place of the holder, every field `sealableFields` finds; what they
// held goes to `values`.
const redactFields = async (
  args: RedactWithinArgs,
  target: RedactedEvent,
  reached: ReachedTarget,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<{ readonly holder: Record<string, unknown>; readonly fields: readonly string[] }> => {
  const { personId, keys } = args;
  const resealed: Record<string, unknown> = { ...reached.holder };
  const fields: string[] = [];
  const sealable = await sealableFields(reached, target, personId, (fingerprint) =>
    keys.opened(personId, fingerprint),
  );
  for (const found of sealable) {
    const redacted: RedactedValue =
      found.sealed === null
        ? { category: found.category, value: found.clear, sealed: null }
        : {
            category: categoryOf(found.sealed),
            value: await unseal({ key: found.key, sealed: found.sealed }),
            sealed: found.sealed,
          };
    resealed[found.field] = await seal({
      key: disposable,
      person: personId,
      category: redacted.category,
      value: redacted.value,
      redacted: true,
    });
    values.push(redacted);
    fields.push(found.field);
  }
  return { holder: resealed, fields };
};

const resealEvent = async (
  args: RedactWithinArgs,
  target: RedactedEvent,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<Resealed | null> => {
  const reached = await reachTarget({
    eventStore: args.transaction.eventStore,
    aggregates: args.aggregates,
    processes: args.processes,
    personId: args.personId,
    target,
    strict: args.strict,
  });
  if (reached === null) return null;
  const done = await redactFields(args, target, reached, disposable, values);
  if (done.fields.length === 0) return null;
  const { event, lifecycle } = reached;
  return {
    event,
    payload: lifecycle ? { ...(event.payload as object), state: done.holder } : done.holder,
    fields: done.fields,
  };
};

export interface RedactedMatcher {
  // Whether a value equals one redacted, as JSON keeps it.
  equal(value: unknown): boolean;
  // Whether a value equals one redacted or holds one somewhere in its text, as `expectRedacted`
  // finds a value: what was derived from an old value, as a greeting quoting it, goes with it.
  holds(value: unknown): boolean;
  // Whether a text holds one, the same way.
  quotedIn(text: string): boolean;
}

export interface RedactedMatcherFunction {
  (personId: string, values: readonly RedactedValue[]): RedactedMatcher;
}

export const redactedMatcher: RedactedMatcherFunction = (personId, values) => {
  const texts = new Set(values.map(({ value }) => sameValueText(value)));
  const needles: readonly Needle[] = needlesOf({
    values: values.map(({ value }) => value),
    personId,
  });
  const found = (value: unknown): boolean =>
    leavesIn(value).some((leaf) => needles.some((needle) => matches(needle, leaf)));
  return {
    equal: (value) => texts.has(sameValueText(value)),
    holds: (value) => texts.has(sameValueText(value)) || found(value),
    quotedIn: found,
  };
};

const holdsRedacted = (
  payload: unknown,
  fields: readonly string[],
  matcher: RedactedMatcher,
): boolean =>
  isRecord(payload) &&
  fields.some((field) => payload[field] !== undefined && matcher.holds(payload[field]));

export interface ScrubStoresArgs {
  readonly transaction: Pick<StorageTransaction, "scheduler" | "deadLetterStore">;
  readonly keys: PersonalKeys;
  readonly aggregates: AggregatesRuntime;
  readonly personId: string;
  readonly matcher: RedactedMatcher;
  readonly disposable: PersonalKey;
}

export interface ScrubbedStores {
  readonly cancelledCommands: readonly CancelledCommand[];
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
}

export interface ScrubStoresFunction {
  (args: ScrubStoresArgs): Promise<ScrubbedStores>;
}

// The fields of a stored payload that hold the person's data, opened.
const heldOpened = async (
  { keys, aggregates, personId }: ScrubStoresArgs,
  keyOf: KeyOfFunction,
  type: string,
  stored: unknown,
): Promise<{ readonly payload: unknown; readonly fields: readonly string[] }> => {
  const { payload, envelopes } = await openCommandPayload({ payload: stored, keys, keyOf });
  const marks = aggregates.commandsByType[type]?.command.personal ?? null;
  return { payload, fields: heldCommandFields({ marks, payload, envelopes, person: personId }) };
};

// The scheduled commands whose fields of the person hold a redacted value are cancelled: a command
// acting on a value its person said is wrong is what the redaction stops.
const cancelHolding = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
): Promise<readonly CancelledCommand[]> => {
  const { transaction, personId, matcher } = args;
  const cancelled: CancelledCommand[] = [];
  for (const entry of await transaction.scheduler.listByPerson({ person: personId })) {
    const { payload, fields } = await heldOpened(
      args,
      keyOf,
      entry.command.type,
      entry.command.payload,
    );
    if (!holdsRedacted(payload, fields, matcher)) continue;
    await transaction.scheduler.cancel(entry.dedupeKey);
    cancelled.push({
      commandId: scheduledCommandId(entry.dedupeKey) ?? entry.dedupeKey,
      type: entry.command.type,
    });
  }
  return cancelled;
};

// A letter's error text quoting a redacted value is sealed under a key no one keeps, as a
// forgetting leaves it; a scheduled command's letter whose payload holds one goes, as its command
// would.
const sealLetters = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
): Promise<readonly RemovedDeadLetter[]> => {
  const { transaction, personId, matcher, disposable } = args;
  const open = openTextWith(keyOf);
  const removed: RemovedDeadLetter[] = [];
  for (const letter of await transaction.deadLetterStore.listByPerson({ person: personId })) {
    if (letter.kind === "scheduled") {
      const { payload, fields } = await heldOpened(args, keyOf, letter.handler, letter.payload);
      if (holdsRedacted(payload, fields, matcher)) {
        await transaction.deadLetterStore.remove(letter.id);
        removed.push({ id: letter.id, commandType: letter.handler });
        continue;
      }
    }
    const text = await quotingText(letter, open, matcher, personId, disposable);
    if (text === null) continue;
    await transaction.deadLetterStore.reseal(letter.id, {
      person: letter.person,
      ...(letter.statePerson === undefined ? {} : { statePerson: letter.statePerson }),
      ...(letter.readPersons === undefined ? {} : { readPersons: letter.readPersons }),
      ...text,
      ...(letter.payload === undefined ? {} : { payload: letter.payload }),
      ...(letter.persons === undefined ? {} : { persons: letter.persons }),
    });
  }
  return removed;
};

// What the person's scheduled commands and dead letters hold of the values redacted: a command
// whose payload holds one is cancelled and a scheduled command's letter is removed, as a
// forgetting cancels and removes them, and a letter whose error text quotes one has its text
// sealed for good.
export const scrubStores: ScrubStoresFunction = async (args) => {
  const keyOf = sealedKeys(args.keys);
  return {
    cancelledCommands: await cancelHolding(args, keyOf),
    removedDeadLetters: await sealLetters(args, keyOf),
  };
};

export interface ScrubKeyHoldersArgs {
  // The stores as written, read before the transaction that scrubs them.
  readonly storage: Pick<Storage, "scheduler" | "deadLetterStore">;
  readonly personId: string;
}

export interface ScrubKeyHoldersFunction {
  (args: ScrubKeyHoldersArgs): Promise<readonly string[]>;
}

const envelopePersons = (payload: unknown): readonly string[] =>
  isRecord(payload)
    ? Object.values(payload)
        .filter(isSealed)
        .map(({ $personal }) => $personal.person)
    : [];

// Everyone `scrubStores` opens a key of: the person, and whoever else the payloads of their
// scheduled commands and dead letters, and the error texts of those letters, are sealed under.
export const scrubKeyHolders: ScrubKeyHoldersFunction = async ({ storage, personId }) => {
  const commands = await storage.scheduler.listByPerson({ person: personId });
  const letters = await storage.deadLetterStore.listByPerson({ person: personId });
  return [
    ...new Set([
      personId,
      ...commands.flatMap(({ command }) => envelopePersons(command.payload)),
      ...letters.flatMap((letter) => [...textPersons(letter), ...envelopePersons(letter.payload)]),
    ]),
  ];
};

export interface ErrorText {
  readonly errorMessage: string | SealedValue;
  readonly errorStack?: string | SealedValue;
}

export interface QuotingTextFunction {
  (
    stored: ErrorText,
    open: (value: string | SealedValue) => Promise<string | null>,
    matcher: RedactedMatcher,
    personId: string,
    disposable: PersonalKey,
  ): Promise<ErrorText | null>;
}

// An error's text sealed for good when its message or its stack, as opened, quotes a redacted
// value; `null` when neither does.
export const quotingText: QuotingTextFunction = async (
  { errorMessage, errorStack },
  open,
  matcher,
  personId,
  disposable,
) => {
  const message = await open(errorMessage);
  const stack = errorStack === undefined ? null : await open(errorStack);
  if (![message, stack].some((text) => text !== null && matcher.quotedIn(text))) return null;
  const sealed = (text: string | null) =>
    seal({
      key: disposable,
      person: personId,
      category: DEFAULT_PERSONAL_CATEGORY,
      value: text,
      redacted: true,
    });
  return {
    errorMessage: await sealed(message),
    ...(errorStack === undefined ? {} : { errorStack: await sealed(stack) }),
  };
};

// What the read models open to write over: each old value as the event held it, and one it held
// in the clear sealed under the person's key in force of its category, which any copy of it in a
// read model is under; none when they hold none, so no read model holds it readable.
const scrubbed = async (
  keys: PersonalKeys,
  personId: string,
  values: readonly RedactedValue[],
): Promise<readonly SealedValue[]> => {
  const sealed: SealedValue[] = [];
  for (const { category, value, sealed: envelope } of values) {
    if (envelope !== null) {
      sealed.push(envelope);
      continue;
    }
    const key = await keys.held(personId, category);
    if (key !== null) sealed.push(await seal({ key, person: personId, category, value }));
  }
  return sealed;
};

// Seals for good, in place, the fields the targets name that hold a value the person's keys still
// open, each under a key made for the redaction and let go at once, and appends
// `PersonalDataRedacted` with the identity given. In the same transaction the snapshots of those
// streams go and the person's remembered answers are erased, the scheduled commands and dead
// letters whose payload holds an old value go, the letters whose text quotes one are sealed for
// good, and the old values wait, as the events held them, for the read models to write over their
// copies.
export const redactWithin: RedactWithinFunction = async (args) => {
  const { transaction, ids, clock, personId, identity, context, targets, portOf } = args;
  const applied = await transaction.eventStore.readOne({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    eventId: identity.id,
  });
  if (applied !== null) return { held: applied };
  if ((await transaction.checkpointStore.get(refusalRowOf(identity.id))) > 0) return null;
  // A retired type's values are redacted as the marks the store holds say, read in the transaction
  // that writes, which runs one at a time with the one a walk records its sets sealed in.
  const fresh = {
    ...args,
    aggregates: await withFreshMarks({
      eventStore: transaction.eventStore,
      aggregates: args.aggregates,
    }),
  };
  const disposable = await createDisposableKey();
  const values: RedactedValue[] = [];
  const resealed: Resealed[] = [];
  const events: RedactedEvent[] = [];
  // Every target is reached before anything is written, so a refusal commits its row alone.
  try {
    for (const target of targets) {
      const done = await resealEvent(fresh, target, disposable, values);
      if (done === null) continue;
      resealed.push(done);
      events.push({ ...target, fields: done.fields });
    }
  } catch (error) {
    if (!(args.strict && args.refusals && error instanceof ValidationError)) throw error;
    await transaction.checkpointStore.set(
      refusalRowOf(identity.id),
      Date.parse(identity.timestamp),
    );
    return { refused: error };
  }
  if (resealed.length === 0) return null;
  await transaction.eventStore.reseal(
    resealed.map(({ event, payload }) => ({
      position: event.position,
      payload,
      person: event.person,
    })),
  );
  // A snapshot folded from the old value would hand it to the next command.
  const streams = new Set<string>();
  for (const { event } of resealed) {
    const stream = JSON.stringify([event.aggregateType, event.aggregateId]);
    if (processOfStream(event.aggregateType) !== null || streams.has(stream)) continue;
    streams.add(stream);
    await transaction.snapshotStore.remove({
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
    });
  }
  await transaction.idempotencyStore.forget(personId, []);
  const { cancelledCommands, removedDeadLetters } = await scrubStores({
    transaction,
    keys: args.keys,
    aggregates: args.aggregates,
    personId,
    matcher: redactedMatcher(personId, values),
    disposable,
  });
  const payload: PersonalDataRedactedPayload = {
    personId,
    events,
    categories: [...new Set(values.map(({ category }) => category))].sort() as StoredCategoryName[],
    cancelledCommands,
    removedDeadLetters,
  };
  const event = await appendSystemEvent({
    eventStore: transaction.eventStore,
    categories: transaction.personalKeys,
    ids,
    clock,
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    type: PERSONAL_DATA_REDACTED_EVENT,
    payload: await addressed(transaction, { type: PERSONAL_DATA_REDACTED_EVENT, payload }, portOf),
    context,
    person: personId,
    identity,
  });
  await transaction.scheduler.schedule({
    dedupeKey: redactionScrubKey(event.id),
    command: {
      type: REDACTION_SCRUB_COMMAND,
      aggregateId: personId,
      payload: {
        personId,
        position: event.position,
        values: await scrubbed(args.keys, personId, values),
        types: [
          ...new Set(
            events.map(({ aggregateType, type }) => qualifiedEventType(aggregateType, type)),
          ),
        ],
      } satisfies RedactionScrubPayload,
    },
    executeAt: new Date(event.timestamp),
    scheduledAt: new Date(event.timestamp),
    context: causedBy(event),
  });
  return { event, payload, values, disposable };
};
