import { beforeEach, describe, expect, it } from "vitest";
import { PARTIAL_ADEQUACY, type RecipientTransfer } from "../../modules/recipient.ts";
import type { Storage } from "../adapter.ts";
import type { Disclosure, ForgottenRecipient } from "../storage/recipient-store.ts";
import { transferText } from "../storage/recipient-transfer.ts";

export interface RecipientStoreContractArgs {
  readonly create: () => Promise<Pick<Storage, "recipients" | "transact">>;
}

export interface RecipientStoreContractFunction {
  (args: RecipientStoreContractArgs): void;
}

const at = (day: number): string => new Date(Date.UTC(2026, 1, 1 + day)).toISOString();

const SCC: RecipientTransfer = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

const ADEQUACY: RecipientTransfer = {
  safeguard: "adequacy",
  article: "45",
  regime: "US",
  partialAdequacy: PARTIAL_ADEQUACY.US,
};

const disclosure = (overrides: Partial<Disclosure> = {}): Disclosure => ({
  person: "c-1",
  port: "customer.mailer",
  implementation: "mailchimp",
  recipient: "Mailchimp",
  kind: "processor",
  country: "US",
  transfer: SCC,
  category: "contact",
  ...overrides,
});

const counted = (overrides: Partial<ForgottenRecipient> = {}): ForgottenRecipient => ({
  port: "customer.mailer",
  implementation: "mailchimp",
  recipient: "Mailchimp",
  kind: "processor",
  country: "US",
  transfer: SCC,
  status: "disclosed",
  category: null,
  persons: 1,
  ...overrides,
});

const byCount = (a: ForgottenRecipient, b: ForgottenRecipient): number => {
  const key = (row: ForgottenRecipient) =>
    JSON.stringify([
      row.port,
      row.implementation,
      row.recipient,
      row.kind,
      row.country,
      transferText(row.transfer) ?? "",
      row.status,
      row.category ?? "",
    ]);
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
};

const forgottenOf = async (storage: Pick<Storage, "recipients">) =>
  [...(await storage.recipients.forgottenCounts())].sort(byCount);

/**
 * The behaviour every recipient store must exhibit. Call it inside a `describe` of the adapter's
 * test file with a factory that returns a fresh, empty storage.
 */
