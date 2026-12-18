import type { Storage } from "../../adapter/adapter.ts";
import type { DeadLetterErrorType } from "../../adapter/storage/dead-letter-store.ts";
import {
  type DeclaredRecipient,
  mergedDeclaration,
} from "../../adapter/storage/recipient-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
  TENANT_FORGOTTEN_EVENT,
} from "../../modules/bounda-events.ts";
import {
  type NotifiedRecipient,
  RECIPIENT_HANDLERS,
  type RecipientHandlerName,
} from "../../modules/recipient.ts";

import type { CurrentNamesArgs } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { Subscriber } from "../dispatch/dispatcher.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { type RecordAccess, recorded } from "../personal-data/access.ts";
import type { StoredCategoryName } from "../personal-data/categories.ts";
import { sealError } from "../personal-data/errors.ts";
import { handedOutPayload } from "../personal-data/redaction-targets.ts";
import { keyedReturned } from "../personal-data/returned.ts";
import { bindReturns, type PortReturns } from "../ports/returns.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { actedBy, causedBy } from "../shared/causation.ts";
import { deriveDeadLetterId, deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import type { ReactionOutcome } from "../shared/in-order.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import { runAttempt } from "../shared/reaction-attempt.ts";
import { withTimeout } from "../shared/timeout.ts";
import {
  ATTRIBUTES,
  actorAttribute,
  deadLettered,
  type TracerFunction,
  traced,
} from "../telemetry.ts";
import type { UnitStores } from "../unit-of-work/unit-of-work.ts";
import { RECIPIENT_EVENT_TYPES, type RecipientEvent, touchedBy, within } from "./addressing.ts";
import type { RecipientRuntime, RecipientsRuntime } from "./build.ts";

export const RECIPIENTS_SUBSCRIBER: "recipients" = "recipients";

const HANDLER_OF: Readonly<Record<string, RecipientHandlerName>> = Object.fromEntries(
  Object.entries(RECIPIENT_HANDLERS).map(([handler, type]) => [type, handler]),
) as Readonly<Record<string, RecipientHandlerName>>;

/**
 * The port an event names a recipient by, as the app declares it now: a former key leads to the
 * port that took it over.
 */
const portOf = (recipients: RecipientsRuntime, port: string): string =>
  recipients.byPort[port]?.port ?? port;

export interface NoticesOfFunction {
  (event: StoredEvent): readonly NotifiedRecipient[];
}

/**
 * The recipients an event of the runtime's names to tell, a tenant's forgetting included, none for
 * any other event.
 */
export const noticesOf: NoticesOfFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE &&
  (RECIPIENT_EVENT_TYPES.has(event.type) || event.type === TENANT_FORGOTTEN_EVENT)
    ? ((event.payload as { readonly recipients?: readonly NotifiedRecipient[] }).recipients ?? [])
    : [];

export interface PresumedNoticeFunction {
  (
    declared: Pick<DeclaredRecipient, "port" | "categories">,
    event: StoredEvent,
  ): NotifiedRecipient | undefined;
}

/**
 * What a port declared after an event of the runtime's is told of it, presumed to hold every
 * category its stored declaration names; `undefined` when the event touches none of them.
 */
export const presumedNotice: PresumedNoticeFunction = (declared, event) => {
  if (HANDLER_OF[event.type] === undefined) return undefined;
  const touched = touchedBy(event as unknown as RecipientEvent);
  const held = new Set(declared.categories);
  const categories = within(held, touched.categories);
  const retained = within(held, touched.retained);
  if (categories.length === 0 && retained.length === 0) return undefined;
  return {
    port: declared.port,
    categories: categories as StoredCategoryName[],
    retained: retained as StoredCategoryName[],
    presumed: true,
  };
};

export interface RunNoticeArgs {
  /**
   * The port as the event names it.
   */
  readonly port: string;
  /**
   * What the recipient is told, for an event that does not name it: what a recipient declared
   * after the event is presumed to hold of what it touches. Read from the event when omitted, or
   * so presumed when the event does not name the port.
   */
  readonly told?: NotifiedRecipient | undefined;
  readonly event: StoredEvent;
  readonly attempt: number;
  readonly retryId?: string | undefined;
  readonly actor?: string | undefined;
  readonly within: UnitStores;
}

/**
 * Tells one recipient of one event, through the handler its port module exports: the live
 * subscriber and a dead letter's retry both run it.
 */
export interface RecipientNotices {
  run(args: RunNoticeArgs): Promise<void>;
}

export interface CreateRecipientNoticesArgs {
  readonly recipients: RecipientsRuntime;
  // Whose lineage names the streams, types and commands a `PersonalDataRedacted` copied as they
  // read now: notices read the store as written, which leaves payloads as stored.
  readonly aggregates: Pick<AggregatesRuntime, "byName" | "commandLineage">;
  readonly processes?: Pick<ProcessesRuntime, "byName"> | undefined;
  readonly storage: Pick<AppStorage, "eventStore" | "recipients" | "personalKeys">;
  /**
   * What the port's calls return of whom: read as the notice's, and never refused, since telling
   * a recipient is what a restriction asks for.
   */
  readonly returns?: PortReturns | undefined;
  readonly config: ResolvedConfig;
  readonly tracer: TracerFunction;
  readonly clock: Clock;
  readonly recordAccess: RecordAccess;
}

export interface CreateRecipientNoticesFunction {
  (args: CreateRecipientNoticesArgs): RecipientNotices;
}

// Whether a forgetting of the person as a whole, after `event`, told the recipient already: a
// restriction, a lift or a redaction told after it would only bring back what it had to erase.
const superseded = async (
  storage: Pick<AppStorage, "eventStore">,
  recipients: RecipientsRuntime,
  recipient: RecipientRuntime,
  event: StoredEvent,
): Promise<boolean> => {
  if (event.type === PERSONAL_DATA_FORGOTTEN_EVENT || event.type === TENANT_FORGOTTEN_EVENT) {
    return false;
  }
  const { events } = await storage.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: event.aggregateId,
    fromVersion: event.version + 1,
  });
  return events.some(
    (later) =>
      later.type === PERSONAL_DATA_FORGOTTEN_EVENT &&
      (later.payload as PersonalDataForgottenPayload).whole &&
      noticesOf(later).some(({ port }) => portOf(recipients, port) === recipient.port),
  );
};

