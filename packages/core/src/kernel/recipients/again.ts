import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../../adapter/storage/forget-ledger.ts";
import type { StoredDisclosure } from "../../adapter/storage/recipient-store.ts";
import { transferText } from "../../adapter/storage/recipient-transfer.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import { transactRetrying } from "../personal-data/transact.ts";

export interface DiscloseAgainArgs {
  readonly storage: Pick<Storage, "transact">;
  readonly concurrencyRetries: number;
  readonly entry: ForgetLedgerEntry & { readonly disclosure: LedgerDisclosure };
  // The key the port the disclosure was made through goes by now: a rename moved the store's
  // disclosures to it, so one recorded again under the key it had would be told twice.
  readonly portOf: (port: string) => string;
}

export interface DiscloseAgainFunction {
  (args: DiscloseAgainArgs): Promise<boolean>;
}

export interface ForgottenSinceFunction {
  (
    events: readonly StoredEvent[],
    entry: Pick<ForgetLedgerEntry, "forgottenAt"> & { readonly disclosure: LedgerDisclosure },
  ): boolean;
}

// Whether the person's events hold a forgetting of the disclosure's category at or after it, which
// told the recipient and removed it from the store.
export const forgottenSince: ForgottenSinceFunction = (events, { forgottenAt, disclosure }) =>
  events.some((event) => {
    if (event.type !== PERSONAL_DATA_FORGOTTEN_EVENT || event.timestamp < forgottenAt) {
      return false;
    }
    const { categories, expired } = event.payload as PersonalDataForgottenPayload;
    return ([...categories, ...expired] as readonly string[]).includes(disclosure.category);
  });

export interface DisclosureHeldFunction {
  (
    held: readonly StoredDisclosure[],
    disclosure: LedgerDisclosure,
    // The key the entry's port goes by now.
    portOf: (port: string) => string,
  ): boolean;
}

// Whether the store holds the entry's disclosure: under its identity and its whole transfer. Any
// other transfer, one that differs in the regime or the partial adequacy decision alone included,
// is a disclosure of its own, whenever it was first recorded. Its port is the one it was made by,
// as a store not yet moved past a rename keeps it, or the one that port goes by now, where the
// start that declared the rename moved it. One a ledger of the app's own kept from before
// disclosures named their implementation is taken as held: nothing says which one to record it under.
export const disclosureHeld: DisclosureHeldFunction = (held, disclosure, portOf) =>
  typeof disclosure.implementation !== "string" ||
  held.some(
    (each) =>
      (each.port === disclosure.port || each.port === portOf(disclosure.port)) &&
      each.implementation === disclosure.implementation &&
      each.recipient === disclosure.recipient &&
      each.kind === disclosure.kind &&
      each.country === disclosure.country &&
      each.category === disclosure.category &&
      transferText(each.transfer) === transferText(disclosure.transfer),
  );

/**
 * Records again a disclosure the ledger holds and the store lost, at the time it was first
 * recorded, and resolves whether it did: unless the store holds it, or a forgetting of its
 * category came after it, whose event told the recipient already and which removed it.
 */
export const discloseAgain: DiscloseAgainFunction = ({
  storage,
  concurrencyRetries,
  entry: given,
  portOf,
}) =>
  transactRetrying({
    storage,
    concurrencyRetries,
    work: async (transaction) => {
      const entry = {
        ...given,
        disclosure: { ...given.disclosure, port: portOf(given.disclosure.port) },
      };
      const { personId, forgottenAt, disclosure } = entry;
      const { events } = await transaction.eventStore.load({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
      });
      if (
        forgottenSince(events, entry) ||
        disclosureHeld(await transaction.recipients.disclosures(personId), given.disclosure, portOf)
      ) {
        return false;
      }
      await transaction.personalKeys.recordCategories([disclosure.category]);
      const added = await transaction.recipients.disclose(
        [{ person: personId, ...disclosure }],
        forgottenAt,
      );
      return added.length > 0;
    },
  });
