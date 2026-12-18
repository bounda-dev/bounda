import type { StorageTransaction } from "../../adapter/adapter.ts";
import {
  type DeclaredRecipient,
  type RecipientAddress,
  recipientAddress,
  recipientKey,
} from "../../adapter/storage/recipient-store.ts";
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
import type { CurrentAddressFunction } from "./build.ts";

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

/**
 * A declaration whose recipient may hold data sent before it was declared.
 */
export type PresumedRecipient = DeclaredRecipient & RecipientAddress;

export interface IsPresumedFunction {
  (declared: DeclaredRecipient): declared is PresumedRecipient;
}

export const isPresumed: IsPresumedFunction = (declared): declared is PresumedRecipient =>
  declared.implementation !== null && declared.presumedThrough > 0;

export interface PresumedOfFunction {
  (
    transaction: Pick<StorageTransaction, "recipients" | "eventStore">,
    personId: string,
    addressOf: CurrentAddressFunction,
  ): Promise<Map<string, Set<string>>>;
}

/**
 * The categories the recipient of each implementation may hold of the person unrecorded, by the
 * `recipientKey` of its address now: those its declaration names, for one declared, or presumed
 * again after a restore, once the person's data already existed, but those a forgetting told it to
 * erase since, under any address it had.
 */
export const presumedOf: PresumedOfFunction = async (transaction, personId, addressOf) => {
  const declared = (await transaction.recipients.declared()).filter(isPresumed);
  if (declared.length === 0) return new Map();
  const first = (await transaction.eventStore.firstPositions([personId])).get(personId);
  if (first === undefined) return new Map();
  const rows = declared.filter(({ presumedThrough }) => first <= presumedThrough);
  if (rows.length === 0) return new Map();
  const { events } = await transaction.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return presumedFrom(rows, events, addressOf);
};

export interface PresumedOfManyFunction {
  (
    transaction: Pick<StorageTransaction, "eventStore">,
    persons: readonly string[],
    recipients: readonly DeclaredRecipient[],
    addressOf: CurrentAddressFunction,
  ): Promise<ReadonlyMap<string, Map<string, Set<string>>>>;
}

// `presumedOf` of each of `persons`, in two reads of the event store however many they are, with
// the declared recipients read already.
export const presumedOfMany: PresumedOfManyFunction = async (
  transaction,
  persons,
  recipients,
  addressOf,
) => {
  const presumed = new Map<string, Map<string, Set<string>>>();
  for (const person of persons) presumed.set(person, new Map());
  const declared = recipients.filter(isPresumed);
  if (declared.length === 0) return presumed;
  // The persons some recipient is presumed to hold data of, by the declarations that presume it.
  const held = new Map<string, readonly PresumedRecipient[]>();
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
    presumed.set(person, presumedFrom(rows, streams.get(person) ?? [], addressOf));
  }
  return presumed;
};

// What each declaration presumes, by its address now, but what a forgetting told its recipient to
// erase after the presumption ends: from then on, what it received is recorded. One told before it
// may have been followed by data it received unrecorded.
const presumedFrom = (
  rows: readonly PresumedRecipient[],
  events: readonly StoredEvent[],
  addressOf: CurrentAddressFunction,
): Map<string, Set<string>> => {
  const forgettings = events.filter(({ type }) => type === PERSONAL_DATA_FORGOTTEN_EVENT);
  const presumed = new Map<string, Set<string>>();
  for (const row of rows) {
    const { categories, presumedThrough } = row;
    const key = recipientKey(addressOf(row));
    const left = new Set(categories);
    for (const told of forgettings) {
      if (told.position <= presumedThrough) continue;
      const { recipients = [] } = told.payload as PersonalDataForgottenPayload;
      for (const recipient of recipients) {
        if (recipientKey(addressOf(recipient)) !== key) continue;
        for (const category of recipient.categories) left.delete(category);
      }
    }
    presumed.set(key, new Set([...(presumed.get(key) ?? []), ...left]));
  }
  return presumed;
};

export interface AddressedFunction {
  <Event extends RecipientEvent>(
    transaction: Pick<StorageTransaction, "recipients" | "eventStore">,
    event: Event,
    addressOf: CurrentAddressFunction,
  ): Promise<Event["payload"]>;
}

/**
 * The payload with the recipients to tell of the event, none when there is no
 * one to tell: that of every implementation a disclosure of the person was recorded through, chosen
 * now or not, and of every one first declared after the person's data already existed, which may
 * have received it unrecorded, each by its address now, with the categories it received that the
 * event touches. Read in the transaction that appends the event, so a disclosure recorded meanwhile
 * is either among them or refused for coming after it. A forgetting removes the disclosures of what
 * it forgot: the event keeps who is told.
 */
export const addressed: AddressedFunction = async (transaction, event, addressOf) => {
  const { personId } = event.payload;
  const recorded = new Map<string, Set<string>>();
  for (const disclosure of await transaction.recipients.disclosures(personId)) {
    const key = recipientKey(addressOf(disclosure));
    recorded.set(key, (recorded.get(key) ?? new Set()).add(disclosure.category));
  }
  const presumed = await presumedOf(transaction, personId, addressOf);
  const touched = touchedBy(event);
  const recipients: NotifiedRecipient[] = [];
  for (const key of [...new Set([...recorded.keys(), ...presumed.keys()])].sort()) {
    const known = recorded.get(key) ?? new Set<string>();
    const received = new Set([...known, ...(presumed.get(key) ?? [])]);
    const categories = within(received, touched.categories);
    const retained = within(received, touched.retained);
    if (categories.length === 0 && retained.length === 0) continue;
    recipients.push({
      ...recipientAddress(key),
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