// What `port`, as a letter names it, is presumed to hold: its stored declaration's categories, or
// those of the port that took it over once the two became one.
const presumptionOf = async (
  storage: Pick<AppStorage, "recipients">,
  recipient: RecipientRuntime,
  port: string,
): Promise<Pick<DeclaredRecipient, "port" | "categories">> => {
  const declared = await storage.recipients.declared();
  const row =
    declared.find((each) => each.port === port) ??
    declared.find((each) => each.port === recipient.port);
  return { port, categories: row?.categories ?? recipient.categories };
};

// How many persons a page of `onTenantForgotten`'s `persons` reads at once.
const PERSONS_PAGE = 500;

// The persons the store recorded as disclosed to the port, page by page, in order.
const disclosedTo = (
  storage: Pick<AppStorage, "recipients">,
  port: string,
): (() => AsyncIterable<string>) =>
  async function* persons() {
    let after: string | null = null;
    for (;;) {
      const page = await storage.recipients.personsOf({ port, after, limit: PERSONS_PAGE });
      yield* page;
      if (page.length < PERSONS_PAGE) return;
      after = page.at(-1) ?? null;
    }
  };

// The event as a recipient's handler is told of it: what it copied of the app's types handed out as
// every event of the app reads.
const handedOutEvent = (names: CurrentNamesArgs, event: StoredEvent): StoredEvent => {
  const payload = handedOutPayload(event, names);
  return payload === event.payload ? event : { ...event, payload };
};

