import { PRIVACY_LAWS, type PrivacyLaw } from "../../modules/law.ts";
import {
  type GdprRecipient,
  type PartialAdequacy,
  RECIPIENT_KINDS,
  type RecipientKind,
  type RecipientLaws,
  type RecipientTransfer,
  TRANSFER_ARTICLES,
} from "../../modules/recipient.ts";

const transferTold = (transfer: RecipientTransfer | null): RecipientTransfer | null =>
  transfer === null
    ? null
    : {
        safeguard: transfer.safeguard,
        article: transfer.article,
        regime: transfer.regime,
        partialAdequacy:
          transfer.partialAdequacy === null
            ? null
            : {
                decision: transfer.partialAdequacy.decision,
                celex: transfer.partialAdequacy.celex,
                covers: transfer.partialAdequacy.covers,
                condition: transfer.partialAdequacy.condition,
              },
      };

export interface RecipientLawsTextFunction {
  (laws: RecipientLaws): string;
}

// One text per set of laws, whatever order the laws and their fields were built in: a store keys
// and compares recipients by it.
export const recipientLawsText: RecipientLawsTextFunction = (laws) =>
  JSON.stringify(
    Object.fromEntries(
      (Object.entries(laws) as [PrivacyLaw, GdprRecipient][])
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([law, { kind, transfer }]) => [law, { kind, transfer: transferTold(transfer) }]),
    ),
  );

const isText = (value: unknown): value is string => typeof value === "string";

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSafeguard = (value: unknown): value is RecipientTransfer["safeguard"] =>
  isText(value) && Object.hasOwn(TRANSFER_ARTICLES, value);

const isKind = (value: unknown): value is RecipientKind =>
  RECIPIENT_KINDS.includes(value as RecipientKind);

const PARTIAL_ADEQUACY_FIELDS = ["decision", "celex", "covers", "condition"] as const;

const partialAdequacyOf = (value: unknown): PartialAdequacy | null | undefined => {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const [decision, celex, covers, condition]: unknown[] = PARTIAL_ADEQUACY_FIELDS.map((field) =>
    Reflect.get(value, field),
  );
  return isText(decision) && isText(celex) && isText(covers) && isText(condition)
    ? { decision, celex, covers, condition }
    : undefined;
};

// `undefined` when it is no transfer, which must not be read as none.
const transferOf = (value: unknown): RecipientTransfer | null | undefined => {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const safeguard: unknown = Reflect.get(value, "safeguard");
  const article: unknown = Reflect.get(value, "article");
  const regime: unknown = Reflect.get(value, "regime");
  const partialAdequacy = partialAdequacyOf(Reflect.get(value, "partialAdequacy"));
  return isSafeguard(safeguard) &&
    isText(article) &&
    isText(regime) &&
    partialAdequacy !== undefined
    ? { safeguard, article, regime: regime as RecipientTransfer["regime"], partialAdequacy }
    : undefined;
};

export interface StoredRecipientLawsOfFunction {
  (value: unknown): RecipientLaws | null;
}

// What a store kept of a recipient's laws, as parsed back: `null` when it is not that, or names a
// law this code does not admit, which a store must not read as a law that said nothing.
export const storedRecipientLawsOf: StoredRecipientLawsOfFunction = (value) => {
  if (!isObject(value)) return null;
  const laws: [string, GdprRecipient][] = [];
  for (const [law, said] of Object.entries(value) as [string, unknown][]) {
    if (!PRIVACY_LAWS.includes(law as PrivacyLaw) || !isObject(said)) return null;
    const kind: unknown = Reflect.get(said, "kind");
    const transfer = transferOf(Reflect.get(said, "transfer"));
    if (!isKind(kind) || transfer === undefined) return null;
    laws.push([law, { kind, transfer }]);
  }
  return Object.fromEntries(laws);
};
