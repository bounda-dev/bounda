import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { DeclaredRecipient } from "../../adapter/storage/recipient-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataForgottenPayload,
  type PersonalDataRedactedPayload,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  type ProcessingRestrictedPayload,
  type ProcessingRestrictionLiftAnnouncedPayload,
  type ProcessingRestrictionLiftedPayload,
} from "../../modules/bounda-events.ts";
import type { NotifiedRecipient } from "../../modules/recipient.ts";
import type { StoredCategoryName } from "../personal-data/categories.ts";

/**
 * One of the runtime's events recipients are told of, with its payload as it would be appended.
 */
export type RecipientEvent =
  | {
      readonly type: typeof PERSONAL_DATA_FORGOTTEN_EVENT;
      readonly payload: PersonalDataForgottenPayload;
    }
  | {
      readonly type: typeof PROCESSING_RESTRICTED_EVENT;
      readonly payload: ProcessingRestrictedPayload;
    }
  | {
      readonly type: typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT;
      readonly payload: ProcessingRestrictionLiftAnnouncedPayload;
    }
  | {
      readonly type: typeof PROCESSING_RESTRICTION_LIFTED_EVENT;
      readonly payload: ProcessingRestrictionLiftedPayload;
    }
  | {
      readonly type: typeof PERSONAL_DATA_REDACTED_EVENT;
      readonly payload: PersonalDataRedactedPayload;
    };

/**
 * The event types recipients are told of.
 */
export const RECIPIENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
]);

export interface Touched {
  // `null` for every category.
  readonly categories: readonly string[] | null;
  readonly retained: readonly string[];
}

export interface TouchedByFunction {
  (event: RecipientEvent): Touched;
}

/**
 * The categories an event of the runtime's touches: those it forgets, restricts, lifts or redacts,
 * and those a forgetting kept under an erasure exemption instead.
 */
export const touchedBy: TouchedByFunction = (event) => {
  switch (event.type) {
    case PERSONAL_DATA_FORGOTTEN_EVENT:
      return {
        categories: [...event.payload.categories, ...event.payload.expired],
        retained: event.payload.retained,
      };
    default:
      return { categories: event.payload.categories, retained: [] };
  }
};

export const within = (
  received: ReadonlySet<string>,
  touched: readonly string[] | null,
): string[] =>
  [...received].filter((category) => touched === null || touched.includes(category)).sort();

export interface PresumedOfFunction {
  (
    transaction: Pick<StorageTransaction, "recipients" | "eventStore">,
    personId: string,
    portOf: (port: string) => string,
  ): Promise<Map<string, Set<string>>>;
}

/**
 * The categories each port may hold of the person unrecorded, by the key it goes by now: those its
 * declarations name, for a port declared, or presumed again after a restore, once the person's data
 * already existed, but those a forgetting told it to erase since, under any key it had.
 */
export const presumedOf: PresumedOfFunction = async (transaction, personId, portOf) => {
  const declared = (await transaction.recipients.declared()).filter(
    ({ presumedThrough }) => presumedThrough > 0,
  );
  if (declared.length === 0) return new Map();
  const first = (await transaction.eventStore.firstPositions([personId])).get(personId);
  if (first === undefined) return new Map();
  const rows = declared.filter(({ presumedThrough }) => first <= presumedThrough);
  if (rows.length === 0) return new Map();
  const { events } = await transaction.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return presumedFrom(rows, events, portOf);
};

export interface PresumedOfManyFunction {
  (
    transaction: Pick<StorageTransaction, "eventStore">,
    persons: readonly string[],
    recipients: readonly DeclaredRecipient[],
    portOf: (port: string) => string,
  ): Promise<ReadonlyMap<string, Map<string, Set<string>>>>;
}

