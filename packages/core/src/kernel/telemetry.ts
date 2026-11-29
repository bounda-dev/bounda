import {
  type Attributes,
  metrics,
  type Span,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import type { DeadLetterErrorType, DeadLetterKind } from "../adapter/storage/dead-letter-store.ts";
import type { ErrorText } from "../config/types.ts";
import { errorFields } from "./shared/error-fields.ts";
import { errorLabel } from "./shared/retry.ts";

/**
 * The instrumentation scope every span and metric of the runtime is reported under.
 */
export const TELEMETRY_SCOPE: "@bounda-dev/core" = "@bounda-dev/core";

/**
 * Users' dashboards and queries rely on these names. `bounda.correlation_id` is on every span of
 * a chain, from a command to the policies that reacted and the commands they dispatched: it is how
 * one request is followed across dispatcher passes, which are separate traces.
 */
export const ATTRIBUTES: {
  readonly correlationId: "bounda.correlation_id";
  readonly causationId: "bounda.causation_id";
  readonly actor: "bounda.actor";
  readonly commandType: "bounda.command.type";
  readonly aggregateType: "bounda.aggregate.type";
  readonly aggregateId: "bounda.aggregate.id";
  readonly eventId: "bounda.event.id";
  readonly eventType: "bounda.event.type";
  readonly eventCount: "bounda.event.count";
  readonly subscriber: "bounda.subscriber";
  readonly subscriberKind: "bounda.subscriber.kind";
  readonly handler: "bounda.handler";
  readonly handlerKind: "bounda.handler.kind";
  readonly afterPosition: "bounda.position.after";
  readonly readModel: "bounda.read_model";
  readonly projection: "bounda.projection";
  readonly policy: "bounda.policy";
  readonly process: "bounda.process";
  readonly recipient: "bounda.recipient";
  readonly attempt: "bounda.attempt";
  readonly outcome: "bounda.outcome";
  readonly rejected: "bounda.rejected";
  readonly aggregateVersion: "bounda.aggregate.version";
  readonly snapshotOutcome: "bounda.snapshot.outcome";
  readonly snapshotVersion: "bounda.snapshot.version";
  readonly foldEvents: "bounda.fold.events";
  readonly queryType: "bounda.query.type";
  readonly operation: "bounda.operation";
  readonly errorCode: "bounda.error.code";
} = {
  correlationId: "bounda.correlation_id",
  causationId: "bounda.causation_id",
  actor: "bounda.actor",
  commandType: "bounda.command.type",
  aggregateType: "bounda.aggregate.type",
  aggregateId: "bounda.aggregate.id",
  eventId: "bounda.event.id",
  eventType: "bounda.event.type",
  eventCount: "bounda.event.count",
  subscriber: "bounda.subscriber",
  subscriberKind: "bounda.subscriber.kind",
  handler: "bounda.handler",
  handlerKind: "bounda.handler.kind",
  afterPosition: "bounda.position.after",
  readModel: "bounda.read_model",
  projection: "bounda.projection",
  policy: "bounda.policy",
  process: "bounda.process",
  recipient: "bounda.recipient",
  attempt: "bounda.attempt",
  outcome: "bounda.outcome",
  rejected: "bounda.rejected",
  aggregateVersion: "bounda.aggregate.version",
  snapshotOutcome: "bounda.snapshot.outcome",
  snapshotVersion: "bounda.snapshot.version",
  foldEvents: "bounda.fold.events",
  queryType: "bounda.query.type",
  operation: "bounda.operation",
  errorCode: "bounda.error.code",
};

export interface ActorAttributeFunction {
  (actor: string | undefined): Attributes;
}

// No attribute rather than an empty one for work no one is named as acting in.
export const actorAttribute: ActorAttributeFunction = (actor) =>
  actor === undefined ? {} : { [ATTRIBUTES.actor]: actor };

/**
 * Users' queries rely on these names too.
 */
export const SPAN_EVENTS: {
  readonly commandRejected: "bounda.command.rejected";
  readonly snapshotWritten: "bounda.snapshot.written";
} = {
  commandRejected: "bounda.command.rejected",
  snapshotWritten: "bounda.snapshot.written",
};

export interface TracedArgs<T> {
  /**
   * The app's tracer: the global one, with the witness's copy beside it in a witnessed app.
   */
  readonly tracer: TracerFunction;
  readonly name: string;
  readonly attributes?: Attributes;
  readonly errorText: ErrorText;
  readonly run: (span: Span) => Promise<T>;
}

export interface TracedFunction {
  <T>(args: TracedArgs<T>): Promise<T>;
}

// OpenTelemetry's semantic conventions for errors. `recordException` is not used: it takes the
// message and the stack whenever the error has them, and a `code` over the class as the type.
const ERROR_TYPE = "error.type";
const EXCEPTION_EVENT = "exception";
const EXCEPTION_TYPE = "exception.type";
const EXCEPTION_MESSAGE = "exception.message";
const EXCEPTION_STACKTRACE = "exception.stacktrace";

const recordError = (span: Span, error: unknown, errorText: ErrorText): void => {
  const fields = errorFields({ error, errorText });
  const { errorName, errorCode, errorMessage, errorStack } = fields;
  span.setAttribute(ERROR_TYPE, errorName);
  span.addEvent(EXCEPTION_EVENT, {
    [EXCEPTION_TYPE]: errorName,
    ...(errorCode === undefined ? {} : { [ATTRIBUTES.errorCode]: errorCode }),
    ...(errorMessage === undefined ? {} : { [EXCEPTION_MESSAGE]: errorMessage }),
    ...(errorStack === undefined ? {} : { [EXCEPTION_STACKTRACE]: errorStack }),
  });
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: errorMessage ?? errorLabel(fields),
  });
};