export const createRecipientNotices: CreateRecipientNoticesFunction = ({
  recipients,
  aggregates,
  processes,
  storage,
  config,
  tracer,
  clock,
  recordAccess,
  returns,
}) => ({
  // A notice writes nothing: the unit it runs on commits the claim, or the letter, alone.
  run: async ({ port, event, attempt, retryId, actor, told: given, within: unit }) => {
    const recipient = recipients.byPort[port];
    const handler = HANDLER_OF[event.type];
    if (handler === undefined) return;
    const told =
      given ??
      noticesOf(event).find((notice) => notice.port === port) ??
      (recipient === undefined
        ? undefined
        : presumedNotice(await presumptionOf(storage, recipient, port), event));
    if (told === undefined) return;
    if (recipient === undefined) {
      throw new ConfigurationError(
        `Port ${port} is not declared any more, so its recipient cannot be told of ${event.type} ${event.id}: declare it again, or name it in sendsPersonalData.formerly of the port that took over, and retry this letter, or tell the recipient by hand and discard it`,
      );
    }
    const context = { ...causedBy(event), ...actedBy(actor) };
    const tenantWide = event.type === TENANT_FORGOTTEN_EVENT;
    const record = (outcome: "ok" | "failed", skipped: boolean, error: unknown) =>
      recordAccess({
        operation: "recipientNotice",
        detail: {
          recipient: recipient.port,
          event: event.type,
          eventId: event.id,
          categories: [...told.categories, ...told.retained],
          superseded: skipped,
        },
        actor: context.actor,
        // A notice of a change names no one, as the record of the change does.
        persons: [],
        personCount: tenantWide ? 0 : 1,
        outcome,
        error,
      });
    if (await superseded(storage, recipients, recipient, event)) {
      await record("ok", true, undefined);
      return;
    }
    // By the key the notice is filed under, as its claim and letter are: a port renamed to one
    // declared already is told under each key apart until the store joins the two.
    const idempotencyKey = deriveIdempotencyKey({
      kind: "recipient",
      handler: port,
      subject: event.id,
      retryId,
    });
    const { policies } = config.forAggregate(recipient.owner);
    await recorded(
      (outcome, error) => record(outcome, false, error),
      () =>
        traced({
          tracer,
          errorText: config.runtime.telemetry.errorText,
          name: `bounda.recipient ${recipient.port}`,
          attributes: {
            [ATTRIBUTES.recipient]: recipient.port,
            [ATTRIBUTES.eventId]: event.id,
            [ATTRIBUTES.eventType]: event.type,
            [ATTRIBUTES.correlationId]: event.metadata.correlationId,
            [ATTRIBUTES.attempt]: attempt,
            ...actorAttribute(context.actor),
          },
          run: () =>
            withTimeout({
              run: async (signal) => {
                await (recipient.handlers[handler] as (args: unknown) => unknown)({
                  event: handedOutEvent({ aggregates, processes }, event),
                  categories: told.categories,
                  ...(event.type === PERSONAL_DATA_FORGOTTEN_EVENT
                    ? { retained: told.retained }
                    : {}),
                  ...(tenantWide ? { persons: disclosedTo(storage, recipient.port) } : {}),
                  presumed: told.presumed,
                  idempotencyKey,
                  signal,
                  ...(returns === undefined
                    ? { [recipient.name]: recipient.implementation() }
                    : bindReturns(
                        returns,
                        recipient.owner,
                        {
                          get [recipient.name]() {
                            return recipient.implementation();
                          },
                        },
                        {
                          read: async (reads) => {
                            unit.read(await keyedReturned(storage.personalKeys, reads));
                          },
                        },
                      )),
                });
              },
              timeoutMs: policies.timeoutMs,
              subject: `recipient ${recipient.port}`,
              clock,
            }),
        }),
    );
  },
});

export interface RecipientDelivery {
  /**
   * Tells the port's recipient of the event, through its own claim, retries and dead letter, as a
   * policy reacts: `hold` while a retry waits or another instance holds the claim.
   */
  deliver(port: string, event: StoredEvent, told?: NotifiedRecipient): Promise<ReactionOutcome>;
}

export interface CreateRecipientDeliveryArgs {
  readonly recipients: RecipientsRuntime;
  readonly notices: RecipientNotices;
  readonly storage: AppStorage;
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly pendingRetries: PendingRetries;
  readonly logger: Logger;
}

