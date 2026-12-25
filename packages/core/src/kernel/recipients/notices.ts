import type { Storage } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type { DeadLetterErrorType } from "../../adapter/storage/dead-letter-store.ts";
import {
  type DeclaredRecipient,
  mergedDeclaration,
  type RecipientAddress,
  recipientAddress,
  recipientKey,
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
import { letterPlaces } from "../personal-data/places.ts";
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
import {
  isPresumed,
  RECIPIENT_EVENT_TYPES,
  type RecipientEvent,
  touchedBy,
  within,
} from "./addressing.ts";
import {
  type CurrentAddressFunction,
  currentAddress,
  type RecipientRuntime,
  type RecipientsRuntime,
} from "./build.ts";

export const RECIPIENTS_SUBSCRIBER: "recipients" = "recipients";

const HANDLER_OF: Readonly<Record<string, RecipientHandlerName>> = Object.fromEntries(
  Object.entries(RECIPIENT_HANDLERS).map(([handler, type]) => [type, handler]),
) as Readonly<Record<string, RecipientHandlerName>>;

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
    declared: RecipientAddress & Pick<DeclaredRecipient, "categories">,
    event: StoredEvent,
  ): NotifiedRecipient | undefined;
}

/**
 * What the recipient of an implementation declared after an event of the runtime's is told of it,
 * presumed to hold every category its stored declaration names; `undefined` when the event touches
 * none of them.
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
    implementation: declared.implementation,
    categories: categories as StoredCategoryName[],
    retained: retained as StoredCategoryName[],
    presumed: true,
  };
};

export interface RunNoticeArgs {
  /**
   * The recipient as the event names it, by its `recipientKey`.
   */
  readonly recipient: string;
  /**
   * What the recipient is told, for an event that does not name it: what a recipient declared
   * after the event is presumed to hold of what it touches. Read from the event when omitted, or
   * so presumed when the event does not name the recipient.
   */
  readonly told?: NotifiedRecipient | undefined;
  readonly event: StoredEvent;
  readonly attempt: number;
  readonly retryId?: string | undefined;
  readonly actor?: string | undefined;
  readonly within: UnitStores;
}

