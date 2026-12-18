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
    kind: "processor",
    country: "US",
  };
  const transfer = {
    safeguard: "standard-contractual-clauses",
    article: "46(2)(c)",
    regime: "US",
    partialAdequacy: null,
  } as const;

  it("reads a disclosure with its transfer as it was kept, whatever the lists say now", () => {
    const kept = { ...identity, transfer: { ...transfer, regime: "EEA" }, category: "contact" };
    expect(ledgerDisclosureOf({ ...kept, extra: 1 })).toEqual(kept);
    // A partial decision as it was kept, though a later one would read otherwise.
    const { safeguard, ...told } = PARTIAL_ADEQUACY.US;
    const decision = { ...told, condition: "as kept" };
    const partial = {
      ...identity,
      transfer: { safeguard, article: "45", regime: "US", partialAdequacy: decision },
      category: "contact",
    };
    expect(
      ledgerDisclosureOf({
        ...partial,
        transfer: { ...partial.transfer, partialAdequacy: { ...decision, extra: 1 } },
      }),
    ).toEqual(partial);
    expect(
      ledgerDisclosureOf({ ...identity, country: "FR", transfer: null, category: "c" }),
    ).toEqual({ ...identity, country: "FR", transfer: null, category: "c" });
  });

  it("reads a disclosure kept on adequacy when a declaration still wrote it, and the scope of a partial decision beside it", () => {
    const { safeguard: scope, ...decision } = PARTIAL_ADEQUACY.US;
    const adequacy = { safeguard: "adequacy", article: "45" };
    const before = {
      ...identity,
      transfer: { ...adequacy, regime: "US", partialAdequacy: { scope, ...decision } },
      category: "contact",
    };
    expect(ledgerDisclosureOf(before)).toEqual({
      ...before,
      transfer: { ...adequacy, regime: "US", partialAdequacy: decision },
    });
    const whole = {
      ...identity,
      country: "CH",
      transfer: { ...adequacy, regime: "CH", partialAdequacy: null },
      category: "contact",
    };
    expect(ledgerDisclosureOf(whole)).toEqual(whole);
  });

  it("reads nothing of a disclosure written before it kept its transfer, whatever its safeguard says: no transfer is derived from the country as the lists read it now", () => {
    for (const safeguard of ["standard-contractual-clauses", "adequacy", null, undefined]) {
      expect(ledgerDisclosureOf({ ...identity, safeguard, category: "contact" })).toBeNull();
    }
    expect(ledgerDisclosureOf({ ...identity, category: "contact" })).toBeNull();
  });

  it("reads nothing else", () => {
    const whole = { ...identity, transfer, category: "contact" };
    for (const field of ["port", "recipient", "kind", "country", "category"]) {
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
      expect(ledgerDisclosureOf({ ...whole, transfer: kept })).toBeNull();
    }
  });
});
