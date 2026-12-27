import { CCPA_RECIPIENT_KINDS } from "../../modules/ccpa.ts";
import { FADP_TRANSFER_ARTICLES } from "../../modules/fadp-transfer.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { LawStatements } from "../../modules/law-statements.ts";
import { LGPD_TRANSFER_ARTICLES } from "../../modules/lgpd-transfer.ts";
import { type RecipientLaws, TRANSFER_ARTICLES } from "../../modules/recipient.ts";
import { UK_TRANSFER_ARTICLES } from "../../modules/uk-transfer.ts";
import { isObject, type KeptRecipient } from "./kept-recipient.ts";
import { keptTransfer, keptTransferToCountry } from "./kept-transfer.ts";

const KEPT: { readonly [Law in PrivacyLaw]: KeptRecipient<LawStatements[Law]["recipient"]> } = {
  gdpr: keptTransfer({
    articles: TRANSFER_ARTICLES,
    decision: ["decision", "celex", "covers", "condition"],
  }),
  "uk-gdpr": keptTransfer({
    articles: UK_TRANSFER_ARTICLES,
    decision: ["decision", "covers", "condition"],
  }),
  fadp: keptTransferToCountry({
    articles: FADP_TRANSFER_ARTICLES,
    decision: ["decision", "covers", "condition"],
  }),
  lgpd: keptTransferToCountry({ articles: LGPD_TRANSFER_ARTICLES, decision: [] }),
  ccpa: {
    told: ({ kind }) => ({ kind, transfer: null }),
    read: (said) => {
      const kind = CCPA_RECIPIENT_KINDS.find((word) => word === Reflect.get(said, "kind"));
      return kind === undefined || Reflect.get(said, "transfer") !== null
        ? null
        : { kind, transfer: null };
    },
  },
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
