import {
  isAdequate,
  type LegalRegime,
  partialAdequacyOf,
  regimeOf,
} from "../../modules/data-location.ts";
import type { StoreTransfer } from "../../modules/gdpr.ts";
import {
  type CountryCode,
  PARTIAL_ADEQUACY,
  type PartialAdequacy,
  RECIPIENT_KINDS,
  type RecipientKind,
  type RecipientTransfer,
  type StoreSafeguard,
  TRANSFER_ARTICLES,
  TRANSFER_SAFEGUARDS,
  type TransferSafeguard,
} from "../../modules/recipient.ts";
import type { LawReading, PlacedStore } from "./law.ts";

export interface TransferToFunction {
  <Safeguard extends TransferSafeguard>(
    regime: LegalRegime,
    safeguard: Safeguard | undefined,
  ): (RecipientTransfer & { readonly safeguard: "adequacy" | Safeguard }) | null;
}

const partialAdequacyFor = (regime: LegalRegime, safeguard: string): PartialAdequacy | null => {
  const partial = partialAdequacyOf(regime);
  if (partial === null || partial.safeguard !== safeguard) return null;
  const { decision, celex, covers, condition } = partial;
  return { decision, celex, covers, condition };
};

// What keeping or sending data under a regime rests on: `null` when it is no transfer, in the
// European Economic Area, and when nothing declared allows it, which every start refuses, but a
// former store's nothing checks.
export const transferTo: TransferToFunction = (regime, safeguard) => {
  if (regime === "EEA") return null;
  const ground = safeguard ?? (isAdequate(regime) ? "adequacy" : null);
  if (ground === null) return null;
  return {
    safeguard: ground,
    article: TRANSFER_ARTICLES[ground],
    regime,
    partialAdequacy: partialAdequacyFor(regime, ground),
  };
};

const regimeIn = (country: CountryCode): LegalRegime =>
  regimeOf(country.toLowerCase() as Lowercase<CountryCode>);

export interface RecipientTransferOfFunction {
  (country: CountryCode, safeguard: TransferSafeguard | undefined): RecipientTransfer | null;
}

export const recipientTransferOf: RecipientTransferOfFunction = (country, safeguard) =>
  transferTo(regimeIn(country), safeguard);

const listed = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(", ");

const PARTIAL_SAFEGUARDS: ReadonlySet<string> = new Set(
  Object.values(PARTIAL_ADEQUACY).map(({ safeguard }) => safeguard),
);
// Those any country takes: a partial decision's is its country's alone.
const OTHER_SAFEGUARDS: readonly TransferSafeguard[] = TRANSFER_SAFEGUARDS.filter(
  (safeguard) => !PARTIAL_SAFEGUARDS.has(safeguard),
);

type TakesSafeguard = LawReading<"gdpr", unknown, unknown>["takesSafeguard"];

export const gdprTakesSafeguard: TakesSafeguard = (country) => !isAdequate(regimeIn(country));

type ReadRecipient = LawReading<"gdpr", unknown, unknown>["recipient"];

export const gdprRecipient: ReadRecipient = ({ kind, country, safeguard, fail }) => {
  if (!RECIPIENT_KINDS.includes(kind as RecipientKind)) {
    fail(`recipient.kind ${JSON.stringify(kind)} is none of ${listed(RECIPIENT_KINDS)}`);
  }
  const regime = regimeIn(country);
  const told = {
    kind: kind as RecipientKind,
    transfer: recipientTransferOf(country, safeguard as TransferSafeguard | undefined),
  };
  if (regime === "EEA") {
    if (safeguard === undefined) return told;
    fail(
      `recipient.country ${country} is in the European Economic Area, so it takes no safeguard: remove it`,
    );
  }
  if (isAdequate(regime)) {
    if (safeguard === undefined) return told;
    fail(
      `an adequacy decision of the European Commission covers recipient.country ${country} whole, so it takes no safeguard: remove it`,
    );
  }
  if (OTHER_SAFEGUARDS.includes(safeguard as TransferSafeguard)) return told;
  const partial = partialAdequacyOf(regime);
  if (partial !== null && safeguard === partial.safeguard) return told;
  const written =
    safeguard === undefined ? "" : `, and recipient.safeguard is ${JSON.stringify(safeguard)}`;
  return fail(
    partial === null
      ? `recipient.country ${country} is outside the European Economic Area and no adequacy decision of the European Commission covers it${written}: declare the safeguard the transfer rests on, one of ${listed(OTHER_SAFEGUARDS)}`
      : `recipient.country ${country} has an adequacy decision, ${partial.decision}, for ${partial.covers} alone${written}: once you verified the recipient is ${partial.condition}, declare safeguard: ${JSON.stringify(partial.safeguard)}, or the one the transfer rests on otherwise: one of ${listed(OTHER_SAFEGUARDS)}`,
  );
};

export interface StoreTransferFunction {
  (storage: PlacedStore, store: PlacedStore): StoreTransfer | null;
}

// Nothing tells a transfer where the store or the storage declares no location.
export const storeTransfer: StoreTransferFunction = (
  { location: where },
  { location, safeguard },
) => {
  if (location === undefined || where === undefined) return null;
  const regime = regimeOf(location);
  // The start refused what is no safeguard of a store.
  return regime === regimeOf(where)
    ? null
    : transferTo(regime, safeguard as StoreSafeguard | undefined);
};
