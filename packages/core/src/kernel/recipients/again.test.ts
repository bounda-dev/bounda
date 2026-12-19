import { beforeEach, describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../../adapter/storage/forget-ledger.ts";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import {
  PARTIAL_ADEQUACY,
  type RecipientLaws,
  type RecipientTransfer,
} from "../../modules/recipient.ts";
import { discloseAgain, disclosureHeld } from "./again.ts";
import type { CurrentAddressFunction } from "./build.ts";

const SCC: RecipientTransfer = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

// The laws of a recipient whose transfer is `transfer`.
const under = (transfer: RecipientTransfer | null): RecipientLaws => ({
  gdpr: { kind: "processor", transfer },
});

const disclosure: LedgerDisclosure = {
  port: "customer.mailer",
  implementation: "mailchimp",
  recipient: "Mailchimp",
  laws: under(SCC),
  country: "US",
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
    safeguard: "data-privacy-framework",
    article: "45",
    regime: "US",
    partialAdequacy: PARTIAL_ADEQUACY.US,
  };
  const held = (transfer: RecipientTransfer | null, firstAt = "2026-01-01T00:00:00.000Z") => [
    {
      person: "c-1",
      ...disclosure,
      laws: under(transfer),
      firstAt,
      lastAt: "2026-03-01T00:00:00.000Z",
    },
  ];
  const of = (transfer: RecipientTransfer | null): LedgerDisclosure => ({
    ...disclosure,
    laws: under(transfer),
  });
  // No port renamed.
  const same: CurrentAddressFunction = (address) => address;

  it("holds a disclosure kept under the same identity and transfer, whenever it was recorded", () => {
    expect(disclosureHeld(held(adequacy), of(adequacy), same)).toBe(true);
    expect(disclosureHeld(held(adequacy), of({ ...adequacy }), same)).toBe(true);
    expect(disclosureHeld(held(adequacy, "2026-09-01T00:00:00.000Z"), of(adequacy), same)).toBe(
      true,
    );
    expect(disclosureHeld(held(null), of(null), same)).toBe(true);
  });

  it("holds none under another transfer, whenever it was recorded: a later transfer is a disclosure of its own", () => {
    for (const firstAt of ["2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"]) {
      for (const transfer of [
        { ...adequacy, article: "45(1)" },
        { ...adequacy, regime: "EEA" },
        { ...adequacy, partialAdequacy: null },
        { ...adequacy, partialAdequacy: { ...PARTIAL_ADEQUACY.US, condition: "changed" } },
        { ...adequacy, safeguard: "standard-contractual-clauses" },
        null,
      ] as const) {
        expect(disclosureHeld(held(transfer, firstAt), of(adequacy), same), `${firstAt}`).toBe(
          false,
        );
      }
      expect(disclosureHeld(held(adequacy, firstAt), of(null), same)).toBe(false);
      // One made before the app declared a law that tells it a transfer, or none.
      const before = held(null, firstAt).map((kept) => ({ ...kept, laws: {} }));
      expect(disclosureHeld(before, of(null), same)).toBe(false);
    }
  });

  it("holds one made by a port since renamed, under the key it was made by or the one it goes by now", () => {
    const renamed: CurrentAddressFunction = (address) =>
      address.port === disclosure.port ? { ...address, port: "customer.newsletter" } : address;
    const through = (port: string) => held(adequacy).map((kept) => ({ ...kept, port }));
    // Not moved yet, as a frozen tenant's store keeps it until it thaws.
    expect(disclosureHeld(through(disclosure.port), of(adequacy), renamed)).toBe(true);
    // Moved by the start that declared the rename, and after the two declarations join.
    expect(disclosureHeld(through("customer.newsletter"), of(adequacy), renamed)).toBe(true);
    expect(disclosureHeld(through("customer.newsletter"), of(adequacy), same)).toBe(false);
    expect(disclosureHeld(through("customer.crm"), of(adequacy), renamed)).toBe(false);
  });

  it("holds one that names no implementation, as a ledger of the app's own kept it before disclosures did", () => {
    const { implementation: _, ...unnamed } = of(null);
    expect(disclosureHeld([], unnamed as LedgerDisclosure, same)).toBe(true);
    expect(disclosureHeld([], of(null), same)).toBe(false);
  });

  it("holds none of another port, recipient, kind, country or category", () => {
    for (const other of [
      { port: "customer.crm" },
      { recipient: "Brevo" },
      { laws: { gdpr: { kind: "third-party", transfer: adequacy } } },
      { country: "CA" },
      { category: "profile" },
    ] as const) {
      expect(
        disclosureHeld(
          held(adequacy).map((kept) => ({ ...kept, ...other })),
          of(adequacy),
          same,
        ),
        JSON.stringify(other),
      ).toBe(false);
    }
  });
});

