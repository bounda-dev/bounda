import {
  type GdprRecipient,
  type PartialAdequacy,
  RECIPIENT_KINDS,
  type RecipientKind,
  type RecipientTransfer,
  TRANSFER_ARTICLES,
} from "../../modules/recipient.ts";
import { isObject, type KeptRecipient } from "./kept-recipient.ts";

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

const isText = (value: unknown): value is string => typeof value === "string";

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

export const gdprKeptRecipient: KeptRecipient<GdprRecipient> = {
  told: ({ kind, transfer }) => ({ kind, transfer: transferTold(transfer) }),
  read: (said) => {
    const kind: unknown = Reflect.get(said, "kind");
    const transfer = transferOf(Reflect.get(said, "transfer"));
    return isKind(kind) && transfer !== undefined ? { kind, transfer } : null;
  },
};
