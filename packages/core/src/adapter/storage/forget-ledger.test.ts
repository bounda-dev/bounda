import { describe, expect, it } from "vitest";
import { PARTIAL_ADEQUACY } from "../../modules/recipient.ts";
import { forgottenReasonOf, ledgerAppliedAgainOf, ledgerDisclosureOf } from "./forget-ledger.ts";

describe("ledgerAppliedAgainOf", () => {
  it("reads back the id and time of the entry a record applied, whether it was read committed, and nothing else", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(ledgerAppliedAgainOf({ eventId: "e-1", forgottenAt: at, extra: 1 })).toStrictEqual({
      eventId: "e-1",
      forgottenAt: at,
    });
    expect(
      ledgerAppliedAgainOf({ eventId: "e-1", forgottenAt: at, committed: true }),
    ).toStrictEqual({ eventId: "e-1", forgottenAt: at, committed: true });
    // Anything but `true` says nothing of it, as an entry written before it was kept.
    for (const committed of [false, "true", 1, null]) {
      expect(ledgerAppliedAgainOf({ eventId: "e-1", forgottenAt: at, committed })).toStrictEqual({
        eventId: "e-1",
        forgottenAt: at,
      });
    }
    for (const stored of [
      null,
      undefined,
      "e-1",
      7,
      { forgottenAt: at },
      { eventId: "e-1" },
      { eventId: 1, forgottenAt: at },
      { eventId: "e-1", forgottenAt: 1 },
    ]) {
      expect(ledgerAppliedAgainOf(stored)).toBeNull();
    }
  });
});

describe("forgottenReasonOf", () => {
  it("reads back every reason Bounda knows, and anything else as requested", () => {
    for (const reason of ["requested", "objection", "retention"] as const) {
      expect(forgottenReasonOf(reason)).toBe(reason);
    }
    for (const stored of [undefined, null, "", "whim", 1]) {
      expect(forgottenReasonOf(stored)).toBe("requested");
    }
  });
});

describe("ledgerDisclosureOf", () => {
  const identity = {
    port: "customer.mailer",
    implementation: "mailchimp",
    recipient: "Mailchimp",
    country: "US",
  };
  const transfer = {
    safeguard: "standard-contractual-clauses",
    article: "46(2)(c)",
    regime: "US",
    partialAdequacy: null,
  } as const;
  const under = (kept: unknown) => ({ gdpr: { kind: "processor", transfer: kept } });

  it("reads a disclosure with its laws as they were kept, whatever the lists say now", () => {
    const kept = { ...identity, laws: under({ ...transfer, regime: "EEA" }), category: "contact" };
    expect(ledgerDisclosureOf({ ...kept, extra: 1 })).toEqual(kept);
    // A partial decision as it was kept, though a later one would read otherwise.
    const { safeguard, ...told } = PARTIAL_ADEQUACY.US;
    const decision = { ...told, condition: "as kept" };
    const decided = { safeguard, article: "45", regime: "US" };
    const partial = {
      ...identity,
      laws: under({ ...decided, partialAdequacy: decision }),
      category: "contact",
    };
    expect(
      ledgerDisclosureOf({
        ...partial,
        laws: under({ ...decided, partialAdequacy: { ...decision, extra: 1 } }),
      }),
    ).toEqual(partial);
    const within = { ...identity, country: "FR", laws: under(null), category: "c" };
    expect(ledgerDisclosureOf(within)).toEqual(within);
    // Made before the app declared a law that says anything of it.
    const before = { ...identity, laws: {}, category: "c" };
    expect(ledgerDisclosureOf(before)).toEqual(before);
  });

  it("reads nothing of a disclosure written before it kept the laws, whatever its transfer says: none is derived from the country as the lists read it now", () => {
    for (const kept of [transfer, null, undefined]) {
      expect(
        ledgerDisclosureOf({
          ...identity,
          kind: "processor",
          transfer: kept,
          category: "contact",
        }),
      ).toBeNull();
    }
    expect(ledgerDisclosureOf({ ...identity, category: "contact" })).toBeNull();
  });

  it("reads nothing else", () => {
    const whole = { ...identity, laws: under(transfer), category: "contact" };
    for (const field of ["port", "implementation", "recipient", "country", "laws", "category"]) {
      expect(ledgerDisclosureOf({ ...whole, [field]: 1 })).toBeNull();
      const { [field as keyof typeof whole]: _, ...without } = whole;
      expect(ledgerDisclosureOf(without)).toBeNull();
    }
    for (const stored of [null, undefined, "disclosure", 1]) {
      expect(ledgerDisclosureOf(stored)).toBeNull();
    }
    for (const kept of [
      undefined,
      "standard-contractual-clauses",
      { ...transfer, safeguard: "trust" },
      { ...transfer, article: 46 },
      { ...transfer, regime: null },
      { safeguard: "standard-contractual-clauses", article: "46(2)(c)", regime: "US" },
      { ...transfer, partialAdequacy: "dpf" },
      ...["decision", "celex", "covers", "condition"].map((field) => ({
        ...transfer,
        partialAdequacy: { ...PARTIAL_ADEQUACY.US, [field]: 1 },
      })),
    ]) {
      expect(ledgerDisclosureOf({ ...whole, laws: under(kept) })).toBeNull();
    }
    // A law it does not admit, or one that says nothing it can read, is not one that said nothing.
    for (const laws of [
      null,
      [],
      { gdpr: null },
      { gdpr: { kind: "anyone", transfer } },
      { gdpr: { kind: "processor" } },
      { gdpr: { kind: "processor", transfer }, elsewhere: { kind: "processor", transfer } },
    ]) {
      expect(ledgerDisclosureOf({ ...whole, laws })).toBeNull();
    }
  });
});