// Every port keeps the key it was given.
const same: CurrentAddressFunction = (address) => address;

describe("discloseAgain", () => {
  it("records a disclosure kept under a key its port had before a rename under the key it has now, once", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const renamed: CurrentAddressFunction = (address) =>
      address.port === "customer.mailer" ? { ...address, port: "customer.newsletter" } : address;
    const again = () =>
      discloseAgain({
        storage,
        concurrencyRetries: 0,
        addressOf: renamed,
        entry: entry("c-1", at),
      });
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
        addressOf: same,
        entry: entry("c-1", at),
      }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      {
        person: "c-1",
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        laws: disclosure.laws,
        country: "US",
        category: "contact",
        firstAt: at,
        lastAt: at,
      },
    ]);
    expect(await storage.personalKeys.recordedCategories()).toEqual(["contact"]);
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        addressOf: same,
        entry: entry("c-1", at),
      }),
    ).toBe(false);
  });

  it("records a disclosure again beside the one the store holds under another transfer, the first time of which is before the entry's or the very same millisecond", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const adequacy: RecipientTransfer = {
      safeguard: "data-privacy-framework",
      article: "45",
      regime: "US",
      partialAdequacy: PARTIAL_ADEQUACY.US,
    };
    const lost = { ...disclosure, laws: under(adequacy) };
    // What an adequacy decision changed alone since, and what else tells transfers apart.
    const changes = [
      ["partial", { ...adequacy, partialAdequacy: null }],
      ["regime", { ...adequacy, regime: "EEA" }],
      ["article", { ...adequacy, article: "45(1)" }],
      ["safeguard", SCC],
    ] as const;
    for (const [name, before] of changes) {
      for (const firstAt of ["2026-01-01T00:00:00.000Z", at]) {
        const person = `c-${name}-${firstAt === at ? "same" : "earlier"}`;
        await storage.transact((transaction) =>
          transaction.recipients.disclose(
            [{ person, ...disclosure, laws: under(before) }],
            firstAt,
          ),
        );
        const again = () =>
          discloseAgain({
            storage,
            concurrencyRetries: 0,
            addressOf: same,
            entry: { ...entry(person, at), disclosure: lost },
          });
        expect(await again(), person).toBe(true);
        expect(await again(), person).toBe(false);
        expect(
          (await storage.recipients.disclosures(person)).map(({ laws, firstAt: first }) => [
            laws.gdpr?.transfer,
            first,
          ]),
          person,
        ).toEqual(
          expect.arrayContaining([
            [before, firstAt],
            [adequacy, at],
          ]),
        );
        expect(await storage.recipients.disclosures(person), person).toHaveLength(2);
      }
    }
  });

  it("records a recipient in the European Economic Area with no safeguard", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const inEea = {
      ...entry("c-1", at),
      disclosure: { ...disclosure, country: "FR", laws: under(null) },
    };
    expect(
      await discloseAgain({ storage, concurrencyRetries: 0, addressOf: same, entry: inEea }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      expect.objectContaining({ country: "FR", laws: under(null) }),
    ]);
  });

  it("records the transfer the ledger kept, though the lists would derive another now", async () => {
    const at = "2026-02-01T00:00:00.000Z";
    const kept = { ...disclosure, laws: under({ ...SCC, regime: "EEA" }) };
    expect(
      await discloseAgain({
        storage,
        concurrencyRetries: 0,
        addressOf: same,
        entry: { ...entry("c-1", at), disclosure: kept },
      }),
    ).toBe(true);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      expect.objectContaining({ laws: kept.laws }),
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
      discloseAgain({ storage, concurrencyRetries: 0, addressOf: same, entry: entry(person, at) });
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
