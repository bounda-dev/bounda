import {
  type PartialAdequacy,
  type RecipientTransfer,
  TRANSFER_SAFEGUARDS,
  type TransferSafeguard,
} from "../../modules/recipient.ts";

export interface TransferTextFunction {
  (transfer: RecipientTransfer | null): string | null;
}

// One text per transfer, whatever order its fields were built in: a store keys and compares
// transfers by it.
export const transferText: TransferTextFunction = (transfer) =>
  transfer === null
    ? null
    : JSON.stringify({
        safeguard: transfer.safeguard,
        article: transfer.article,
        regime: transfer.regime,
        partialAdequacy:
          transfer.partialAdequacy === null
            ? null
            : {
                scope: transfer.partialAdequacy.scope,
                decision: transfer.partialAdequacy.decision,
                celex: transfer.partialAdequacy.celex,
                covers: transfer.partialAdequacy.covers,
                condition: transfer.partialAdequacy.condition,
              },
      });

export interface StoredTransferOfFunction {
  (value: unknown): RecipientTransfer | null | undefined;
}

const isText = (value: unknown): value is string => typeof value === "string";

const isSafeguard = (value: unknown): value is TransferSafeguard =>
  TRANSFER_SAFEGUARDS.includes(value as TransferSafeguard);

const PARTIAL_ADEQUACY_FIELDS = ["scope", "decision", "celex", "covers", "condition"] as const;

const partialAdequacyOf = (value: unknown): PartialAdequacy | null | undefined => {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const [scope, decision, celex, covers, condition]: unknown[] = PARTIAL_ADEQUACY_FIELDS.map(
    (field) => Reflect.get(value, field),
  );
  return isText(scope) && isText(decision) && isText(celex) && isText(covers) && isText(condition)
    ? { scope, decision, celex, covers, condition }
    : undefined;
};

// A transfer a store kept, as parsed back: `undefined` when it is not one, which the store must not
// read as no transfer.
export const storedTransferOf: StoredTransferOfFunction = (value) => {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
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
