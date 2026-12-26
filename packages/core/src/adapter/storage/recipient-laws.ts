import type { PrivacyLaw } from "../../modules/law.ts";
import type { LawStatements } from "../../modules/law-statements.ts";
import type { RecipientLaws } from "../../modules/recipient.ts";
import { gdprKeptRecipient } from "./gdpr-recipient.ts";
import { isObject, type KeptRecipient } from "./kept-recipient.ts";

const KEPT: { readonly [Law in PrivacyLaw]: KeptRecipient<LawStatements[Law]["recipient"]> } = {
  gdpr: gdprKeptRecipient,
};

const isLaw = (name: string): name is PrivacyLaw => Object.hasOwn(KEPT, name);

// A law Bounda does not admit, which only its own tests bring, has no way of its own to be kept.
const told = <Law extends PrivacyLaw>(law: Law, said: LawStatements[Law]["recipient"]) =>
  isLaw(law) ? KEPT[law].told(said) : said;

export interface RecipientLawsTextFunction {
  (laws: RecipientLaws): string;
}

// One text per set of laws, whatever order the laws and their fields were built in: a store keys
// and compares recipients by it.
export const recipientLawsText: RecipientLawsTextFunction = (laws) =>
  JSON.stringify(
    Object.fromEntries(
      (Object.entries(laws) as [PrivacyLaw, LawStatements[PrivacyLaw]["recipient"]][])
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([law, said]) => [law, told(law, said)]),
    ),
  );

export interface StoredRecipientLawsOfFunction {
  (value: unknown): RecipientLaws | null;
}

// What a store kept of a recipient's laws, as parsed back: `null` when it is not that, or names a
// law this code does not admit, which a store must not read as a law that said nothing.
export const storedRecipientLawsOf: StoredRecipientLawsOfFunction = (value) => {
  if (!isObject(value)) return null;
  const laws: [string, LawStatements[PrivacyLaw]["recipient"]][] = [];
  for (const [law, said] of Object.entries(value) as [string, unknown][]) {
    const read = isLaw(law) && isObject(said) ? KEPT[law].read(said) : null;
    if (read === null) return null;
    laws.push([law, read]);
  }
  return Object.fromEntries(laws);
};
