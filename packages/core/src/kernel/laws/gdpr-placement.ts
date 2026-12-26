import { ConfigurationError } from "../../contracts/errors.ts";
import {
  isAdequate,
  type LegalRegime,
  partialAdequacyOf,
  regimeOf,
} from "../../modules/data-location.ts";
import {
  PARTIAL_ADEQUACY,
  STORE_SAFEGUARDS,
  type StoreSafeguard,
  TRANSFER_ARTICLES,
} from "../../modules/recipient.ts";
import type { LawReading } from "./law.ts";

const listed = (safeguards: readonly StoreSafeguard[]): string =>
  safeguards
    .map((safeguard) => `"${safeguard}" (article ${TRANSFER_ARTICLES[safeguard]})`)
    .join(", ");

const SAFEGUARDS = listed(STORE_SAFEGUARDS);
const PARTIAL: ReadonlySet<string> = new Set(
  Object.values(PARTIAL_ADEQUACY).map(({ safeguard }) => safeguard),
);
// Those any country takes: a partial decision's is its country's alone.
const OTHER_SAFEGUARDS = STORE_SAFEGUARDS.filter((safeguard) => !PARTIAL.has(safeguard));

const isStoreSafeguard = (value: unknown): value is StoreSafeguard =>
  STORE_SAFEGUARDS.some((safeguard) => safeguard === value);

type ReadStoreSafeguard = LawReading<"gdpr", unknown, unknown>["storeSafeguard"];

export const gdprStoreSafeguard: ReadStoreSafeguard = ({ path, safeguard }) => {
  if (safeguard === undefined || isStoreSafeguard(safeguard)) return;
  throw new ConfigurationError(
    safeguard === "derogation"
      ? `${path} rests keeping its data abroad on a derogation, which article 49 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of ${SAFEGUARDS}`
      : safeguard === "adequacy"
        ? `${path} declares the safeguard "adequacy", which its location says: remove it where an adequacy decision covers the whole country, and where one covers some recipients alone, declare the safeguard that names it, one of ${listed(STORE_SAFEGUARDS.filter((known) => PARTIAL.has(known)))}`
        : `${path} declares the safeguard ${JSON.stringify(safeguard)}, which is none of ${SAFEGUARDS}`,
  );
};

const regimeText = (regime: LegalRegime): string =>
  regime === "EEA"
    ? "in the European Economic Area"
    : regime === "anywhere"
      ? "anywhere in the world"
      : `in the country ${regime}`;

type KeepsUnderSafeguard = LawReading<"gdpr", unknown, unknown>["keepsUnderSafeguard"];

export const gdprKeepsUnderSafeguard: KeepsUnderSafeguard = (storage, location) => {
  const regime = regimeOf(location);
  return regime !== regimeOf(storage) && !isAdequate(regime);
};

type ReadPlacement = LawReading<"gdpr", unknown, unknown>["placement"];

export const gdprPlacement: ReadPlacement = ({ path, storage, location, safeguard, fix }) => {
  const home = regimeOf(storage);
  const regime = regimeOf(location);
  const kept = `${path} keeps its data in ${JSON.stringify(location)}`;
  if (regime === home) {
    if (safeguard === undefined) return;
    throw new ConfigurationError(
      `${kept} under a safeguard, and storage keeps the app's in ${JSON.stringify(storage)}, both ${regimeText(home)}, so keeping it there is no transfer: remove its safeguard`,
    );
  }
  if (isAdequate(regime)) {
    if (safeguard === undefined) return;
    throw new ConfigurationError(
      regime === "EEA"
        ? `${kept} under a safeguard, ${regimeText(regime)}, so keeping it there is no transfer out of it: remove its safeguard`
        : `${kept} under a safeguard, and an adequacy decision of the European Commission covers the country ${regime} whole: remove its safeguard`,
    );
  }
  const partial = partialAdequacyOf(regime);
  if (safeguard !== undefined) {
    if (OTHER_SAFEGUARDS.some((other) => other === safeguard) || safeguard === partial?.safeguard) {
      return;
    }
  }
  const declared =
    safeguard === undefined
      ? "without a safeguard"
      : `under the safeguard ${JSON.stringify(safeguard)}, which names the adequacy decision of another country`;
  const decision =
    partial === null
      ? `no adequacy decision of the European Commission covers data kept ${regimeText(regime)}`
      : `the adequacy decision for data kept ${regimeText(regime)}, ${partial.decision}, is for ${partial.covers} alone`;
  const named =
    partial === null
      ? `declare its safeguard beside its location, one of ${listed(OTHER_SAFEGUARDS)}`
      : `once you verified the provider keeping it is ${partial.condition}, declare safeguard: ${JSON.stringify(partial.safeguard)} beside its location, or declare one of ${listed(OTHER_SAFEGUARDS)}`;
  throw new ConfigurationError(
    `${kept} ${declared}, storage keeps the app's in ${JSON.stringify(storage)}, ${regimeText(home)}, and ${decision}: ${named}, or keep it where the storage is and ${fix(storage)}`,
  );
};
