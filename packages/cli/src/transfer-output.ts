import type { CountryCode, LegalRegime, UkPartialAdequacy } from "@bounda-dev/core";

export interface Transfer {
  readonly safeguard: string;
  readonly article: string;
  readonly regime: LegalRegime;
  // Of a law that has it named: `null` where only the regime is known.
  readonly country?: CountryCode | null;
  // Every law's decision has these; the GDPR's also has where it is published.
  readonly partialAdequacy: UkPartialAdequacy | null;
}

export interface FormatTransferFunction {
  (transfer: Transfer, holder: keyof typeof HOLDERS): string;
}

const HOLDERS = { recipient: "the recipient", provider: "the provider keeping it" } as const;

// Named by the country the law has named, or by the regime the data goes to, not its location: data
// kept in "fedramp" goes to the US.
// A partial decision names whom it covers and what to verify of the recipient, or of the provider
// that keeps a store, as the transfer rests on it only while that holds.
export const formatTransfer: FormatTransferFunction = (
  { safeguard, article, regime, country, partialAdequacy },
  holder,
) =>
  `transferred ${regime === "anywhere" ? "anywhere" : `to ${country ?? (regime === "EEA" ? "the EEA" : regime)}`} under ${safeguard} (article ${article})${
    partialAdequacy === null
      ? ""
      : `, on ${partialAdequacy.decision}, for ${partialAdequacy.covers} alone: verify ${HOLDERS[holder]} is ${partialAdequacy.condition}`
  }`;
