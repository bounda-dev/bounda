import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalDataRedactedPayload } from "../../modules/bounda-events.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import { recordedOf } from "../aggregate/as-stored.ts";
import type { Subscriber } from "../dispatch/delivery.ts";
import { actedBy } from "../shared/causation.ts";

export const FORGET_LEDGER_SUBSCRIBER: "forget-ledger" = "forget-ledger";

export interface IsForgettingFunction {
  (event: StoredEvent): boolean;
}

export const isForgetting: IsForgettingFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE && event.type === PERSONAL_DATA_FORGOTTEN_EVENT;

// As `bounda forgotten` reads a list: whole, or not at all.
const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const names = (value: unknown): readonly string[] => (isTextList(value) ? value : []);

export interface ForgettingEntryFunction {
  (event: StoredEvent): ForgetLedgerEntry;
}

/**
 * The entry of a `PersonalDataForgotten`, as its intention wrote it. An event written before
 * forgettings named their keys leaves `fingerprints` out, one whose reason is no longer known
 * reads as `requested`, and one that does not say it forgot only some categories forgot the person
 * as a whole. One that did asked for the categories it names, those retained included: one of
 * what an earlier forgetting retained asked for none, and is told by the keys it names.
 */
export const forgettingEntry: ForgettingEntryFunction = (event) => {
  const field = (name: string): unknown =>
    typeof event.payload === "object" && event.payload !== null
      ? Reflect.get(event.payload, name)
      : undefined;
  const fingerprints = field("fingerprints");
  const [forgotten, retained] = [field("categories"), field("retained")];
  const entry: ForgetLedgerEntry = {
    personId: event.aggregateId,
    categories:
      field("whole") === false
        ? [...names(field("categories")), ...names(field("retained"))]
        : null,
    eventId: event.id,
    forgottenAt: event.timestamp,
    reason: field("reason") === "retention" ? "retention" : "requested",
    ...actedBy(event.metadata.actor),
    ...(isTextList(forgotten) && isTextList(retained) ? { outcome: { forgotten, retained } } : {}),
  };
  return isTextList(fingerprints) ? { ...entry, fingerprints } : entry;
};

const RESTRICTION_EVENTS: ReadonlySet<string> = new Set([
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
]);

export interface IsRestrictionChangeFunction {
  (event: StoredEvent): boolean;
}

/**
 * Whether the event records a change of a person's restrictions, which the ledger keeps too.
 */
export const isRestrictionChange: IsRestrictionChangeFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE && RESTRICTION_EVENTS.has(event.type);

export interface RestrictionEntryFunction {
  (event: StoredEvent): ForgetLedgerEntry;
}

/**
 * The entry of a change of restrictions its event records, with the actor its metadata names: all
 * the ledger holds of a lift or its announcement, which write none before they commit.
 */
export const restrictionEntry: RestrictionEntryFunction = (event) => ({
  personId: event.aggregateId,
  categories: null,
  eventId: event.id,
  forgottenAt: event.timestamp,
  reason: "requested",
  restriction: { type: event.type, payload: event.payload } as LedgerRestriction,
  ...actedBy(event.metadata.actor),
});

export interface IsRedactionFunction {
  (event: StoredEvent): boolean;
}

export const isRedaction: IsRedactionFunction = (event) =>
  event.aggregateType === BOUNDA_AGGREGATE && event.type === PERSONAL_DATA_REDACTED_EVENT;

export interface RedactionEntryFunction {
  (event: StoredEvent): ForgetLedgerEntry;
}

/**
 * The entry of a redaction, with the events and fields it reached, which a restore that lost it
 * seals again.
 */
export const redactionEntry: RedactionEntryFunction = (event) => ({
  personId: event.aggregateId,
  categories: null,
  eventId: event.id,
  forgottenAt: event.timestamp,
  reason: "requested",
  // As recorded, not as a read hands them out.
  redaction: { events: (recordedOf(event).payload as PersonalDataRedactedPayload).events },
  ...actedBy(event.metadata.actor),
});

const entryOf = (event: StoredEvent): ForgetLedgerEntry => {
  if (isForgetting(event)) return forgettingEntry(event);
  return isRedaction(event) ? redactionEntry(event) : restrictionEntry(event);
};

export interface LedgerEntriesArgs {
  readonly events: readonly StoredEvent[];
  /**
   * `null` keeps every entry.
   */
  readonly keepForMs: number | null;
  readonly now: Date;
}

export interface LedgerEntriesFunction {
  (args: LedgerEntriesArgs): readonly ForgetLedgerEntry[];
}

/**
 * The entries of the forgettings, changes of restrictions and redactions among `events`, but those
 * already older than `keepFor`, which a prune would remove anyway.
 */
export const ledgerEntries: LedgerEntriesFunction = ({ events, keepForMs, now }) =>
  events
    .filter((event) => isForgetting(event) || isRestrictionChange(event) || isRedaction(event))
    .filter(
      (event) => keepForMs === null || Date.parse(event.timestamp) + keepForMs > now.getTime(),
    )
    .map(entryOf);

export interface CreateLedgerOutboxArgs {
  readonly ledger: ForgetLedger;
  readonly keepForMs: number | null;
  readonly clock: Clock;
}

export interface CreateLedgerOutboxFunction {
  (args: CreateLedgerOutboxArgs): Subscriber;
}

/**
 * Follows the global stream from its first event and appends every `PersonalDataForgotten`, every
 * change of restrictions and every redaction to the ledger, a batch at a time: the event store is
 * the outbox, behind the intention each writes before it commits and the copy appended as the
 * commit returns, which a process that stops between the two never appends, and for what was
 * committed before the ledger was configured. Each entry it appends is committed, which marks
 * the intention so: one the database lacks from then on was undone by a restore. A
 * batch the ledger refuses is delivered again, and so is every batch after a restored database
 * rolls the checkpoint back, which the ledger takes as the entries it holds already.
 */
export const createLedgerOutbox: CreateLedgerOutboxFunction = ({ ledger, keepForMs, clock }) => ({
  name: FORGET_LEDGER_SUBSCRIBER,
  kind: "forget-ledger",
  handles: (event) => isForgetting(event) || isRestrictionChange(event) || isRedaction(event),
  process: async (events) => {
    const entries = ledgerEntries({ events, keepForMs, now: clock.now() });
    if (entries.length > 0) await ledger.append(entries);
    return events.length;
  },
});