// A tenant's forgetting names no person: its letter names none, and its text names none either.
const personOf = (event: StoredEvent): string | null =>
  event.type === TENANT_FORGOTTEN_EVENT ? null : event.aggregateId;

export interface CreateRecipientDeliveryFunction {
  (args: CreateRecipientDeliveryArgs): RecipientDelivery;
}

/**
 * A port the app no longer declares gives up at once, its letter saying so.
 */
export const createRecipientDelivery: CreateRecipientDeliveryFunction = ({
  recipients,
  notices,
  storage,
  config,
  clock,
  pendingRetries,
  logger,
}) => {
  const letterIdOf = (port: string, event: StoredEvent): string =>
    deriveDeadLetterId({ kind: "recipient", handler: port, subject: event.id });
  return {
    deliver: (port, event, told) => {
      // A port no longer declared gives up at once, on the app's own settings.
      const { policies } = config.forAggregate(recipients.byPort[port]?.owner ?? "");
      return runAttempt({
        storage,
        key: { handler: `recipient:${port}`, eventId: event.id },
        retry: policies.retry,
        backoff: config.runtime.dispatcher.backoff,
        leaseMs: policies.timeoutMs * 2,
        concurrencyRetries: config.runtime.commands.concurrencyRetries,
        clock,
        pendingRetries,
        run: (unit, attempt) => notices.run({ port, event, attempt, told, within: unit }),
        giveUp: async (unit, error, attempts, errorType: DeadLetterErrorType) => {
          const now = clock.now().toISOString();
          await unit.deadLetterStore.add({
            id: letterIdOf(port, event),
            kind: "recipient",
            handler: port,
            eventId: event.id,
            eventType: event.type,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            person: personOf(event),
            errorType,
            ...(await sealError({ error, person: personOf(event), keys: storage.personalKeys })),
            attempts,
            firstFailedAt: now,
            lastFailedAt: now,
          });
        },
        gaveUp: (attempts, errorType, error) => {
          deadLettered({ kind: "recipient", handler: port, errorType });
          logger.warn("recipient notice dead-lettered", {
            recipient: port,
            eventId: event.id,
            letterId: letterIdOf(port, event),
            errorType,
            attempts,
            error,
          });
        },
        willRetry: (attempts, error) => {
          logger.warn("recipient notice failed; will retry", {
            recipient: port,
            eventId: event.id,
            attempts,
            error,
          });
        },
      });
    },
  };
};

export interface CreateRecipientSubscriberArgs {
  readonly recipients: RecipientsRuntime;
  readonly delivery: RecipientDelivery;
  readonly storage: Pick<AppStorage, "recipients">;
}

export interface CreateRecipientSubscriberFunction {
  (args: CreateRecipientSubscriberArgs): Subscriber;
}

/**
 * Tells every recipient an event of the runtime's names, once at least, in the order of the
 * person's events. A recipient that holds an event, for a pending retry, a claim another instance
 * has, or the earlier events it is still being told of since it was declared, is handed none of its
 * later events of the batch; the others carry on.
 */
export const createRecipientSubscriber: CreateRecipientSubscriberFunction = ({
  recipients,
  delivery,
  storage,
}) => ({
  name: RECIPIENTS_SUBSCRIBER,
  kind: "policy",
  process: async (events) => {
    const held = new Set<string>();
    let done = events.length;
    let behind: ReadonlySet<string> | undefined;
    for (const [index, event] of events.entries()) {
      const notices = noticesOf(event);
      if (notices.length === 0) continue;
      behind ??= new Set(
        (await storage.recipients.declared())
          .filter(({ caughtUpThrough, presumedThrough }) => caughtUpThrough < presumedThrough)
          .map(({ port }) => portOf(recipients, port)),
      );
      for (const { port } of notices) {
        const key = portOf(recipients, port);
        if (held.has(key)) continue;
        if (behind.has(key) || (await delivery.deliver(port, event)) === "hold") {
          held.add(key);
          done = Math.min(done, index);
        }
      }
    }
    return done;
  },
});