/**
 * Tells one recipient of one event, through the handler its port module exports and the
 * implementation that sent it the data, whichever the app sends through now: the live subscriber
 * and a dead letter's retry both run it.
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
  recipient: RecipientAddress,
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
  const addressOf = currentAddress(recipients);
  return events.some(
    (later) =>
      later.type === PERSONAL_DATA_FORGOTTEN_EVENT &&
      (later.payload as PersonalDataForgottenPayload).whole &&
      noticesOf(later).some(
        (notice) => recipientKey(addressOf(notice)) === recipientKey(recipient),
      ),
  );
};

// What the recipient a letter names is presumed to hold: its stored declaration's categories, or
// those of the one it was renamed to once the two became one.
const presumptionOf = async (
  storage: Pick<AppStorage, "recipients">,
  port: RecipientRuntime,
  named: RecipientAddress,
  current: RecipientAddress,
): Promise<RecipientAddress & Pick<DeclaredRecipient, "categories">> => {
  const declared = await storage.recipients.declared();
  const rowOf = ({ port, implementation }: RecipientAddress) =>
    declared.find((each) => each.port === port && each.implementation === implementation);
  const row = rowOf(named) ?? rowOf(current);
  return { ...named, categories: row?.categories ?? port.categories };
};

// How many persons a page of `onTenantForgotten`'s `persons` reads at once.
const PERSONS_PAGE = 500;

// The persons the store recorded as disclosed to the recipient, page by page, in order: under its
// address now and any it had, since no start moves what a forgotten tenant's database holds.
const disclosedTo = (
  { recipients: store }: Pick<AppStorage, "recipients">,
  recipient: RecipientAddress,
  addressOf: CurrentAddressFunction,
): (() => AsyncIterable<string>) =>
  async function* persons() {
    const key = recipientKey(recipient);
    const held = (await store.summary()).filter((each) => recipientKey(addressOf(each)) === key);
    let after: string | null = null;
    for (;;) {
      const pages: (readonly string[])[] = await Promise.all(
        held.map(({ port, implementation }) =>
          store.personsOf({ port, implementation, after, limit: PERSONS_PAGE }),
        ),
      );
      // Past the limit a person of one address may still precede the next page of another.
      const page = [...new Set(pages.flat())].sort(codePointOrder).slice(0, PERSONS_PAGE);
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
  run: async ({ recipient: key, event, attempt, retryId, actor, told: given, within: unit }) => {
    const named = recipientAddress(key);
    const port = recipients.byPort[named.port];
    const current = currentAddress(recipients)(named);
    const handler = HANDLER_OF[event.type];
    if (handler === undefined) return;
    const told =
      given ??
      noticesOf(event).find((notice) => recipientKey(notice) === key) ??
      (port === undefined
        ? undefined
        : presumedNotice(await presumptionOf(storage, port, named, current), event));
    if (told === undefined) return;
    if (port === undefined) {
      throw new ConfigurationError(
        `Port ${named.port} is not declared any more, so the recipient of its implementation "${named.implementation}" cannot be told of ${event.type} ${event.id}: declare it again, or name it in sendsPersonalData.formerly of the port that took over, and retry this letter, or tell the recipient by hand and discard it`,
      );
    }
    if (!port.implementations.has(current.implementation)) {
      throw new ConfigurationError(
        `Port ${port.port} has no implementation "${current.implementation}" any more, which sent its recipient what ${event.type} ${event.id} touches: add it again, or name it in recipient.formerly of the implementation it was renamed to, and retry this letter, or tell the recipient by hand and discard it`,
      );
    }
    const recipient = recipientKey(current);
    const context = { ...causedBy(event), ...actedBy(actor) };
    const tenantWide = event.type === TENANT_FORGOTTEN_EVENT;
    const record = (outcome: "ok" | "failed", skipped: boolean, error: unknown) =>
      recordAccess({
        operation: "recipientNotice",
        detail: {
          recipient,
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
    if (await superseded(storage, recipients, current, event)) {
      await record("ok", true, undefined);
      return;
    }
    // By the name the notice is filed under, as its claim and letter are: one renamed to another
    // declared already is told under each name apart until the store joins the two.
    const idempotencyKey = deriveIdempotencyKey({
      kind: "recipient",
      handler: key,
      subject: event.id,
      retryId,
    });
    const { policies } = config.forAggregate(port.owner);
    await recorded(
      (outcome, error) => record(outcome, false, error),
      () =>
        traced({
          tracer,
          errorText: config.runtime.telemetry.errorText,
          name: `bounda.recipient ${recipient}`,
          attributes: {
            [ATTRIBUTES.recipient]: recipient,
            [ATTRIBUTES.eventId]: event.id,
            [ATTRIBUTES.eventType]: event.type,
            [ATTRIBUTES.correlationId]: event.metadata.correlationId,
            [ATTRIBUTES.attempt]: attempt,
            ...actorAttribute(context.actor),
          },
          run: () =>
            withTimeout({
              run: async (signal) => {
                // Built within the time the handler has, if the app does not send through it now:
                // one that cannot be is retried as a handler that fails.
                const implementation = await port.implementation(current.implementation);
                await (port.handlers[handler] as (args: unknown) => unknown)({
                  event: handedOutEvent({ aggregates, processes }, event),
                  categories: told.categories,
                  ...(event.type === PERSONAL_DATA_FORGOTTEN_EVENT
                    ? { retained: told.retained }
                    : {}),
                  ...(tenantWide
                    ? { persons: disclosedTo(storage, current, currentAddress(recipients)) }
                    : {}),
                  presumed: told.presumed,
                  idempotencyKey,
                  signal,
                  ...(returns === undefined
                    ? { [port.name]: implementation }
                    : bindReturns(
                        returns,
                        port.owner,
                        { [port.name]: implementation },
                        {
                          read: async (reads) => {
                            unit.read(await keyedReturned(storage.personalKeys, reads));
                          },
                        },
                      )),
                });
              },
              timeoutMs: policies.timeoutMs,
              subject: `recipient ${recipient}`,
              clock,
            }),
        }),
    );
  },
});

export interface RecipientDelivery {
  /**
   * Tells the recipient, by its `recipientKey`, of the event, through its own claim, retries and
   * dead letter, as a policy reacts: `hold` while a retry waits or another instance holds the claim.
   */
  deliver(
    recipient: string,
    event: StoredEvent,
    told?: NotifiedRecipient,
  ): Promise<ReactionOutcome>;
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
 * A recipient whose port, or whose implementation, the app has no more gives up at once, its letter
 * saying so.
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
  const letterIdOf = (recipient: string, event: StoredEvent): string =>
    deriveDeadLetterId({ kind: "recipient", handler: recipient, subject: event.id });
  return {
    deliver: (recipient, event, told) => {
      // A port no longer declared gives up at once, on the app's own settings.
      const { port } = recipientAddress(recipient);
      const { policies } = config.forAggregate(recipients.byPort[port]?.owner ?? "");
      return runAttempt({
        storage,
        key: { handler: `recipient:${recipient}`, eventId: event.id },
        retry: policies.retry,
        backoff: config.runtime.dispatcher.backoff,
        leaseMs: policies.timeoutMs * 2,
        concurrencyRetries: config.runtime.commands.concurrencyRetries,
        clock,
        pendingRetries,
        run: (unit, attempt) => notices.run({ recipient, event, attempt, told, within: unit }),
        giveUp: async (unit, error, attempts, errorType: DeadLetterErrorType) => {
          const now = clock.now().toISOString();
          const id = letterIdOf(recipient, event);
          const person = personOf(event);
          await unit.deadLetterStore.add({
            id,
            kind: "recipient",
            handler: recipient,
            eventId: event.id,
            eventType: event.type,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            person,
            errorType,
            ...(await sealError({
              error,
              person,
              keys: storage.personalKeys,
              places: letterPlaces({ id, person }),
            })),
            attempts,
            firstFailedAt: now,
            lastFailedAt: now,
          });
        },
        gaveUp: (attempts, errorType, error) => {
          deadLettered({ kind: "recipient", handler: recipient, errorType });
          logger.warn("recipient notice dead-lettered", {
            recipient,
            eventId: event.id,
            letterId: letterIdOf(recipient, event),
            errorType,
            attempts,
            error,
          });
        },
        willRetry: (attempts, error) => {
          logger.warn("recipient notice failed; will retry", {
            recipient,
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
    const addressOf = currentAddress(recipients);
    const held = new Set<string>();
    let done = events.length;
    let behind: ReadonlySet<string> | undefined;
    for (const [index, event] of events.entries()) {
      const notices = noticesOf(event);
      if (notices.length === 0) continue;
      behind ??= new Set(
        (await storage.recipients.declared())
          .filter(isPresumed)
          .filter(({ caughtUpThrough, presumedThrough }) => caughtUpThrough < presumedThrough)
          .map((declared) => recipientKey(addressOf(declared))),
      );
      for (const notice of notices) {
        const key = recipientKey(addressOf(notice));
        if (held.has(key)) continue;
        if (behind.has(key) || (await delivery.deliver(recipientKey(notice), event)) === "hold") {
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

// A port still behind that no port of the app names would never run its catch-up, and what its
// recipients were still to be told would be lost. One whose implementation is gone runs it, each
// notice a dead letter that says so.
export const checkCatchUpsNamed: CheckCatchUpsNamedFunction = ({ declared, recipients }) => {
  const orphaned = declared.filter(
    ({ port, caughtUpThrough, presumedThrough }) =>
      caughtUpThrough < presumedThrough && recipients.byPort[port] === undefined,
  );
  if (orphaned.length === 0) return;
  throw new ConfigurationError(
    `No port of the app declares or names in sendsPersonalData.formerly these ports, still to be told, presumed, of what came before they were declared: ${[...new Set(orphaned.map(({ port }) => port))].join(", ")}. Keep each declared, or named in sendsPersonalData.formerly of the port that took it over, until bounda status no longer says it is catching up`,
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
 * to it, presumed, in order, before any later one is; one it holds stops it for this pass. One
 * renamed to another declared already is told under its former name, of what its own declaration
 * names, until the store joins the two.
 */
export const createRecipientCatchUp: CreateRecipientCatchUpFunction = ({
  recipients,
  delivery,
  storage,
  batchSize,
}) => ({
  sweep: async () => {
    let told = 0;
    const declarations = (await storage.recipients.declared()).filter(isPresumed);
    for (const declared of declarations) {
      if (declared.caughtUpThrough >= declared.presumedThrough) continue;
      if (recipients.byPort[declared.port] === undefined) continue;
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
          if ((await delivery.deliver(recipientKey(declared), event, notice)) === "hold") {
            through = event.position - 1;
            break;
          }
          told += 1;
        }
        if (events.length === batchSize) through = event.position;
      }
      await storage.recipients.caughtUp(declared, through);
    }
    // The store joins a former declaration to its successor's once neither is behind.
    const addressOf = currentAddress(recipients);
    const caughtUp = await storage.recipients.declared();
    for (const former of caughtUp) {
      if (former.implementation === null) continue;
      const address = { port: former.port, implementation: former.implementation };
      const { port, implementation } = addressOf(address);
      if (port === former.port && implementation === former.implementation) continue;
      const held = caughtUp.find(
        (each) => each.port === port && each.implementation === implementation,
      );
      if (held !== undefined && mergedDeclaration(former, held) === null) continue;
      await storage.transact((transaction) =>
        transaction.recipients.rename({
          from: address,
          to: { port, implementation },
        }),
      );
    }
    return told;
  },
});