// `presumedOf` of each of `persons`, in two reads of the event store however many they are, with
// the declared recipients read already.
export const presumedOfMany: PresumedOfManyFunction = async (
  transaction,
  persons,
  recipients,
  portOf,
) => {
  const presumed = new Map<string, Map<string, Set<string>>>();
  for (const person of persons) presumed.set(person, new Map());
  const declared = recipients.filter(({ presumedThrough }) => presumedThrough > 0);
  if (declared.length === 0) return presumed;
  // The persons some recipient is presumed to hold data of, by the declarations that presume it.
  const held = new Map<string, readonly DeclaredRecipient[]>();
  for (const [person, position] of await transaction.eventStore.firstPositions(persons)) {
    const rows = declared.filter(({ presumedThrough }) => position <= presumedThrough);
    if (rows.length > 0) held.set(person, rows);
  }
  if (held.size === 0) return presumed;
  const streams = await transaction.eventStore.loadMany({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateIds: [...held.keys()],
  });
  for (const [person, rows] of held) {
    presumed.set(person, presumedFrom(rows, streams.get(person) ?? [], portOf));
  }
  return presumed;
};

// What each declaration presumes, by the key its port goes by now, but what a forgetting told the
// port to erase after the declaration's presumption ends: from then on, what the port received is
// recorded. One told before it may have been followed by data the port received unrecorded.
const presumedFrom = (
  rows: readonly DeclaredRecipient[],
  events: readonly StoredEvent[],
  portOf: (port: string) => string,
): Map<string, Set<string>> => {
  const forgettings = events.filter(({ type }) => type === PERSONAL_DATA_FORGOTTEN_EVENT);
  const presumed = new Map<string, Set<string>>();
  for (const { port: key, categories, presumedThrough } of rows) {
    const port = portOf(key);
    const left = new Set(categories);
    for (const told of forgettings) {
      if (told.position <= presumedThrough) continue;
      const { recipients = [] } = told.payload as PersonalDataForgottenPayload;
      for (const recipient of recipients) {
        if (portOf(recipient.port) !== port) continue;
        for (const category of recipient.categories) left.delete(category);
      }
    }
    presumed.set(port, new Set([...(presumed.get(port) ?? []), ...left]));
  }
  return presumed;
};

export interface AddressedFunction {
  <Event extends RecipientEvent>(
    transaction: Pick<StorageTransaction, "recipients" | "eventStore">,
    event: Event,
    portOf: (port: string) => string,
  ): Promise<Event["payload"]>;
}

/**
 * The payload with the recipients to tell of the event, none when there is no one to tell: every port a disclosure of the person was
 * recorded to, and every port declared after the person's data already existed, which may have
 * received it unrecorded, each by the key it goes by now, with the categories it received that the
 * event touches. Read in
 * the transaction that appends the event, so a disclosure recorded meanwhile is either among them
 * or refused for coming after it. A forgetting removes the disclosures of what it forgot: the
 * event keeps who is told.
 */
export const addressed: AddressedFunction = async (transaction, event, portOf) => {
  const { personId } = event.payload;
  const recorded = new Map<string, Set<string>>();
  for (const { port: key, category } of await transaction.recipients.disclosures(personId)) {
    const port = portOf(key);
    recorded.set(port, (recorded.get(port) ?? new Set()).add(category));
  }
  const presumed = await presumedOf(transaction, personId, portOf);
  const touched = touchedBy(event);
  const recipients: NotifiedRecipient[] = [];
  for (const port of [...new Set([...recorded.keys(), ...presumed.keys()])].sort()) {
    const known = recorded.get(port) ?? new Set<string>();
    const received = new Set([...known, ...(presumed.get(port) ?? [])]);
    const categories = within(received, touched.categories);
    const retained = within(received, touched.retained);
    if (categories.length === 0 && retained.length === 0) continue;
    recipients.push({
      port,
      categories: categories as StoredCategoryName[],
      retained: retained as StoredCategoryName[],
      presumed: ![...categories, ...retained].some((category) => known.has(category)),
    });
  }
  if (event.type === PERSONAL_DATA_FORGOTTEN_EVENT) {
    await transaction.recipients.forget(personId, [
      ...event.payload.categories,
      ...event.payload.expired,
    ]);
  }
  return recipients.length === 0 ? event.payload : { ...event.payload, recipients };
};