/**
 * The span ends even when `run` rejects. Without an OpenTelemetry SDK registered this costs a
 * no-op span from the API and nothing else.
 */
export const traced: TracedFunction = <T>({
  tracer: tracerOf,
  name,
  attributes,
  errorText,
  run,
}: TracedArgs<T>) =>
  tracerOf().startActiveSpan(
    name,
    attributes === undefined ? {} : { attributes },
    async (span): Promise<T> => {
      try {
        return await run(span);
      } catch (error) {
        recordError(span, error, errorText);
        throw error;
      } finally {
        span.end();
      }
    },
  );

export interface TracedOperationArgs<T> {
  readonly tracer: TracerFunction;
  // As the client names it: `forget`, `deadLetters.retry`.
  readonly operation: string;
  readonly actor: string | undefined;
  readonly errorText: ErrorText;
  readonly run: () => Promise<T>;
}

export interface TracedOperationFunction {
  <T>(args: TracedOperationArgs<T>): Promise<T>;
}

/**
 * The span of a client operation that is neither a command nor a query.
 */
export const tracedOperation: TracedOperationFunction = ({
  tracer: tracerOf,
  operation,
  actor,
  errorText,
  run,
}) =>
  traced({
    tracer: tracerOf,
    name: `bounda.operation ${operation}`,
    attributes: { [ATTRIBUTES.operation]: operation, ...actorAttribute(actor) },
    errorText,
    run: () => run(),
  });

export interface TracerFunction {
  (): Tracer;
}

/**
 * The runtime's tracer, resolved on every call so an SDK registered after the app was created is
 * still picked up.
 */
export const tracer: TracerFunction = () => trace.getTracer(TELEMETRY_SCOPE);

export interface MeterFunction {
  (): ReturnType<typeof metrics.getMeter>;
}

/**
 * The runtime's meter, resolved on every call for the same reason as the tracer.
 */
export const meter: MeterFunction = () => metrics.getMeter(TELEMETRY_SCOPE);

/**
 * Users' dashboards rely on these names too.
 */
export const METRICS: {
  readonly lag: "bounda.dispatcher.lag";
  readonly commands: "bounda.commands";
  readonly deadLetters: "bounda.dead_letters";
  readonly snapshots: "bounda.snapshots";
  readonly foldEvents: "bounda.fold.events";
  readonly accessUnrecorded: "bounda.access_log.unrecorded";
} = {
  lag: "bounda.dispatcher.lag",
  commands: "bounda.commands",
  deadLetters: "bounda.dead_letters",
  snapshots: "bounda.snapshots",
  foldEvents: "bounda.fold.events",
  accessUnrecorded: "bounda.access_log.unrecorded",
};

export interface AccessUnrecordedFunction {
  (operation: string): void;
}

/**
 * Resolved on each call, as the dead letters' counter is: a record the hook fails to take is rare.
 */
export const accessUnrecorded: AccessUnrecordedFunction = (operation) => {
  meter()
    .createCounter(METRICS.accessUnrecorded, {
      description: "Records of a change to personal data the access log's hook failed to take",
      unit: "{record}",
    })
    .add(1, { [ATTRIBUTES.operation]: operation });
};

export interface DeadLetteredArgs {
  readonly kind: DeadLetterKind;
  readonly handler: string;
  readonly errorType: DeadLetterErrorType;
}

export interface DeadLetteredFunction {
  (args: DeadLetteredArgs): void;
}

/**
 * The counter is resolved on each call: dead letters are rare, and an SDK registered late is
 * still counted.
 */
export const deadLettered: DeadLetteredFunction = ({ kind, handler, errorType }) => {
  meter()
    .createCounter(METRICS.deadLetters, {
      description: "Handler runs that gave up, by kind, handler and error type",
      unit: "{letter}",
    })
    .add(1, {
      [ATTRIBUTES.handlerKind]: kind,
      [ATTRIBUTES.handler]: handler,
      [ATTRIBUTES.outcome]: errorType,
    });
};