export interface CheckCatchUpsNamedArgs {
  readonly declared: readonly DeclaredRecipient[];
  readonly recipients: Pick<RecipientsRuntime, "byPort">;
}

export interface CheckCatchUpsNamedFunction {
  (args: CheckCatchUpsNamedArgs): void;
}

// A port still behind that no port of the app names would never run its catch-up, and what it
// was still to be told would be lost.
export const checkCatchUpsNamed: CheckCatchUpsNamedFunction = ({ declared, recipients }) => {
  const orphaned = declared.filter(
    ({ port, caughtUpThrough, presumedThrough }) =>
      caughtUpThrough < presumedThrough && recipients.byPort[port] === undefined,
  );
  if (orphaned.length === 0) return;
  throw new ConfigurationError(
    `No port of the app declares or names in sendsPersonalData.formerly these ports, still to be told, presumed, of what came before they were declared: ${orphaned.map(({ port }) => port).join(", ")}. Keep each declared, or named in sendsPersonalData.formerly of the port that took it over, until bounda status no longer says it is catching up`,
  );
};

export interface CreateRecipientCatchUpArgs {
  readonly recipients: RecipientsRuntime;
  readonly delivery: RecipientDelivery;
  /**
   * The store as written, whose runtime events hold nothing sealed.
   */
  readonly storage: Pick<AppStorage, "recipients" | "eventStore"> & Pick<Storage, "transact">;
  readonly batchSize: number;
}

export interface RecipientCatchUp {
  /**
   * Tells each recipient declared after the store held events of what they recorded before, a
   * batch of events at a time, and resolves to how many notices it delivered.
   */
  sweep(): Promise<number>;
}

export interface CreateRecipientCatchUpFunction {
  (args: CreateRecipientCatchUpArgs): RecipientCatchUp;
}

/**
 * A recipient declared after data already existed is presumed to hold it, and so to hold what a
 * forgetting, a restriction or a redaction before it was declared touched: each such event is told
 * to it, presumed, in order, before any later one is; one it holds stops it for this pass. A port
 * renamed to one declared already is told under its former key, of what its own declaration names,
 * until the store joins the two.
 */
export const createRecipientCatchUp: CreateRecipientCatchUpFunction = ({
  recipients,
  delivery,
  storage,
  batchSize,
}) => ({
  sweep: async () => {
    let told = 0;
    const declarations = await storage.recipients.declared();
    for (const declared of declarations) {
      if (declared.caughtUpThrough >= declared.presumedThrough) continue;
      const recipient = recipients.byPort[declared.port];
      if (recipient === undefined) continue;
      const { events, unreadable } = await storage.eventStore.readReadable({
        afterPosition: declared.caughtUpThrough,
        limit: batchSize,
      });
      // Done through the position presumed when the stream ends before it, and short of an event
      // this code cannot read, which waits for the code that wrote it; a full batch is done
      // through its last event.
      let through =
        unreadable === undefined
          ? declared.presumedThrough
          : Math.min(declared.presumedThrough, unreadable.event.position - 1);
      for (const event of events) {
        if (event.position > declared.presumedThrough) {
          through = declared.presumedThrough;
          break;
        }
        const notice =
          event.aggregateType === BOUNDA_AGGREGATE ? presumedNotice(declared, event) : undefined;
        if (notice !== undefined) {
          if ((await delivery.deliver(declared.port, event, notice)) === "hold") {
            through = event.position - 1;
            break;
          }
          told += 1;
        }
        if (events.length === batchSize) through = event.position;
      }
      await storage.recipients.caughtUp(declared.port, through);
    }
    // The store joins a former port's declaration to its successor's once neither is behind.
    const caughtUp = await storage.recipients.declared();
    for (const former of caughtUp) {
      const successor = recipients.byPort[former.port]?.port;
      if (successor === undefined || successor === former.port) continue;
      const held = caughtUp.find(({ port }) => port === successor);
      if (held !== undefined && mergedDeclaration(former, held) === null) continue;
      await storage.transact((transaction) =>
        transaction.recipients.rename(former.port, successor),
      );
    }
    return told;
  },
});
