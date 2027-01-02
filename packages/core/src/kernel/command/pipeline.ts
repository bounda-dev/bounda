import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { AppendResult, EventStore, PendingEvent } from "../../adapter/storage/event-store.ts";
import type {
  DispatchOutcome,
  PutIdempotencyRecordArgs,
} from "../../adapter/storage/idempotency-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { Scheduler } from "../../adapter/storage/scheduler.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  type Command,
  type CommandRejection,
  type DispatchOptions,
  type DispatchResult,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  type RejectedDispatch,
  type ScheduledDispatch,
  type StoredDispatch,
} from "../../contracts/command.ts";
import { type DurationInput, parseDuration } from "../../contracts/duration.ts";
import {
  BoundaError,
  ChainDepthExceededError,
  ConcurrencyError,
  ConfigurationError,
  CreationOrderError,
  DomainError,
  IdempotencyKeyConflictError,
  IdempotencyKeyTakenError,
  IdempotentAnswerErasedError,
  NotFoundError,
  rejectionOf,
  ValidationError,
} from "../../contracts/errors.ts";
import type { NewEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import { RESTRICTION_BASES, type RestrictionBasis } from "../../modules/personal-data.ts";
import { outcomeUnderCurrentNames } from "../aggregate/lineage.ts";
import {
  type AggregateLoader,
  type LoadedAggregate,
  loadAttributes,
} from "../aggregate/load-aggregate.ts";
import type { AggregateRuntime, AggregatesRuntime, CommandRuntime } from "../aggregate/runtime.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { type RecordAccess, recorded } from "../personal-data/access.ts";
import { openAnswer, sealAnswer } from "../personal-data/answers.ts";
import type { AtRestSealer } from "../personal-data/at-rest.ts";
import { type SealedPayload, sealCommandPayload } from "../personal-data/commands.ts";
import { createEarlierAnswers, type EarlierAnswers } from "../personal-data/earlier-answers.ts";
import { hidingRetained } from "../personal-data/event-store.ts";
import type { MovedValue } from "../personal-data/moved-values.ts";
import { personOfCommand } from "../personal-data/persons.ts";
import {
  decidedOn,
  headBefore,
  RedactedSinceReadError,
  refuseRedactedStates,
  type StateRead,
  stateReadOf,
} from "../personal-data/redacted-states.ts";
import { refuseRestricted, refuseRestrictedRead } from "../personal-data/refusal.ts";
import { readReturned } from "../personal-data/returned.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { bindPorts } from "../ports/bind.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { Disclosures } from "../recipients/gate.ts";
import { openedOf, PersonalDataChangedError } from "../recipients/gate.ts";
import { actedBy } from "../shared/causation.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { withTimeout } from "../shared/timeout.ts";
import { withPorts } from "../shared/with-ports.ts";
import { concernsSomeone, type ReadStands, type WorkVouch } from "../shared/work-vouch.ts";
import {
  ATTRIBUTES,
  actorAttribute,
  METRICS,
  meter,
  SPAN_EVENTS,
  type TracerFunction,
  traced,
} from "../telemetry.ts";
import type { UnitStores } from "../unit-of-work/unit-of-work.ts";
import { fingerprintOf } from "./fingerprint.ts";
import { validatePayload } from "./validate.ts";

// What a run that has to be decided again answers in place of its events.
const retried: unique symbol = Symbol("retried");

export interface DispatchArgs {
  readonly type: string;
  readonly payload: unknown;
  readonly options?: DispatchOptions;
  readonly context?: CausationContext;
  /**
   * Who acts, for a command from outside the runtime; a reaction's actor travels in `context`.
   */
  readonly actor?: string | undefined;
  /**
   * Used instead of a new id: the one a scheduled command was given when scheduled, kept across the
   * worker's retries, or the one a reaction derives, so a retried reaction dispatches the same
   * command.
   */
  readonly commandId?: string | undefined;
  /**
   * Aborted when the reaction that dispatches the command is abandoned, so the command stops too.
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * The persons whose sealed data the payload came with opened, as a stored command's does: a
   * restriction covers them as it covers what the command loads.
   */
  readonly opened?: readonly KeyedPerson[] | undefined;
  /**
   * What of that payload sat in fields that moved to another category, which the events the command
   * writes it into, or the command stored for later, are sealed with.
   */
  readonly moved?: readonly MovedValue[] | undefined;
}

/**
 * A command the runtime dispatches on its own, for a reaction, the scheduler or a dead-letter
 * retry, where nobody waits for its rejection.
 */
export interface UnattendedDispatchArgs extends DispatchArgs {
  /**
   * The unit of work to load from and write to instead of the storage's own, which holds the
   * command's events and schedule until it commits.
   */
  readonly within: UnitStores;
}

export interface CommandPipeline {
  /**
   * Throws a rejection, as the `DomainError` its handler's `reject` made, to the caller.
   */
  dispatch(args: DispatchArgs): Promise<DispatchResult>;
  /**
   * Resolves with a rejection, logged at once and reported to `onRejection` once `within`
   * commits, so an attempt that is retried reports it only from the run that counts.
   */
  dispatchUnattended(args: UnattendedDispatchArgs): Promise<DispatchResult | RejectedDispatch>;
}

export interface CreateCommandPipelineArgs {
  readonly aggregates: AggregatesRuntime;
  readonly loader: AggregateLoader;
  readonly storage: AppStorage;
  readonly config: ResolvedConfig;
  readonly tracer: TracerFunction;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  /**
   * Records a dispatch that processed restricted data on its `processRestricted` basis.
   */
  readonly recordAccess: RecordAccess;
  /**
   * Told of every rejection of an unattended dispatch whose unit of work commits.
   */
  readonly onRejection?: (rejection: CommandRejection) => void;
  /**
   * What the handlers' calls to a port that tells a recipient record; the ports as they are
   * without it.
   */
  readonly disclosures?: Disclosures | undefined;
  /**
   * What the handlers' calls to a port return of whom; the ports as they are without it.
   */
  readonly returns?: PortReturns | undefined;
  /**
   * The fingerprint of the app's marks, as `marksFingerprint` names them: a remembered answer is
   * sealed under them, and one sealed under others is erased.
   */
  readonly marks: string | null;
  /**
   * What files the answers kept by the caller's key itself under its HMAC before a lookup misses;
   * one of the pipeline's own when left out.
   */
  readonly earlierAnswers?: EarlierAnswers;
  /**
   * What a command read, checked before its handler takes it or its remembered answer is given; not
   * without it.
   */
  readonly vouch?: WorkVouch | undefined;
}

export interface CreateCommandPipelineFunction {
  (args: CreateCommandPipelineArgs): CommandPipeline;
}

const SCHEDULED_COMMAND_PREFIX = "command:";

export interface ScheduledCommandKeyFunction {
  (commandId: string): string;
}

/**
 * The scheduler's dedupe key for a scheduled command.
 */
export const scheduledCommandKey: ScheduledCommandKeyFunction = (commandId) =>
  `${SCHEDULED_COMMAND_PREFIX}${commandId}`;

export interface ScheduledCommandIdFunction {
  (dedupeKey: string): string | undefined;
}

/**
 * The id a scheduled command was scheduled with; `undefined` for a key that is not a command's.
 */
export const scheduledCommandId: ScheduledCommandIdFunction = (dedupeKey) =>
  dedupeKey.startsWith(SCHEDULED_COMMAND_PREFIX)
    ? dedupeKey.slice(SCHEDULED_COMMAND_PREFIX.length)
    : undefined;

const RETRY_RESTRICTED_PREFIX = "retry-restricted:";

/**
 * The scheduler command type of the runtime's entry that retries the dead letters a person's
 * restriction caused, once `unrestrict` lifts it. Not a user command: the worker runs it itself.
 */
export const RETRY_RESTRICTED_COMMAND: "bounda.RetryRestricted" = "bounda.RetryRestricted";

export interface RetryRestrictedKeyFunction {
  (personId: string): string;
}

/**
 * The scheduler's dedupe key of that entry, one per person: lifting twice schedules one run.
 */
export const retryRestrictedKey: RetryRestrictedKeyFunction = (personId) =>
  `${RETRY_RESTRICTED_PREFIX}${personId}`;

type DispatchStores = Pick<
  StorageTransaction,
  "eventStore" | "scheduler" | "idempotencyStore" | "persons"
>;

interface Idempotency {
  readonly key: string;
  // What the store files the key under: its HMAC, or the key itself in an app without keys.
  readonly filed: string;
  // Where it may be filed already: `filed`, then under the database's previous key while a reseal
  // keeps it, so an answer remembered before the reseal is still found.
  readonly filings: readonly string[];
  readonly fingerprint: string;
}

const checkIdempotencyKey = (type: string, key: unknown): string => {
  if (typeof key === "string" && key.length > 0 && key.length <= MAX_IDEMPOTENCY_KEY_LENGTH) {
    return key;
  }
  throw new ValidationError(`Command "${type}" has an invalid idempotency key`, [
    {
      path: ["idempotencyKey"],
      message: `Expected a string of 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    },
  ]);
};

const storedDispatch = (
  aggregate: AggregateRuntime,
  aggregateId: string,
  appended: AppendResult,
): StoredDispatch => ({
  scheduled: false,
  aggregateType: aggregate.name,
  aggregateId,
  version: appended.version,
  eventIds: appended.events.map((event) => event.id),
  eventTypes: appended.events.map((event) => event.type),
  position: appended.events.at(-1)?.position ?? 0,
});

const resolveAggregateId = (aggregate: AggregateRuntime, payload: unknown): string => {
  const record = payload as Record<string, unknown>;
  const value = record[aggregate.aggregateIdField] ?? record.id;
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`Command for "${aggregate.name}" has no aggregate id`, [
      { path: [aggregate.aggregateIdField], message: "Expected a non-empty string" },
    ]);
  }
  return value;
};

const asStored = (payload: unknown): unknown =>
  payload === undefined ? payload : JSON.parse(JSON.stringify(payload));

// Checked before anything runs; a delayed command would carry the basis past the moment it was
// given for.
const restrictionBasisOf = (
  type: string,
  options: DispatchOptions,
): RestrictionBasis | undefined => {
  const basis = options.processRestricted;
  if (basis === undefined) return undefined;
  if (!RESTRICTION_BASES.includes(basis)) {
    throw new ValidationError(`command ${type} names a basis restricted data is not processed on`, [
      {
        path: ["processRestricted"],
        message: `Expected one of ${RESTRICTION_BASES.map((name) => JSON.stringify(name)).join(", ")}`,
      },
    ]);
  }
  if (options.delay !== undefined) {
    throw new ValidationError(`command ${type} is scheduled with processRestricted`, [
      {
        path: ["processRestricted"],
        message: "A basis holds when it is given; dispatch the command then, without delay",
      },
    ]);
  }
  return basis;
};

const toPendingEvents = (
  aggregate: AggregateRuntime,
  command: Command,
  produced: readonly NewEvent[],
  baseVersion: number,
  ids: IdGenerator,
  timestamp: string,
): PendingEvent[] =>
  produced.map((event, index) => {
    const runtime = aggregate.eventsByType[event.type];
    if (runtime === undefined) {
      throw new ConfigurationError(
        `Command "${command.type}" returned event "${event.type}", which "${aggregate.name}" does not define`,
      );
    }
    return {
      id: ids.next(),
      aggregateType: aggregate.name,
      aggregateId: command.aggregateId,
      version: baseVersion + index + 1,
      type: event.type,
      payload: validatePayload({
        schema: runtime.schema,
        payload: event.payload,
        subject: `event ${event.type}`,
      }),
      timestamp,
      metadata: {
        correlationId: command.metadata.correlationId,
        causationId: command.metadata.causationId,
        commandId: command.metadata.commandId,
        ...actedBy(command.metadata.actor),
        ...(command.metadata.restrictionBasis === undefined
          ? {}
          : { restrictionBasis: command.metadata.restrictionBasis }),
        depth: command.metadata.depth,
        schemaVersion: runtime.schemaVersion,
        system: false,
      },
      person: null,
    };
  });

// What makes the state types true: `evolve` only ever runs on an aggregate `begin` opened.
const checkCreationOrder = (
  aggregate: AggregateRuntime,
  command: Command,
  created: boolean,
  events: readonly PendingEvent[],
): void => {
  if (!aggregate.opensWithBegin) return;
  let exists = created;
  for (const event of events) {
    const runtime = aggregate.eventsByType[event.type];
    if (!exists && runtime?.begin === null) {
      throw runtimeText(
        new CreationOrderError(
          `Command "${command.type}" returned "${event.type}" for ${aggregate.name} ${command.aggregateId}, which does not exist yet: it must start with an event that exports begin`,
        ),
      );
    }
    if (exists && runtime?.evolve === null) {
      throw runtimeText(
        new CreationOrderError(
          `Command "${command.type}" returned "${event.type}" for ${aggregate.name} ${command.aggregateId}, which exists already: "${event.type}" only exports begin`,
        ),
      );
    }
    exists = true;
  }
};

// The handler has decided by the time it calls `reject`: a `rejections` that throws, or that does
// not declare the code, costs the rejection its message, never the rejection itself.
const declaredMessage = (
  rejections: NonNullable<CommandRuntime["rejections"]>,
  command: Command,
  state: object,
  code: string,
  logger: Logger,
): string => {
  const fields = { type: command.type, rejected: code };
  let message: unknown;
  try {
    // `Object` so a module that returns no object, as plain JS can, finds no message either.
    const messages: Readonly<Record<string, unknown>> = Object(rejections({ command, state }));
    message = Object.hasOwn(messages, code) ? messages[code] : undefined;
  } catch (error) {
    logger.warn("command rejections threw; the rejection takes its code as message", {
      ...fields,
      error,
    });
    return code;
  }
  if (typeof message === "string") return message;
  logger.warn(
    "command rejected with a code its rejections do not declare; the code is its message",
    fields,
  );
  return code;
};

// A DomainError the handler did not make with `reject` is wrapped, so a caller of `app.commands`
// never takes another command's rejection for this one's. Terminal, as the DomainError it wraps.
class ForeignRejectionError extends BoundaError {
  constructor(command: Command, rejection: DomainError) {
    super(
      "FOREIGN_REJECTION",
      `Command ${command.type} failed on rejection ${rejection.rejected}, which its handler did not make with reject: ${rejection.message}`,
      { cause: rejection },
    );
  }
}

// Only a command that declares `rejections` gets `reject`, as its handler's arguments say. What it
// makes goes in `issued`: a DomainError from anywhere else, such as another app's command, is a
// failure of this one, not a rejection it declared.
const rejectOf = (
  runtime: CommandRuntime,
  command: Command,
  state: object,
  issued: WeakSet<DomainError>,
  logger: Logger,
): { readonly reject?: (code: string, message?: string) => DomainError } => {
  const { rejections } = runtime;
  if (rejections === null) return {};
  return {
    reject: (code, message) => {
      const error = new DomainError(
        rejectionOf(code, message ?? declaredMessage(rejections, command, state, code, logger)),
      );
      issued.add(error);
      return error;
    },
  };
};

/**
 * Commands with `delay` are scheduled with the payload as the caller passed it, in the JSON form
 * every scheduler stores, its personal fields sealed. Validating that form here only rejects early
 * what would fail when the command runs, such as a date JSON turns into a string; the validation
 * whose result the handler sees happens then, so a transform does not apply twice.
 */
export const createCommandPipeline: CreateCommandPipelineFunction = ({
  aggregates,
  loader,
  storage,
  config,
  tracer,
  ids,
  clock,
  logger,
  recordAccess,
  onRejection,
  disclosures,
  returns,
  marks,
  earlierAnswers = createEarlierAnswers({ storage, atRest: storage.atRest, clock }),
  vouch,
}) => {
  // Only streams written before `begin` existed land here, so the set stays small.
  const warnedOpenings = new Set<string>();
  // Whose personal data a rejection's state held, whose keys its answer is sealed under too, and
  // when it was read.
  const rejectedOn = new WeakMap<
    DomainError,
    { readonly persons: readonly KeyedPerson[]; readonly read: StateRead | null }
  >();
  const execute = async (
    aggregate: AggregateRuntime,
    runtime: CommandRuntime,
    command: Command,
    store: EventStore,
    signals: readonly AbortSignal[],
    onLoad: (loaded: LoadedAggregate, read: StateRead | null) => void,
    onReturned: (read: readonly KeyedPerson[]) => void,
    touches: readonly string[],
    letThrough: Set<string>,
    carried: readonly KeyedPerson[],
    moved: readonly MovedValue[],
    reading: () => ReadStands,
  ): Promise<StoredDispatch | DomainError> => {
    const basis = command.metadata.restrictionBasis;
    const attempts = config.runtime.commands.concurrencyRetries + 1;
    const { timeoutMs } = config.forAggregate(aggregate.name).commands;
    // Once at least, whatever the retries: given up as it was read, it never runs on what is left.
    let redactions = Math.max(attempts - 1, 1);
    for (let attempt = 1; ; attempt += 1) {
      const stands = reading();
      const head = await headBefore({ aggregate, eventStore: store });
      // What a forgetting kept reads as `null` to a command that names no basis for it.
      const loaded = await loader.load({
        aggregate,
        aggregateId: command.aggregateId,
        eventStore: basis === undefined ? hidingRetained(store) : store,
      });
      const read = stateReadOf(head, loaded.persons);
      onLoad(loaded, read);
      const { folded, version, persons } = loaded;
      const opened = [...persons, ...carried];
      // Before the handler, which may hand what it read to a port: the store checks again as the
      // events are appended.
      for (const person of await refuseRestrictedRead({
        persons: storage.persons,
        keys: storage.personalKeys,
        opened,
        touches,
        basis,
      })) {
        letThrough.add(person);
      }
      if (concernsSomeone({ opened, touches }) && !(await stands())) {
        logger.debug("command read again after the database was restored", { type: command.type });
        attempt -= 1;
        continue;
      }
      const stream = `${aggregate.name}:${command.aggregateId}`;
      if (folded.openedWithout !== null && !warnedOpenings.has(stream)) {
        warnedOpenings.add(stream);
        logger.warn("aggregate opened by an event without begin; its state may lack fields", {
          aggregateType: aggregate.name,
          aggregateId: command.aggregateId,
          eventType: folded.openedWithout,
        });
      }
      const state = { ...folded.state, id: command.aggregateId, version };
      const issued = new WeakSet<DomainError>();
      // What the handler's ports returned of whom, read as the state is.
      const returned: KeyedPerson[] = [];
      const ports = bindPorts({ disclosures, returns }, aggregate.name, aggregate.ports, {
        opened: () => openedOf([...persons, ...carried, ...returned]),
        basis,
        handler: command.type,
        actor: command.metadata.actor,
        read: async (reads) => {
          const keyed = await readReturned({
            persons: storage.persons,
            keys: storage.personalKeys,
            basis,
            reads,
            letThrough,
          });
          returned.push(...keyed);
          onReturned(keyed);
        },
      });
      const produced = (await withTimeout({
        run: (signal) =>
          runtime.handler(
            withPorts(ports, {
              command,
              state,
              events: aggregate.eventBuilders,
              idempotencyKey: command.metadata.commandId,
              signal,
              ...rejectOf(runtime, command, state, issued, logger),
            }),
          ),
        timeoutMs,
        subject: `command ${command.type}`,
        clock,
        signals,
      }).catch((error: unknown) => {
        if (error instanceof DomainError) return error;
        // What it read changed under it before a port handed it to a recipient: decided again.
        if (error instanceof PersonalDataChangedError && attempt < attempts) return retried;
        throw error;
      })) as readonly NewEvent[] | DomainError | typeof retried | undefined;
      if (produced === retried) {
        logger.debug("command retried after its person's data changed", {
          type: command.type,
          attempt,
        });
        continue;
      }
      for (const signal of signals) signal.throwIfAborted();
      if (produced instanceof DomainError) {
        if (!issued.has(produced)) throw new ForeignRejectionError(command, produced);
        rejectedOn.set(produced, { persons: [...persons, ...returned], read });
        return produced;
      }
      const events = toPendingEvents(
        aggregate,
        command,
        produced ?? [],
        version,
        ids,
        clock.now().toISOString(),
      );
      checkCreationOrder(aggregate, command, folded.created, events);
      if (events.length === 0) {
        return storedDispatch(aggregate, command.aggregateId, { version, events: [] });
      }
      try {
        const appended = await store.append(
          decidedOn(
            {
              aggregateType: aggregate.name,
              aggregateId: command.aggregateId,
              expectedVersion: version,
              events,
              persons: [...persons, ...returned],
              touches,
              moved,
              ...(basis === undefined ? {} : { basis }),
            },
            read,
          ),
        );
        return storedDispatch(aggregate, command.aggregateId, appended);
      } catch (error) {
        if (error instanceof RedactedSinceReadError) {
          if (redactions === 0) throw error;
          redactions -= 1;
          attempt -= 1;
          logger.debug("command retried after what it read was redacted", { type: command.type });
          continue;
        }
        if (!(error instanceof ConcurrencyError) || attempt >= attempts) throw error;
        logger.debug("command retried after concurrency conflict", { type: command.type, attempt });
      }
    }
  };

  const commands = meter().createCounter(METRICS.commands, {
    description: "Commands dispatched, by type and outcome",
    unit: "{command}",
  });

  const count = (
    type: string,
    outcome: "stored" | "scheduled" | "rejected" | "replayed" | "failed",
  ): void => {
    commands.add(1, { [ATTRIBUTES.commandType]: type, [ATTRIBUTES.outcome]: outcome });
  };

  const filingsOf = async (key: string): Promise<Pick<Idempotency, "filed" | "filings">> => {
    if (storage.atRest === null) return { filed: key, filings: [key] };
    const filings = await storage.atRest.lookups(key);
    return { filed: filings[0] ?? key, filings };
  };

  // What a transaction about to open seals an answer with: inside it, the database's keys are
  // those read before it, since it waits for no read of the store made outside it.
  const sealerNow = async (): Promise<AtRestSealer | null> =>
    storage.atRest === null ? null : storage.atRest.held();

  // `rejected` answers a rejection inside the command's span, where its log line belongs.
  const send = async <Rejected>(
    {
      type,
      payload,
      options = {},
      context,
      actor: caller,
      commandId: scheduledId,
      signal: reactionSignal,
      opened = [],
      moved = [],
    }: DispatchArgs,
    within: UnitStores | undefined,
    rejected: (error: DomainError, rejection: CommandRejection) => Rejected,
  ): Promise<DispatchResult | Rejected> => {
    const stores: DispatchStores = within ?? storage;
    const entry = aggregates.commandsByType[type];
    if (entry === undefined) throw runtimeText(new NotFoundError(`Unknown command "${type}"`));
    const { aggregate, command: runtime } = entry;
    const depth = context?.depth ?? 0;
    const maxDepth = config.forAggregate(aggregate.name).policies.maxChainDepth;
    if (depth > maxDepth) throw new ChainDepthExceededError(depth, maxDepth);
    const actor = context === undefined ? caller : context.actor;
    const key =
      options.idempotencyKey === undefined
        ? undefined
        : checkIdempotencyKey(type, options.idempotencyKey);
    const idempotency: Idempotency | undefined =
      key === undefined
        ? undefined
        : {
            key,
            ...(await filingsOf(key)),
            fingerprint: await fingerprintOf({
              identity: runtime.identity,
              payload,
              delayMs: options.delay === undefined ? undefined : parseDuration(options.delay),
              actor,
            }),
          };

    const scheduled = options.delay !== undefined;
    const basis = restrictionBasisOf(type, options);
    const input = scheduled ? asStored(payload) : payload;
    const parsed = validatePayload({
      schema: runtime.schema,
      payload: input,
      subject: scheduled ? `scheduled command ${type}` : `command ${type}`,
    });
    const aggregateId = resolveAggregateId(aggregate, parsed);
    const commandId = scheduledId ?? ids.next();
    const command: Command = {
      type,
      payload: parsed,
      aggregateId,
      metadata: {
        commandId,
        correlationId: options.correlationId ?? context?.correlationId ?? commandId,
        causationId: context?.causationId ?? commandId,
        ...actedBy(actor),
        ...(basis === undefined ? {} : { restrictionBasis: basis }),
        depth,
        timestamp: clock.now().toISOString(),
      },
    };

    // Refused before it runs, and again by the store as its events are written, so one running
    // when `restrict` commits stores nothing.
    const person = personOfCommand({ aggregate, command: runtime, payload: parsed, aggregateId });
    const touches = person === null ? [] : [person];

    const signals = [reactionSignal, options.signal].filter((one) => one !== undefined);
    for (const signal of signals) signal.throwIfAborted();

    const schedule = async (
      scheduler: Scheduler,
      delay: DurationInput,
      { payload: stored, persons }: SealedPayload,
    ): Promise<ScheduledDispatch> => {
      const executeAt = new Date(clock.now().getTime() + parseDuration(delay));
      await scheduler.schedule({
        dedupeKey: scheduledCommandKey(commandId),
        command: { type, payload: stored, aggregateId },
        executeAt,
        scheduledAt: clock.now(),
        schemaVersion: runtime.schemaVersion,
        context: {
          correlationId: command.metadata.correlationId,
          causationId: command.metadata.causationId,
          ...actedBy(actor),
          depth,
        },
        persons,
      });
      return {
        scheduled: true,
        aggregateType: aggregate.name,
        aggregateId,
        executeAt: executeAt.toISOString(),
      };
    };

    // Sealed with `keys`, the transaction's when the answer is recorded in one: a key the person
    // is given there commits with the answer.
    const recordOf = async (
      { key, filed, fingerprint }: Idempotency,
      outcome: DispatchOutcome,
      keys: PersonalKeys,
      atRest: AtRestSealer | null,
      read: readonly KeyedPerson[] = [],
    ): Promise<PutIdempotencyRecordArgs> => {
      const sealed = await sealAnswer({
        keys,
        atRest,
        answer: { key, fingerprint, outcome, marks },
        filed,
        person,
        marks: runtime.personal,
        payload: parsed,
        read,
      });
      const now = clock.now();
      return {
        key: filed,
        ...sealed,
        expiresAt: new Date(
          now.getTime() + config.runtime.commands.idempotencyKeyLifetimeMs,
        ).toISOString(),
        now,
      };
    };

    const personsOf = (answer: DispatchResult | DomainError): readonly KeyedPerson[] =>
      answer instanceof DomainError ? (rejectedOn.get(answer)?.persons ?? []) : [];

    const outcomeOf = (answer: DispatchResult | DomainError): DispatchOutcome =>
      answer instanceof DomainError
        ? {
            rejected: answer.rejected,
            message: answer.message,
            aggregateType: aggregate.name,
            aggregateId,
          }
        : answer;

    // With a key, what the command answers is recorded under it where its events go: in the unit
    // of work, or in the transaction of the append that stores them, so a duplicate running
    // beside it loses on the key and stores nothing.
    // The last load, retries included; set on the span only once the dispatch is not a replay.
    let lastLoad: LoadedAggregate | undefined;
    const onLoad = (loaded: LoadedAggregate, read: StateRead | null): void => {
      lastLoad = loaded;
      within?.read(loaded.persons);
      if (read !== null) within?.decidedOn(read);
    };
    // The restricted persons `basis` let the command read, recorded however it settles.
    const letThrough = new Set<string>();
    // A command nobody waits for reads what its pass read before it, which it cannot read again.
    const reading = (): ReadStands => {
      if (vouch === undefined) return async () => true;
      if (within === undefined) return vouch.command();
      return async () => {
        await vouch.work();
        return true;
      };
    };
    const run = (store: EventStore): Promise<StoredDispatch | DomainError> =>
      execute(
        aggregate,
        runtime,
        command,
        store,
        signals,
        onLoad,
        (read) => within?.read(read),
        touches,
        letThrough,
        opened,
        moved,
        reading,
      );
    const perform = async (): Promise<DispatchResult | DomainError> => {
      await refuseRestricted({ persons: stores.persons, person, basis });
      if (options.delay !== undefined) {
        const delay = options.delay;
        // Before any transaction opens, since the key store it may write to is the storage's own.
        const sealed = await sealCommandPayload({
          dedupeKey: scheduledCommandKey(commandId),
          type,
          aggregateId,
          payload: input,
          marks: runtime.personal,
          keys: storage.personalKeys,
          moved,
        });
        if (idempotency === undefined) return schedule(stores.scheduler, delay, sealed);
        const scheduling = async (
          transaction: DispatchStores,
          keys: PersonalKeys,
          atRest: AtRestSealer | null,
        ): Promise<ScheduledDispatch> => {
          const answer = await schedule(transaction.scheduler, delay, sealed);
          await transaction.idempotencyStore.put(await recordOf(idempotency, answer, keys, atRest));
          return answer;
        };
        if (within !== undefined) return scheduling(within, storage.personalKeys, storage.atRest);
        const atRest = await sealerNow();
        return storage.transact((transaction) =>
          scheduling(transaction, transaction.personalKeys, atRest),
        );
      }
      if (idempotency === undefined) return run(stores.eventStore);
      if (within !== undefined) {
        const answer = await run(within.eventStore);
        await within.idempotencyStore.put(
          await recordOf(
            idempotency,
            outcomeOf(answer),
            storage.personalKeys,
            storage.atRest,
            personsOf(answer),
          ),
        );
        return answer;
      }
      let recorded = false;
      const recording: EventStore = {
        ...storage.eventStore,
        append: async (args) => {
          const atRest = await sealerNow();
          const appended = await storage.transact(async (transaction) => {
            const result = await transaction.eventStore.append(args);
            await transaction.idempotencyStore.put(
              await recordOf(
                idempotency,
                storedDispatch(aggregate, aggregateId, result),
                transaction.personalKeys,
                atRest,
              ),
            );
            return result;
          });
          recorded = true;
          return appended;
        },
      };
      const answer = await run(recording);
      if (!recorded) {
        const record = await recordOf(
          idempotency,
          outcomeOf(answer),
          storage.personalKeys,
          storage.atRest,
          personsOf(answer),
        );
        const read = answer instanceof DomainError ? rejectedOn.get(answer)?.read : null;
        if (!read) {
          await storage.idempotencyStore.put(record);
          return answer;
        }
        try {
          await storage.transact(async (transaction) => {
            await refuseRedactedStates({ eventStore: transaction.eventStore, states: [read] });
            await transaction.idempotencyStore.put(record);
          });
        } catch (error) {
          // The rejection may quote what was redacted: answered again, on what is left.
          if (error instanceof RedactedSinceReadError) return perform();
          throw error;
        }
      }
      return answer;
    };

    return traced({
      tracer,
      errorText: config.runtime.telemetry.errorText,
      name: `bounda.command ${type}`,
      attributes: {
        [ATTRIBUTES.commandType]: type,
        [ATTRIBUTES.aggregateType]: aggregate.name,
        [ATTRIBUTES.aggregateId]: aggregateId,
        [ATTRIBUTES.correlationId]: command.metadata.correlationId,
        [ATTRIBUTES.causationId]: command.metadata.causationId,
        ...actorAttribute(actor),
      },
      run: async (span): Promise<DispatchResult | Rejected> => {
        const replay = async (): Promise<DispatchResult | Rejected | null> => {
          if (idempotency === undefined) return null;
          const stands = reading();
          const { filed, filings } = idempotency;
          const filedAnywhere = async () => {
            for (const at of filings) {
              const record = await stores.idempotencyStore.get({ key: at, now: clock.now() });
              if (record !== null) return record;
            }
            return null;
          };
          let found = await filedAnywhere();
          // A key filed by itself, as before keys were filed by their HMAC, is found once it is
          // filed under it.
          if (found === null && !earlierAnswers.settled()) {
            await earlierAnswers.file();
            found = await stores.idempotencyStore.get({ key: filed, now: clock.now() });
          }
          if (found === null) return null;
          const remembered = await openAnswer({
            keys: storage.personalKeys,
            atRest: storage.atRest,
            record: found,
          });
          // Sealed under other marks, it may quote what these mark, under no key of theirs.
          if (remembered === null || (remembered.marks ?? null) !== marks) {
            throw new IdempotentAnswerErasedError({
              idempotencyKey: idempotency.key,
              commandType: type,
            });
          }
          if (remembered.fingerprint !== idempotency.fingerprint) {
            throw new IdempotencyKeyConflictError({
              idempotencyKey: idempotency.key,
              commandType: type,
            });
          }
          // The answer is personal data of whom it names: replaying it processes their data.
          const through = await refuseRestrictedRead({
            persons: stores.persons,
            keys: storage.personalKeys,
            opened: found.persons,
            touches,
            basis,
          });
          if (concernsSomeone({ opened: found.persons, touches }) && !(await stands())) {
            return replay();
          }
          if (basis !== undefined && through.length > 0) {
            await recordAccess({
              operation: "command",
              detail: { handler: type },
              actor,
              persons: through,
              outcome: "ok",
              error: undefined,
              restricted: { basis, persons: through },
            });
          }
          span.setAttribute(ATTRIBUTES.outcome, "replayed");
          count(type, "replayed");
          const outcome = outcomeUnderCurrentNames(aggregates, remembered.outcome);
          if (!("rejected" in outcome)) return outcome;
          span.addEvent(SPAN_EVENTS.commandRejected, { [ATTRIBUTES.rejected]: outcome.rejected });
          return rejected(new DomainError(rejectionOf(outcome.rejected, outcome.message)), {
            type,
            ...outcome,
          });
        };
        const remembered = await replay();
        if (remembered !== null) return remembered;
        const describeLoad = (): void => {
          if (lastLoad !== undefined) span.setAttributes(loadAttributes(lastLoad));
        };
        const performRecorded = (): Promise<DispatchResult | DomainError> =>
          basis === undefined
            ? perform()
            : recorded(async (outcome, error) => {
                if (letThrough.size === 0) return;
                await recordAccess({
                  operation: "command",
                  detail: { handler: type },
                  actor: actor,
                  persons: letThrough,
                  outcome,
                  error,
                  restricted: { basis, persons: letThrough },
                });
              }, perform);
        let answer: DispatchResult | DomainError;
        try {
          answer = await performRecorded();
        } catch (error) {
          if (error instanceof IdempotencyKeyTakenError) {
            const taken = await replay();
            if (taken !== null) return taken;
          }
          describeLoad();
          count(type, "failed");
          throw error;
        }
        describeLoad();
        if (answer instanceof DomainError) {
          span.setAttribute(ATTRIBUTES.outcome, "rejected");
          span.addEvent(SPAN_EVENTS.commandRejected, { [ATTRIBUTES.rejected]: answer.rejected });
          count(type, "rejected");
          return rejected(answer, {
            type,
            rejected: answer.rejected,
            message: answer.message,
            aggregateType: aggregate.name,
            aggregateId,
          });
        }
        if (answer.scheduled) {
          span.setAttribute(ATTRIBUTES.outcome, "scheduled");
          count(type, "scheduled");
          return answer;
        }
        span.setAttributes({
          [ATTRIBUTES.outcome]: "stored",
          [ATTRIBUTES.eventCount]: answer.eventIds.length,
        });
        count(type, "stored");
        return answer;
      },
    });
  };

  return {
    dispatch: async (args) => {
      const outcome = await send(args, undefined, (error) => error);
      // Thrown outside the span: a rejection is the command's answer, not a failure of it.
      if (outcome instanceof DomainError) throw outcome;
      return outcome;
    },
    dispatchUnattended: ({ within, ...args }) =>
      send(args, within, (_error, rejection) => {
        // Without its message, which may quote personal data from the state, past any forget.
        const { message: _message, ...logged } = rejection;
        logger.info("command rejected", logged);
        within.afterCommit(() => onRejection?.(rejection));
        const { type: _type, ...answer } = rejection;
        return answer;
      }),
  };
};
