import type { LegalRegime } from "../../modules/data-location.ts";
import {
  COUNTRY_CODES,
  type CountryCode,
  RECIPIENT_KINDS,
  type RecipientKind,
} from "../../modules/recipient.ts";
import { isObject, type KeptRecipient } from "./kept-recipient.ts";

interface SaidRecipient<Safeguard extends string, Decision> {
  readonly kind: RecipientKind;
  readonly transfer: {
    readonly safeguard: Safeguard;
    readonly article: string;
    readonly regime: LegalRegime;
    readonly partialAdequacy: Decision | null;
  } | null;
}

export interface KeptTransferArgs<Safeguard extends string, Field extends string> {
  // The article of each safeguard the law knows.
  readonly articles: Readonly<Record<Safeguard, string>>;
  // What the law tells of a partial adequacy decision, each a text, in the order it is kept in:
  // nothing for a law that has none.
  readonly decision: readonly Field[];
}

type DecisionOf<Field extends string> = [Field] extends [never]
  ? never
  : Readonly<Record<Field, string>>;

export interface KeptTransferFunction {
  <Safeguard extends string, Field extends string>(
    args: KeptTransferArgs<Safeguard, Field>,
  ): KeptRecipient<SaidRecipient<Safeguard, DecisionOf<Field>>>;
}

const isText = (value: unknown): value is string => typeof value === "string";

const isKind = (value: unknown): value is RecipientKind =>
  RECIPIENT_KINDS.includes(value as RecipientKind);

// How a store keeps a recipient of a law that says who it is and the transfer sending it data is.
export const keptTransfer: KeptTransferFunction = <Safeguard extends string, Field extends string>({
  articles,
  decision: fields,
}: KeptTransferArgs<Safeguard, Field>) => {
  type Decision = DecisionOf<Field>;
  type Transfer = NonNullable<SaidRecipient<Safeguard, Decision>["transfer"]>;

  const decisionOf = (value: object): Decision =>
    Object.fromEntries(
      fields.map((field): [string, unknown] => [field, Reflect.get(value, field)]),
    ) as Decision;

  // `undefined` when it is no decision, and below no transfer, which must not be read as none.
  const partialAdequacyOf = (value: unknown): Decision | null | undefined => {
    if (value === null) return null;
    if (!isObject(value) || fields.length === 0) return undefined;
    const decision = decisionOf(value);
    return fields.every((field) => isText(Reflect.get(decision, field))) ? decision : undefined;
  };

  const transferOf = (value: unknown): Transfer | null | undefined => {
    if (value === null) return null;
    if (!isObject(value)) return undefined;
    const safeguard: unknown = Reflect.get(value, "safeguard");
    const article: unknown = Reflect.get(value, "article");
    const regime: unknown = Reflect.get(value, "regime");
    const partialAdequacy = partialAdequacyOf(Reflect.get(value, "partialAdequacy"));
    return isText(safeguard) &&
      Object.hasOwn(articles, safeguard) &&
      isText(article) &&
      isText(regime) &&
      partialAdequacy !== undefined
      ? {
          safeguard: safeguard as Safeguard,
          article,
          regime: regime as LegalRegime,
          partialAdequacy,
        }
      : undefined;
  };

  return {
    told: ({ kind, transfer }) => ({
      kind,
      transfer:
        transfer === null
          ? null
          : {
              safeguard: transfer.safeguard,
              article: transfer.article,
              regime: transfer.regime,
              partialAdequacy:
                transfer.partialAdequacy === null ? null : decisionOf(transfer.partialAdequacy),
            },
    }),
    read: (said) => {
      const kind: unknown = Reflect.get(said, "kind");
      const transfer = transferOf(Reflect.get(said, "transfer"));
      return isKind(kind) && transfer !== undefined ? { kind, transfer } : null;
    },
  };
};

interface NamingCountry<Safeguard extends string, Decision> {
  readonly kind: RecipientKind;
  readonly transfer:
    | (NonNullable<SaidRecipient<Safeguard, Decision>["transfer"]> & {
        readonly country: CountryCode;
      })
    | null;
}

export interface KeptTransferToCountryFunction {
  <Safeguard extends string, Field extends string>(
    args: KeptTransferArgs<Safeguard, Field>,
  ): KeptRecipient<NamingCountry<Safeguard, DecisionOf<Field>>>;
}

const isCountry = (value: unknown): value is CountryCode =>
  COUNTRY_CODES.includes(value as CountryCode);

// The same, of a law that has the country each transfer goes to named.
export const keptTransferToCountry: KeptTransferToCountryFunction = (args) => {
  const kept = keptTransfer(args);
  return {
    told: (said) => {
      const { kind, transfer } = kept.told(said);
      return {
        kind,
        transfer:
          transfer === null || said.transfer === null
            ? null
            : { ...transfer, country: said.transfer.country },
      };
    },
    read: (said) => {
      const read = kept.read(said);
      if (read === null || read.transfer === null)
        return read === null ? null : { kind: read.kind, transfer: null };
      const country: unknown = Reflect.get(Reflect.get(said, "transfer") as object, "country");
      return isCountry(country)
        ? { kind: read.kind, transfer: { ...read.transfer, country } }
        : null;
    },
  };
};
