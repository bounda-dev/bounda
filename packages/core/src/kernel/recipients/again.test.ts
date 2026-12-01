import { beforeEach, describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../../adapter/storage/forget-ledger.ts";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import { PARTIAL_ADEQUACY, type RecipientTransfer } from "../../modules/recipient.ts";
import { discloseAgain, disclosureHeld } from "./again.ts";

const SCC: RecipientTransfer = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

const disclosure: LedgerDisclosure = {
  port: "customer.mailer",
  recipient: "Mailchimp",
  kind: "processor",
  country: "US",
  transfer: SCC,
  category: "contact",
};

const entry = (
  personId: string,
  forgottenAt: string,
): ForgetLedgerEntry & { readonly disclosure: LedgerDisclosure } => ({
  personId,
  categories: null,
  eventId: `disclosed-${personId}`,
  forgottenAt,
  reason: "requested",
  disclosure,
});

let storage: Storage;

const forget = async (
  person: string,
  timestamp: string,
  categories: readonly string[],
  expired: readonly string[] = [],
  type = "PersonalDataForgotten",
): Promise<void> => {
  await storage.transact(async (transaction) => {
    const { version } = await transaction.eventStore.load({
      aggregateType: "bounda",
      aggregateId: person,
    });
    await transaction.eventStore.append({
      aggregateType: "bounda",
      aggregateId: person,
      expectedVersion: version,
      events: [
        {
          id: `${type}-${person}-${version + 1}`,
          aggregateType: "bounda",
          aggregateId: person,
          version: version + 1,
          type,
          payload: { personId: person, categories, expired, retained: [] },
          timestamp,
          metadata: testMetadata,
          person,
        },
      ],
    });
  });
};

beforeEach(async () => {
  storage = await memory().createStorage();
});

describe("disclosureHeld", () => {
  const adequacy: RecipientTransfer = {
    safeguard: "adequacy",
    article: "45",
    regime: "US",
    partialAdequacy: PARTIAL_ADEQUACY.US,
  };
  const at = "2026-02-01T00:00:00.000Z";
  const held = (transfer: RecipientTransfer | null, firstAt = "2026-01-01T00:00:00.000Z") => [
    { person: "c-1", ...disclosure, transfer, firstAt, lastAt: "2026-03-01T00:00:00.000Z" },
  ];
  const of = (transfer: RecipientTransfer | null) => ({
    forgottenAt: at,
    disclosure: { ...disclosure, transfer },
  });

  it("holds a disclosure kept under the same identity and transfer, whenever it was recorded", () => {
    expect(disclosureHeld(held(adequacy), of(adequacy))).toBe(true);
    expect(disclosureHeld(held(adequacy), of({ ...adequacy }))).toBe(true);
    expect(disclosureHeld(held(null), of(null))).toBe(true);
  });

  it("holds none under another transfer recorded at another time: a later transfer is a disclosure of its own", () => {
    for (const transfer of [
      { ...adequacy, article: "45(1)" },
      { ...adequacy, regime: "EEA" },
      { ...adequacy, partialAdequacy: null },
      { ...adequacy, safeguard: "standard-contractual-clauses" },
      null,
    ] as const) {
      expect(disclosureHeld(held(transfer), of(adequacy))).toBe(false);
    }
    expect(disclosureHeld(held(adequacy), of(null))).toBe(false);
  });

  it("holds one under the same safeguard first recorded when the entry was written, which the ledger derived the rest of", () => {
    for (const transfer of [
      { ...adequacy, article: "45(1)" },
      { ...adequacy, regime: "EEA" },
      { ...adequacy, partialAdequacy: null },
    ] as const) {
      expect(disclosureHeld(held(transfer, at), of(adequacy))).toBe(true);
    }
    expect(
      disclosureHeld(
        held({ ...adequacy, safeguard: "standard-contractual-clauses" }, at),
        of(adequacy),
      ),
    ).toBe(false);
    expect(disclosureHeld(held(null, at), of(adequacy))).toBe(false);
    expect(disclosureHeld(held(adequacy, at), of(null))).toBe(false);
  });

  it("holds none of another port, recipient, kind, country or category", () => {
    for (const other of [
      { port: "customer.crm" },
      { recipient: "Brevo" },
      { kind: "third-party" },
      { country: "CA" },
      { category: "profile" },
    ]) {
      expect(
        disclosureHeld(
          held(adequacy, at).map((kept) => ({ ...kept, ...other })),
          of(adequacy),
        ),
        JSON.stringify(other),
      ).toBe(false);
    }
  });
});

// Every port keeps the key it was given.
const same = (port: string): string => port;

describe("discloseAgain", () => {
  it("records a disclosure kept under a key its port had before a rename under the key it has now, once", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const renamed = (port: string): string =>
      port === "customer.mailer" ? "customer.newsletter" : port;
    const again = () =>
      discloseAgain({ storage, concurrencyRetries: 0, portOf: renamed, entry: entry("c-1", at) });
    expect(await again()).toBe(true);
    expect(await again()).toBe(false);
    expect((await storage.recipients.disclosures("c-1")).map(({ port }) => port)).toEqual([
      "customer.newsletter",
    ]);
  });

  it("records a disclosure the store lost, at its first time, and resolves whether it did", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        portOf: same,
        entry: entry("c-1", at),
      }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      {
        person: "c-1",
        port: "customer.mailer",
        recipient: "Mailchimp",
        kind: "processor",
        country: "US",
        transfer: disclosure.transfer,
        category: "contact",
        firstAt: at,
        lastAt: at,
      },
    ]);
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        portOf: same,
        entry: entry("c-1", at),
      }),
    ).toBe(false);
  });

  it("records a disclosure the store holds under another transfer beside it, and leaves one it holds under the safeguard it recorded when the entry was written", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const later = { ...SCC, regime: "EEA" } as const;
    await storage.transact((transaction) =>
      transaction.recipients.disclose(
        [{ person: "c-1", ...disclosure, transfer: later }],
        "2026-01-01T00:00:00.000Z",
      ),
    );
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        portOf: same,
        entry: entry("c-1", at),
      }),
    ).toBe(true);
    expect((await storage.recipients.disclosures("c-1")).map(({ transfer }) => transfer)).toEqual([
      later,
      SCC,
    ]);
    await storage.transact((transaction) =>
      transaction.recipients.disclose([{ person: "c-2", ...disclosure, transfer: later }], at),
    );
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        portOf: same,
        entry: entry("c-2", at),
      }),
    ).toBe(false);
    expect(await storage.recipients.disclosures("c-2")).toEqual([
      expect.objectContaining({ transfer: later }),
    ]);
  });

  it("records a disclosure again beside the one the store holds when an adequacy decision changed only the regime or the partial decision since, as a disclosure of its own", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const adequacy: RecipientTransfer = {
      safeguard: "adequacy",
      article: "45",
      regime: "US",
      partialAdequacy: PARTIAL_ADEQUACY.US,
    };
    const lost = { ...disclosure, transfer: adequacy };
    const changes = [
      ["c-partial", { ...adequacy, partialAdequacy: null }],
      ["c-regime", { ...adequacy, regime: "EEA" }],
    ] as const;
    for (const [person, before] of changes) {
      // Held from before the entry, as a later decision makes it: the entry is a disclosure of its own.
      await storage.transact((transaction) =>
        transaction.recipients.disclose(
          [{ person, ...disclosure, transfer: before }],
          "2026-01-01T00:00:00.000Z",
        ),
      );
      const again = () =>
        discloseAgain({
          storage,
          concurrencyRetries: 0,
          portOf: same,
          entry: { ...entry(person, at), disclosure: lost },
        });
      expect(await again()).toBe(true);
      expect(await again()).toBe(false);
      expect(
        (await storage.recipients.disclosures(person)).map(({ transfer, firstAt }) => [
          transfer,
          firstAt,
        ]),
      ).toEqual([
        [before, "2026-01-01T00:00:00.000Z"],
        [adequacy, at],
      ]);
    }
  });

  it("records a recipient in the European Economic Area with no safeguard", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const inEea = {
      ...entry("c-1", at),
      disclosure: { ...disclosure, country: "FR", transfer: null },
    };
    expect(
      await discloseAgain({ storage, concurrencyRetries: 0, portOf: same, entry: inEea }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      expect.objectContaining({ country: "FR", transfer: null }),
    ]);
  });

  it("records the transfer the ledger kept, though the lists would derive another now", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const kept = { ...disclosure, transfer: { ...SCC, regime: "EEA" } } as const;
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        portOf: same,
        entry: { ...entry("c-1", at), disclosure: kept },
      }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      expect.objectContaining({ transfer: kept.transfer }),
    ]);
  });

  it("leaves one a later forgetting of its category told and removed, and no other's", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    await forget("c-1", "2026-02-02T00:00:00.000Z", ["contact"]);
    await forget("c-2", "2026-02-02T00:00:00.000Z", [], ["contact"]);
    await forget("c-3", "2026-01-01T00:00:00.000Z", ["contact"]);
    await forget("c-4", "2026-02-02T00:00:00.000Z", ["invoices"]);
    await forget("c-5", "2026-02-02T00:00:00.000Z", ["contact"], [], "ProcessingRestricted");
    await forget("c-6", at, ["contact"]);
    const again = async (person: string) =>
      discloseAgain({ storage, concurrencyRetries: 0, portOf: same, entry: entry(person, at) });
    expect(await again("c-1")).toBe(false);
    expect(await again("c-2")).toBe(false);
    expect(await again("c-6")).toBe(false);
    expect(await again("c-3")).toBe(true);
    expect(await again("c-4")).toBe(true);
    expect(await again("c-5")).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([]);
    expect(await storage.recipients.disclosures("c-3")).toHaveLength(1);
  });
});