export const recipientStoreContract: RecipientStoreContractFunction = ({ create }) => {
  describe("recipient store contract", () => {
    let storage: Pick<Storage, "recipients" | "transact">;

    beforeEach(async () => {
      storage = await create();
    });

    it("knows no disclosure of a person never disclosed, nor any declared port", async () => {
      expect(await storage.recipients.disclosures("c-1")).toEqual([]);
      expect(await storage.recipients.declared()).toEqual([]);
      expect(await storage.recipients.summary()).toEqual([]);
      expect(await storage.recipients.forgottenCounts()).toEqual([]);
    });

    it("sums the forgotten persons of each identity, status and category, a transfer or category of none apart from any", async () => {
      const rows = [
        counted(),
        counted({ category: "contact" }),
        counted({ category: "contact", persons: 2 }),
        counted({ status: "presumed" }),
        counted({ transfer: null, country: "FR" }),
        counted({ transfer: null }),
        counted({ transfer: ADEQUACY }),
        counted({ kind: "joint-controller" }),
        counted({ recipient: "Brevo" }),
        counted({ implementation: "mailchimp-eu" }),
        counted({ port: "order.mailer", category: "invoices", persons: 4 }),
      ];
      await storage.recipients.countForgotten(rows);
      await storage.recipients.countForgotten([counted({ persons: 3 })]);
      await storage.recipients.countForgotten([]);
      expect(await forgottenOf(storage)).toEqual(
        [
          counted({ persons: 4 }),
          counted({ category: "contact", persons: 3 }),
          counted({ status: "presumed" }),
          counted({ transfer: null, country: "FR" }),
          counted({ transfer: null }),
          counted({ transfer: ADEQUACY }),
          counted({ kind: "joint-controller" }),
          counted({ recipient: "Brevo" }),
          counted({ implementation: "mailchimp-eu" }),
          counted({ port: "order.mailer", category: "invoices", persons: 4 }),
        ].sort(byCount),
      );
    });

    it("counts the forgotten persons of each transfer apart, every field of it, and those of one transfer together however its fields were ordered", async () => {
      // Built in another order than the store is given the transfer elsewhere.
      const reordered: RecipientTransfer = {
        partialAdequacy: {
          condition: ADEQUACY.partialAdequacy?.condition ?? "",
          covers: ADEQUACY.partialAdequacy?.covers ?? "",
          celex: ADEQUACY.partialAdequacy?.celex ?? "",
          decision: ADEQUACY.partialAdequacy?.decision ?? "",
          scope: ADEQUACY.partialAdequacy?.scope ?? "",
        },
        regime: ADEQUACY.regime,
        article: ADEQUACY.article,
        safeguard: ADEQUACY.safeguard,
      };
      const variants: readonly RecipientTransfer[] = [
        ADEQUACY,
        { ...ADEQUACY, partialAdequacy: null },
        { ...ADEQUACY, regime: "EEA" },
        { ...ADEQUACY, article: "45(1)" },
        { ...SCC, regime: "CA" },
      ];
      await storage.recipients.countForgotten([
        ...variants.map((transfer) => counted({ transfer })),
        counted({ transfer: reordered, persons: 2 }),
      ]);
      await storage.recipients.countForgotten([counted({ transfer: reordered, persons: 4 })]);
      expect(await forgottenOf(storage)).toEqual(
        [
          counted({ transfer: ADEQUACY, persons: 7 }),
          ...variants.slice(1).map((transfer) => counted({ transfer })),
        ].sort(byCount),
      );
    });

    it("keeps a disclosure's transfer as it was given, every field, and a later one to the recipient under another transfer or identity apart, from its own first time", async () => {
      // What the lists would not derive for the country: kept as given all the same.
      const given: RecipientTransfer = { ...ADEQUACY, regime: "EEA" };
      expect(
        await storage.recipients.disclose(
          [
            disclosure({ transfer: given }),
            disclosure({ category: "profile", transfer: ADEQUACY }),
            disclosure({ person: "c-2", transfer: null }),
          ],
          at(1),
        ),
      ).toHaveLength(3);
      const later = [
        disclosure({ transfer: SCC }),
        disclosure({ category: "profile", transfer: null }),
        disclosure({ kind: "third-party", transfer: given }),
        disclosure({ country: "CA", transfer: { ...given, regime: "CA" } }),
      ];
      expect(
        await storage.recipients.disclose([...later, disclosure({ transfer: given })], at(2)),
      ).toEqual(later);
      // The same transfer, its fields in another order, is the disclosure already held.
      const reordered = {
        partialAdequacy: ADEQUACY.partialAdequacy,
        regime: ADEQUACY.regime,
        article: ADEQUACY.article,
        safeguard: ADEQUACY.safeguard,
      } as RecipientTransfer;
      expect(
        await storage.recipients.disclose(
          [disclosure({ category: "profile", transfer: reordered })],
          at(3),
        ),
      ).toEqual([]);
      const kept = [
        { ...disclosure({ transfer: given }), firstAt: at(1), lastAt: at(2) },
        {
          ...disclosure({ country: "CA", transfer: { ...given, regime: "CA" } }),
          firstAt: at(2),
          lastAt: at(2),
        },
        { ...disclosure({ transfer: SCC }), firstAt: at(2), lastAt: at(2) },
        { ...disclosure({ kind: "third-party", transfer: given }), firstAt: at(2), lastAt: at(2) },
        {
          ...disclosure({ category: "profile", transfer: ADEQUACY }),
          firstAt: at(1),
          lastAt: at(3),
        },
        {
          ...disclosure({ category: "profile", transfer: null }),
          firstAt: at(2),
          lastAt: at(2),
        },
      ];
      expect(await storage.recipients.disclosures("c-1")).toEqual(kept);
      expect((await storage.recipients.disclosuresOfMany(["c-1", "c-2"])).get("c-2")).toEqual([
        { ...disclosure({ person: "c-2", transfer: null }), firstAt: at(1), lastAt: at(1) },
      ]);
      expect((await storage.recipients.disclosuresOfMany(["c-1"])).get("c-1")).toEqual(kept);
      // A person disclosed under several transfers is one person, of each category once.
      expect(await storage.recipients.summary()).toEqual([{ port: "customer.mailer", persons: 2 }]);
      expect(await storage.recipients.received()).toEqual(
        new Map([["customer.mailer", ["contact", "profile"]]]),
      );
      expect(
        await storage.recipients.personsOf({ port: "customer.mailer", after: null, limit: 10 }),
      ).toEqual(["c-1", "c-2"]);
      await storage.recipients.forget("c-1", ["contact"]);
      expect(await storage.recipients.disclosures("c-1")).toEqual(kept.slice(4));
    });

    it("keeps a disclosure made after a later adequacy decision apart from the one before it, whichever field of the transfer the decision changed alone, each from its own first time", async () => {
      // Same recipient, country, safeguard and category: only the decision the transfer rests on
      // differs, as a release that adopts one for a country makes the lists read it.
      const changes: readonly (readonly [string, RecipientTransfer])[] = [
        ["c-partial", { ...ADEQUACY, partialAdequacy: null }],
        ["c-regime", { ...ADEQUACY, regime: "EEA" }],
      ];
      for (const [person, before] of changes) {
        expect(
          await storage.recipients.disclose([disclosure({ person, transfer: before })], at(1)),
        ).toEqual([disclosure({ person, transfer: before })]);
        expect(
          await storage.recipients.disclose([disclosure({ person, transfer: ADEQUACY })], at(2)),
        ).toEqual([disclosure({ person, transfer: ADEQUACY })]);
        // A third time under the later transfer is that disclosure again, the earlier one untouched.
        expect(
          await storage.recipients.disclose([disclosure({ person, transfer: ADEQUACY })], at(3)),
        ).toEqual([]);
        const kept = [
          { ...disclosure({ person, transfer: before }), firstAt: at(1), lastAt: at(1) },
          { ...disclosure({ person, transfer: ADEQUACY }), firstAt: at(2), lastAt: at(3) },
        ];
        expect(await storage.recipients.disclosures(person)).toEqual(kept);
        expect((await storage.recipients.disclosuresOfMany([person])).get(person)).toEqual(kept);
      }
      // One person each, whatever the number of transfers they were disclosed under.
      expect(await storage.recipients.summary()).toEqual([{ port: "customer.mailer", persons: 2 }]);
      expect(
        await storage.recipients.personsOf({ port: "customer.mailer", after: null, limit: 10 }),
      ).toEqual(["c-partial", "c-regime"]);
      await storage.recipients.forget("c-partial", ["contact"]);
      expect(await storage.recipients.disclosures("c-partial")).toEqual([]);
      expect(await storage.recipients.disclosures("c-regime")).toHaveLength(2);
    });

    it("orders a person's disclosures to a recipient of a category from the first, then by kind, country and transfer", async () => {
      const bcr: RecipientTransfer = {
        ...SCC,
        safeguard: "binding-corporate-rules",
        article: "47",
      };
      const rows = [
        disclosure({ kind: "third-party" }),
        disclosure({ transfer: bcr }),
        disclosure({ country: "CA", transfer: { ...SCC, regime: "CA" } }),
        disclosure(),
      ];
      await storage.recipients.disclose([disclosure({ transfer: ADEQUACY })], at(2));
      await storage.recipients.disclose(rows, at(1));
      expect(
        (await storage.recipients.disclosures("c-1")).map(
          ({ kind, country, transfer, firstAt }) => [kind, country, transfer?.safeguard, firstAt],
        ),
      ).toEqual([
        ["processor", "CA", "standard-contractual-clauses", at(1)],
        ["processor", "US", "binding-corporate-rules", at(1)],
        ["processor", "US", "standard-contractual-clauses", at(1)],
        ["third-party", "US", "standard-contractual-clauses", at(1)],
        ["processor", "US", "adequacy", at(2)],
      ]);
    });

    it("orders ports, recipients, categories and persons by code point, and pages persons so", async () => {
      // In code point order, which neither UTF-16 nor a locale's collation follows.
      const byCodePoint = ["B", "a", "é", "！", "\u{1F600}"];
      const shuffled = ["é", "\u{1F600}", "a", "！", "B"];
      await storage.recipients.declare(
        shuffled.map((port) => ({ port, categories: ["contact"] })),
        1,
        at(1),
      );
      expect((await storage.recipients.declared()).map(({ port }) => port)).toEqual(byCodePoint);
      await storage.recipients.disclose(
        shuffled.flatMap((name) => [
          disclosure({ person: name, port: "p", category: name }),
          disclosure({ person: "c-1", port: name }),
          disclosure({ person: "c-2", recipient: name }),
        ]),
        at(1),
      );
      expect((await storage.recipients.disclosures("c-1")).map(({ port }) => port)).toEqual(
        byCodePoint,
      );
      expect(
        (await storage.recipients.disclosures("c-2")).map(({ recipient }) => recipient),
      ).toEqual(byCodePoint);
      const ports = ["B", "a", "customer.mailer", "p", "é", "！", "\u{1F600}"];
      expect((await storage.recipients.summary()).map(({ port }) => port)).toEqual(ports);
      const received = await storage.recipients.received();
      expect([...received.keys()]).toEqual(ports);
      expect(received.get("p")).toEqual(byCodePoint);
      expect(await storage.recipients.personsOf({ port: "p", after: null, limit: 10 })).toEqual(
        byCodePoint,
      );
      expect(await storage.recipients.personsOf({ port: "p", after: "a", limit: 2 })).toEqual([
        "é",
        "！",
      ]);
      expect(await storage.recipients.personsOf({ port: "p", after: "！", limit: 2 })).toEqual([
        "\u{1F600}",
      ]);
    });

    it("keeps the forgotten persons apart from the disclosures, which a forgetting does not touch", async () => {
      await storage.recipients.disclose([disclosure()], at(1));
      await storage.recipients.countForgotten([counted()]);
      await storage.recipients.forget("c-1", null);
      expect(await storage.recipients.forgottenCounts()).toEqual([counted()]);
      expect(await storage.recipients.summary()).toEqual([]);
      expect(await storage.recipients.received()).toEqual(new Map());
    });

    it("records a disclosure once, answering it as new the first time only", async () => {
      expect(await storage.recipients.disclose([disclosure()], at(1))).toEqual([disclosure()]);
      expect(await storage.recipients.disclose([disclosure()], at(3))).toEqual([]);
      expect(await storage.recipients.disclosures("c-1")).toEqual([
        { ...disclosure(), firstAt: at(1), lastAt: at(3) },
      ]);
    });

    it("never moves the last disclosure back", async () => {
      await storage.recipients.disclose([disclosure()], at(3));
      await storage.recipients.disclose([disclosure()], at(1));
      expect(await storage.recipients.disclosures("c-1")).toEqual([
        { ...disclosure(), firstAt: at(3), lastAt: at(3) },
      ]);
    });

    it("keeps a disclosure apart by port, implementation, recipient and category, and a person's to them", async () => {
      const rows = [
        disclosure({ port: "order.mailer", person: "c-9" }),
        disclosure({ category: "profile" }),
        disclosure({ recipient: "Brevo", country: "FR", transfer: null }),
        disclosure({ port: "order.mailer" }),
        disclosure({ implementation: "mailchimp-eu" }),
        disclosure(),
        disclosure({ person: "c-2" }),
      ];
      expect(await storage.recipients.disclose(rows, at(1))).toEqual(rows);
      expect(await storage.recipients.disclosures("c-1")).toEqual(
        [
          disclosure({ recipient: "Brevo", country: "FR", transfer: null }),
          disclosure(),
          disclosure({ category: "profile" }),
          disclosure({ implementation: "mailchimp-eu" }),
          disclosure({ port: "order.mailer" }),
        ].map((row) => ({ ...row, firstAt: at(1), lastAt: at(1) })),
      );
      expect(await storage.recipients.summary()).toEqual([
        { port: "customer.mailer", persons: 2 },
        { port: "order.mailer", persons: 2 },
      ]);
    });

    it("lists the disclosures of several persons at once, as disclosures does for each, past what a statement binds", async () => {
      const many = Array.from({ length: 205 }, (_, index) => `m-${index}`);
      const rows = [
        disclosure({ port: "order.mailer" }),
        disclosure(),
        disclosure({ person: "c-2", category: "profile" }),
        ...many.map((person) => disclosure({ person })),
      ];
      await storage.recipients.disclose(rows, at(1));
      const listed = await storage.recipients.disclosuresOfMany([
        "c-1",
        "c-2",
        "c-3",
        "c-1",
        ...many,
      ]);
      expect([...listed.keys()].sort()).toEqual(["c-1", "c-2", ...many].sort());
      for (const person of ["c-1", "c-2", "m-0", "m-204"]) {
        expect(listed.get(person)).toEqual(await storage.recipients.disclosures(person));
      }
      expect(listed.get("c-1")).toHaveLength(2);
      expect(await storage.recipients.disclosuresOfMany([])).toEqual(new Map());
    });

    it("forgets a person's disclosures of the categories named, or all of them", async () => {
      await storage.recipients.disclose(
        [
          disclosure(),
          disclosure({ category: "profile" }),
          disclosure({ category: "invoices" }),
          disclosure({ person: "c-2" }),
        ],
        at(1),
      );
      await storage.recipients.forget("c-1", ["contact", "invoices"]);
      expect((await storage.recipients.disclosures("c-1")).map(({ category }) => category)).toEqual(
        ["profile"],
      );
      await storage.recipients.forget("c-1", null);
      expect(await storage.recipients.disclosures("c-1")).toEqual([]);
      expect(await storage.recipients.disclosures("c-2")).toHaveLength(1);
    });

    it("declares a port once, at the position it was first seen, with every category its declarations named", async () => {
      expect(
        await storage.recipients.declare(
          [
            { port: "order.mailer", categories: ["contact"] },
            { port: "customer.crm", categories: ["profile", "contact"] },
          ],
          4,
          at(1),
        ),
      ).toEqual([
        {
          port: "customer.crm",
          categories: ["profile", "contact"],
          presumedThrough: 4,
          caughtUpThrough: 0,
          declaredAt: at(1),
        },
        {
          port: "order.mailer",
          categories: ["contact"],
          presumedThrough: 4,
          caughtUpThrough: 0,
          declaredAt: at(1),
        },
      ]);
      expect(
        await storage.recipients.declare(
          [
            { port: "order.mailer", categories: ["invoices"] },
            { port: "customer.crm", categories: ["contact", "history"] },
            { port: "customer.ads", categories: ["marketing"] },
          ],
          9,
          at(2),
        ),
      ).toEqual([
        {
          port: "customer.ads",
          categories: ["marketing"],
          presumedThrough: 9,
          caughtUpThrough: 0,
          declaredAt: at(2),
        },
        {
          port: "customer.crm",
          categories: ["profile", "contact", "history"],
          presumedThrough: 4,
          caughtUpThrough: 0,
          declaredAt: at(1),
        },
        {
          port: "order.mailer",
          categories: ["contact", "invoices"],
          presumedThrough: 4,
          caughtUpThrough: 0,
          declaredAt: at(1),
        },
      ]);
      expect(await storage.recipients.declared()).toHaveLength(3);
    });

    it("presumes every port through a position, never moving one back", async () => {
      await storage.recipients.declare(
        [{ port: "customer.crm", categories: ["contact"] }],
        4,
        at(1),
      );
      await storage.recipients.declare(
        [{ port: "customer.ads", categories: ["contact"] }],
        12,
        at(2),
      );
      await storage.recipients.presumeThrough(8);
      expect(await storage.recipients.declared()).toEqual([
        {
          port: "customer.ads",
          categories: ["contact"],
          presumedThrough: 12,
          caughtUpThrough: 0,
          declaredAt: at(2),
        },
        {
          port: "customer.crm",
          categories: ["contact"],
          presumedThrough: 8,
          caughtUpThrough: 0,
          declaredAt: at(1),
        },
      ]);
    });

    it("moves what a port held under its former key, keeping one disclosure from its first time to its last", async () => {
      await storage.recipients.disclose([disclosure({ port: "customer.newsletter" })], at(1));
      await storage.recipients.disclose([disclosure({ port: "customer.newsletter" })], at(2));
      await storage.recipients.disclose([disclosure(), disclosure({ category: "profile" })], at(3));
      await storage.recipients.disclose([disclosure()], at(5));
      await storage.recipients.disclose(
        [disclosure({ port: "customer.newsletter", category: "invoices" })],
        at(3),
      );
      await storage.recipients.disclose(
        [disclosure({ port: "customer.newsletter", category: "invoices" })],
        at(5),
      );
      await storage.recipients.disclose([disclosure({ category: "invoices" })], at(1));
      await storage.recipients.disclose([disclosure({ category: "invoices" })], at(2));
      await storage.recipients.disclose([disclosure({ port: "customer.crm" })], at(4));
      await storage.recipients.declare(
        [{ port: "customer.mailer", categories: ["contact", "invoices"] }],
        7,
        at(1),
      );
      await storage.recipients.caughtUp("customer.mailer", 7);
      await storage.recipients.declare(
        [{ port: "customer.newsletter", categories: ["contact", "profile"] }],
        2,
        at(2),
      );
      await storage.recipients.caughtUp("customer.newsletter", 2);
      await storage.recipients.rename("customer.mailer", "customer.newsletter");
      expect(await storage.recipients.disclosures("c-1")).toEqual([
        { ...disclosure({ port: "customer.crm" }), firstAt: at(4), lastAt: at(4) },
        { ...disclosure({ port: "customer.newsletter" }), firstAt: at(1), lastAt: at(5) },
        {
          ...disclosure({ port: "customer.newsletter", category: "invoices" }),
          firstAt: at(1),
          lastAt: at(5),
        },
        {
          ...disclosure({ port: "customer.newsletter", category: "profile" }),
          firstAt: at(3),
          lastAt: at(3),
        },
      ]);
      expect(await storage.recipients.declared()).toEqual([
        {
          port: "customer.newsletter",
          categories: ["contact", "profile", "invoices"],
          presumedThrough: 7,
          caughtUpThrough: 7,
          declaredAt: at(2),
        },
      ]);
      await storage.recipients.rename("customer.newsletter", "customer.mail");
      expect(await storage.recipients.declared()).toEqual([
        {
          port: "customer.mail",
          categories: ["contact", "profile", "invoices"],
          presumedThrough: 7,
          caughtUpThrough: 7,
          declaredAt: at(2),
        },
      ]);
      await storage.recipients.rename("customer.gone", "customer.mail");
      expect(await storage.recipients.disclosures("c-1")).toHaveLength(4);
    });

    it("keeps a port renamed to one declared already apart while either is behind what it is presumed to hold, and joins them once neither is", async () => {
      await storage.recipients.disclose([disclosure({ port: "customer.newsletter" })], at(1));
      await storage.recipients.declare(
        [{ port: "customer.newsletter", categories: ["contact"] }],
        7,
        at(1),
      );
      await storage.recipients.caughtUp("customer.newsletter", 3);
      await storage.recipients.declare(
        [{ port: "customer.mailer", categories: ["profile"] }],
        5,
        at(2),
      );
      await storage.recipients.caughtUp("customer.mailer", 5);
      const apart = [
        {
          port: "customer.mailer",
          categories: ["profile"],
          presumedThrough: 5,
          caughtUpThrough: 5,
          declaredAt: at(2),
        },
        {
          port: "customer.newsletter",
          categories: ["contact"],
          presumedThrough: 7,
          caughtUpThrough: 3,
          declaredAt: at(1),
        },
      ];
      await storage.recipients.rename("customer.newsletter", "customer.mailer");
      expect(await storage.recipients.declared()).toEqual(apart);
      expect(await storage.recipients.disclosures("c-1")).toEqual([
        { ...disclosure(), firstAt: at(1), lastAt: at(1) },
      ]);
      await storage.recipients.caughtUp("customer.newsletter", 7);
      await storage.recipients.presumeThrough(6);
      await storage.recipients.rename("customer.newsletter", "customer.mailer");
      expect(await storage.recipients.declared()).toEqual([
        { ...apart[0], presumedThrough: 6 },
        { ...apart[1], caughtUpThrough: 7 },
      ]);
      await storage.recipients.caughtUp("customer.mailer", 6);
      await storage.transact((transaction) =>
        transaction.recipients.rename("customer.newsletter", "customer.mailer"),
      );
      expect(await storage.recipients.declared()).toEqual([
        {
          port: "customer.mailer",
          categories: ["profile", "contact"],
          presumedThrough: 7,
          caughtUpThrough: 7,
          declaredAt: at(2),
        },
      ]);
    });

    it("moves a disclosure with its transfer, each transfer apart, and one held under both keys once", async () => {
      await storage.recipients.disclose(
        [
          disclosure({ port: "customer.newsletter", transfer: ADEQUACY }),
          disclosure({ port: "customer.newsletter", category: "profile", transfer: ADEQUACY }),
        ],
        at(1),
      );
      await storage.recipients.disclose(
        [disclosure({ port: "customer.newsletter", transfer: null })],
        at(2),
      );
      await storage.recipients.disclose([disclosure({ transfer: null })], at(3));
      await storage.recipients.rename("customer.newsletter", "customer.mailer");
      expect(await storage.recipients.disclosures("c-1")).toEqual([
        { ...disclosure({ transfer: ADEQUACY }), firstAt: at(1), lastAt: at(1) },
        { ...disclosure({ transfer: null }), firstAt: at(2), lastAt: at(3) },
        {
          ...disclosure({ category: "profile", transfer: ADEQUACY }),
          firstAt: at(1),
          lastAt: at(1),
        },
      ]);
    });

    it("moves the forgotten persons a port held under its former key, summing those held under both", async () => {
      await storage.recipients.countForgotten([
        counted({ port: "customer.newsletter", persons: 2 }),
        counted({ port: "customer.newsletter", category: "contact" }),
        counted({ port: "customer.newsletter", transfer: null, category: "profile" }),
        counted(),
        counted({ category: "contact", persons: 5 }),
        counted({ port: "customer.crm" }),
      ]);
      await storage.recipients.rename("customer.newsletter", "customer.mailer");
      expect(await forgottenOf(storage)).toEqual(
        [
          counted({ port: "customer.crm" }),
          counted({ persons: 3 }),
          counted({ category: "contact", persons: 6 }),
          counted({ transfer: null, category: "profile" }),
        ].sort(byCount),
      );
      await storage.recipients.rename("customer.gone", "customer.mailer");
      expect(await storage.recipients.forgottenCounts()).toHaveLength(4);
    });

    it("moves how far a port was caught up forward, never back", async () => {
      await storage.recipients.declare(
        [{ port: "customer.crm", categories: ["contact"] }],
        9,
        at(1),
      );
      await storage.recipients.caughtUp("customer.crm", 5);
      await storage.recipients.caughtUp("customer.crm", 3);
      await storage.recipients.caughtUp("customer.gone", 3);
      expect(await storage.recipients.declared()).toEqual([
        {
          port: "customer.crm",
          categories: ["contact"],
          presumedThrough: 9,
          caughtUpThrough: 5,
          declaredAt: at(1),
        },
      ]);
    });

    it("keeps nothing a transaction that fails wrote, and what one that commits wrote", async () => {
      await expect(
        storage.transact(async (transaction) => {
          await transaction.recipients.disclose([disclosure()], at(1));
          await transaction.recipients.declare(
            [{ port: "customer.mailer", categories: ["contact"] }],
            2,
            at(1),
          );
          await transaction.recipients.countForgotten([counted()]);
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(await storage.recipients.disclosures("c-1")).toEqual([]);
      expect(await storage.recipients.declared()).toEqual([]);
      expect(await storage.recipients.forgottenCounts()).toEqual([]);
      await storage.transact(async (transaction) => {
        expect(await transaction.recipients.disclose([disclosure()], at(1))).toEqual([
          disclosure(),
        ]);
        await transaction.recipients.forget("c-2", null);
        await transaction.recipients.countForgotten([counted()]);
        expect(await transaction.recipients.forgottenCounts()).toEqual([counted()]);
      });
      expect(await storage.recipients.disclosures("c-1")).toHaveLength(1);
      expect(await storage.recipients.forgottenCounts()).toEqual([counted()]);
    });
  });
};
