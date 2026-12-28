import { describe, expect, it } from "vitest";
import type { LandedForgetLedgerEntry } from "./forget-ledger.ts";
import { ledgerEntryAheadOf } from "./forget-ledger-fields.ts";

const AT = "2026-11-01T00:00:00.000Z";

// Every field the contract has, so a field it gains fails to compile here until it is set.
const whole: Required<LandedForgetLedgerEntry> = {
  personId: "c-1",
  categories: null,
  eventId: "e-1",
  forgottenAt: AT,
  reason: "requested",
  fingerprints: ["k-1"],
  restriction: {
    type: "ProcessingRestrictionLiftAnnounced",
    payload: {
      personId: "c-1",
      grounds: ["legal-claims"],
      categories: null,
      liftsAt: AT,
      lifts: [],
      replaces: [],
    },
  },
  actor: "officer-1",
  redaction: { events: [] },
  disclosure: {
    port: "customer.mailer",
    implementation: "acme-mail",
    recipient: "Acme Mail",
    laws: { gdpr: { kind: "processor", transfer: null } },
    country: "DE",
    category: "default",
  },
  committed: false,
  reached: { position: 1, generation: 0 },
  appliedAgain: { eventId: "e-0", forgottenAt: AT, committed: true },
  endedMoves: [{ acceptedAt: AT, category: "contact", records: ["e-1"] }],
  origins: [{ category: "contact", field: "event:order.Placed:address", from: [null, "k-0"] }],
  waitsForLift: true,
  outcome: { forgotten: ["contact"], retained: ["orders"] },
  landed: 1,
};

describe("ledgerEntryAheadOf", () => {
  it("reads whole every field of the ledger's contract, and each change of restrictions it has", () => {
    expect(ledgerEntryAheadOf(whole)).toBeNull();
    for (const type of [
      "ProcessingRestricted",
      "ProcessingRestrictionLiftAnnounced",
      "ProcessingRestrictionLifted",
    ]) {
      expect(ledgerEntryAheadOf({ ...whole, restriction: { type, payload: {} } })).toBeNull();
    }
  });

  it("names a field the contract lacks, and the type of a change of restrictions it lacks", () => {
    expect(ledgerEntryAheadOf({ ...whole, consent: { purpose: "marketing" } })).toEqual({
      field: "consent",
      type: null,
    });
    expect(ledgerEntryAheadOf({ ...whole, consent: null })).toEqual({
      field: "consent",
      type: null,
    });
    expect(
      ledgerEntryAheadOf({ ...whole, restriction: { type: "ProcessingRestrictionPaused" } }),
    ).toEqual({ field: "restriction.type", type: "ProcessingRestrictionPaused" });
    // A field the entry inherits is no field of its own.
    expect(ledgerEntryAheadOf({ ...whole, restriction: { type: "toString" } })).toEqual({
      field: "restriction.type",
      type: "toString",
    });
  });

  it("reads a field left undefined as absent, and leaves alone what a field holds but a restriction's type", () => {
    expect(ledgerEntryAheadOf({ ...whole, consent: undefined })).toBeNull();
    expect(
      ledgerEntryAheadOf({
        ...whole,
        appliedAgain: { ...whole.appliedAgain, by: "ops" },
        reached: { ...whole.reached, at: AT },
        restriction: { ...whole.restriction, payload: { ...whole.restriction.payload, x: 1 } },
      }),
    ).toBeNull();
    for (const restriction of [null, "ProcessingRestricted", { payload: {} }, { type: 3 }]) {
      expect(ledgerEntryAheadOf({ ...whole, restriction })).toBeNull();
    }
  });
});
