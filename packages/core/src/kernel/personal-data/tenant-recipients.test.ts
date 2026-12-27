import { describe, expect, it } from "vitest";
import type { ForgottenRecipient } from "../../adapter/storage/recipient-store.ts";
import type { GdprRecipient, PersonRecipient } from "../../modules/recipient.ts";
import { recipientTransferOf } from "../laws/gdpr-transfer.ts";
import type { ImplementationRecipient, RecipientRuntime } from "../recipients/build.ts";
import { buildPersonalCategories } from "./categories.ts";
import { forgottenRecipients, tallyRecipients } from "./tenant-recipients.ts";

const categories = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "60d",
        purposes: ["Bill the customer"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  retention: { months: 0, ms: 0 },
} as never);

const SCC_TRANSFER = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
} as const;

const listed = ({
  kind = "processor",
  transfer = SCC_TRANSFER,
  ...recipient
}: Partial<PersonRecipient & GdprRecipient> = {}): PersonRecipient =>
  ({
    port: "customer.mailer",
    implementation: "postmark",
    name: "Postmark",
    laws: { gdpr: { kind, transfer } },
    country: "US",
    status: "disclosed",
    categories: [{ name: "default", laws: { gdpr: { basis: null } } }],
    firstDisclosedAt: "2026-01-02T00:00:00.000Z",
    lastDisclosedAt: "2026-01-02T00:00:00.000Z",
    declared: true,
    ...recipient,
  }) as PersonRecipient;

const tallied = (
  persons: readonly (readonly PersonRecipient[])[],
  declared: readonly RecipientRuntime[] = [],
) => {
  const tally = tallyRecipients({ recipients: { all: declared }, categories });
  for (const recipients of persons) tally.add(recipients);
  return tally.recipients();
};

describe("tallyRecipients", () => {
  it("counts each person once per identity and status, with every category any of them lists", () => {
    const invoices = [{ name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } }] as const;
    expect(
      tallied([
        [
          listed({ categories: invoices }),
          listed({ status: "presumed", firstDisclosedAt: null, lastDisclosedAt: null }),
        ],
        [listed()],
      ]),
    ).toEqual([
      {
        ...listed(),
        categories: [{ name: "default", laws: { gdpr: { basis: null } } }, ...invoices],
        persons: 2,
      },
      {
        ...listed({ status: "presumed", firstDisclosedAt: null, lastDisclosedAt: null }),
        persons: 1,
      },
    ]);
  });

  it("keeps the earliest and the latest disclosure of an identity", () => {
    const [recipient] = tallied([
      [listed({ firstDisclosedAt: "2026-01-03T00:00:00.000Z" })],
      [
        listed({
          firstDisclosedAt: "2026-01-01T00:00:00.000Z",
          lastDisclosedAt: "2026-01-04T00:00:00.000Z",
        }),
      ],
      [listed({ firstDisclosedAt: "2026-01-02T00:00:00.000Z" })],
    ]);
    expect(recipient).toMatchObject({
      firstDisclosedAt: "2026-01-01T00:00:00.000Z",
      lastDisclosedAt: "2026-01-04T00:00:00.000Z",
      persons: 3,
    });
  });

  it("orders by port, status, then identity: name, country, kind and transfer", () => {
    const identities = tallied([
      [
        listed({ status: "declared", firstDisclosedAt: null, lastDisclosedAt: null }),
        listed({ transfer: null, country: "DE" }),
        listed({
          transfer: { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
          country: "CH",
        }),
        listed({ kind: "third-party" }),
        listed({ country: "CA" }),
        listed(),
        listed({ transfer: null }),
        listed({
          transfer: {
            safeguard: "binding-corporate-rules",
            article: "47",
            regime: "US",
            partialAdequacy: null,
          },
        }),
        listed({ name: "Brevo" }),
        listed({ name: "Postmark EU", country: "AU" }),
        listed({ port: "customer.crm" }),
      ],
    ]).map(({ port, status, name, country, laws }) =>
      [port, status, name, laws.gdpr?.kind, country, laws.gdpr?.transfer?.safeguard ?? "-"].join(
        " ",
      ),
    );
    expect(identities).toEqual([
      "customer.crm disclosed Postmark processor US standard-contractual-clauses",
      "customer.mailer disclosed Brevo processor US standard-contractual-clauses",
      "customer.mailer disclosed Postmark processor CA standard-contractual-clauses",
      "customer.mailer disclosed Postmark processor CH adequacy",
      "customer.mailer disclosed Postmark processor DE -",
      "customer.mailer disclosed Postmark processor US -",
      "customer.mailer disclosed Postmark processor US binding-corporate-rules",
      "customer.mailer disclosed Postmark processor US standard-contractual-clauses",
      "customer.mailer disclosed Postmark third-party US standard-contractual-clauses",
      "customer.mailer disclosed Postmark EU processor AU standard-contractual-clauses",
      "customer.mailer declared Postmark processor US standard-contractual-clauses",
    ]);
  });

  it("orders a recipient's identities and transfers under one name from the earliest disclosed, then by identity", () => {
    const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
    const adequacy = {
      safeguard: "adequacy",
      article: "45",
      regime: "US",
      partialAdequacy: null,
    } as const;
    const identities = tallied([
      [
        listed({ transfer: adequacy, firstDisclosedAt: at(3), lastDisclosedAt: at(3) }),
        listed({ country: "CA", firstDisclosedAt: at(3), lastDisclosedAt: at(3) }),
        listed({ firstDisclosedAt: at(5), lastDisclosedAt: at(5) }),
      ],
      [listed({ firstDisclosedAt: at(1), lastDisclosedAt: at(1) })],
    ]).map(({ country, laws, firstDisclosedAt }) =>
      [country, laws.gdpr?.transfer?.safeguard, firstDisclosedAt].join(" "),
    );
    expect(identities).toEqual([
      `US standard-contractual-clauses ${at(1)}`,
      `CA standard-contractual-clauses ${at(3)}`,
      `US adequacy ${at(3)}`,
    ]);
  });

  it("lists a recipient the app declares under an identity no person lists, for none", () => {
    const declared = (
      recipient: Partial<ImplementationRecipient> | null,
      transfer: GdprRecipient["transfer"] = SCC_TRANSFER,
      port = "customer.mailer",
    ): RecipientRuntime =>
      ({
        port,
        recipient:
          recipient === null
            ? null
            : {
                implementation: "postmark",
                name: "Postmark",
                country: "US",
                ...recipient,
                laws: { gdpr: { kind: "processor", transfer } },
              },
        categories: ["invoices", "default"],
      }) as unknown as RecipientRuntime;
    expect(
      tallied(
        [[listed()]],
        [
          declared({}),
          declared({ country: "CH" }, recipientTransferOf("CH", undefined)),
          declared({ country: "DE" }, null, "order.ledger"),
          // Nothing leaves the app through the implementation chosen: no one receives it.
          declared(null, null, "order.printer"),
        ],
      ),
    ).toEqual([
      { ...listed(), persons: 1 },
      {
        ...listed({
          country: "CH",
          transfer: { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
        }),
        status: "declared",
        categories: [
          { name: "default", laws: { gdpr: { basis: null } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: null,
        lastDisclosedAt: null,
        persons: 0,
      },
      {
        ...listed({ port: "order.ledger", country: "DE", transfer: null }),
        status: "declared",
        categories: [
          { name: "default", laws: { gdpr: { basis: null } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: null,
        lastDisclosedAt: null,
        persons: 0,
      },
    ]);
  });
});

const counted = ({
  kind = "processor",
  transfer = SCC_TRANSFER,
  ...overrides
}: Partial<ForgottenRecipient & GdprRecipient> = {}): ForgottenRecipient => ({
  port: "customer.mailer",
  implementation: "postmark",
  recipient: "Postmark",
  laws: { gdpr: { kind, transfer } },
  country: "US",
  status: "disclosed",
  category: null,
  persons: 1,
  ...overrides,
});

const mailer = {
  port: "customer.mailer",
  implementations: new Map([["postmark", null]]),
  formerImplementations: new Map([["mailchimp", "postmark"]]),
} as unknown as RecipientRuntime;

const forgottenOf = (
  rows: readonly ForgottenRecipient[],
  byPort: Readonly<Record<string, RecipientRuntime>> = { "customer.mailer": mailer },
) => forgottenRecipients({ recipients: { byPort }, categories, counted: rows });

describe("forgottenRecipients", () => {
  const postmark = {
    port: "customer.mailer",
    implementation: "postmark",
    name: "Postmark",
    laws: {
      gdpr: {
        kind: "processor",
        transfer: {
          safeguard: "standard-contractual-clauses",
          article: "46(2)(c)",
          regime: "US",
          partialAdequacy: null,
        },
      },
    },
    country: "US",
    status: "disclosed",
    declared: true,
  } as const;

  it("lists nothing when nobody was forgotten", () => {
    expect(forgottenOf([])).toEqual([]);
  });

  it("tells what the tenant's laws said alone, two counts that differ in a law it left as one", () => {
    const { gdpr } = postmark.laws;
    const lgpd = { kind: "processor", transfer: null } as const;
    expect(
      forgottenOf([
        counted({ persons: 3, laws: { gdpr, lgpd } }),
        counted({ persons: 2, laws: { gdpr } }),
      ]),
    ).toEqual([{ ...postmark, persons: 5, categories: [] }]);
  });

  it("puts the counts of one identity and status together, each category with its basis", () => {
    expect(
      forgottenOf([
        counted({ category: "invoices", persons: 2 }),
        counted({ persons: 3 }),
        counted({ category: "default", persons: 4 }),
        counted({ category: "gone" }),
      ]),
    ).toEqual([
      {
        ...postmark,
        persons: 3,
        categories: [
          { name: "default", laws: { gdpr: { basis: null } }, persons: 4 },
          // A category the app no longer has keeps its count, with no basis to name.
          { name: "gone", laws: { gdpr: { basis: null } }, persons: 1 },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } }, persons: 2 },
        ],
      },
    ]);
  });

  it("counts no person whole for a recipient only categories were forgotten of", () => {
    expect(forgottenOf([counted({ category: "invoices" })])).toEqual([
      {
        ...postmark,
        persons: 0,
        categories: [
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } }, persons: 1 },
        ],
      },
    ]);
  });

  it("sums under the port and the implementation former names are now, and tells one no longer declared", () => {
    expect(
      forgottenOf(
        [
          counted(),
          counted({ port: "customer.newsletter", implementation: "mailchimp", persons: 2 }),
          counted({ port: "customer.gone" }),
        ],
        { "customer.mailer": mailer, "customer.newsletter": mailer },
      ),
    ).toEqual([
      { ...postmark, port: "customer.gone", declared: false, persons: 1, categories: [] },
      { ...postmark, persons: 3, categories: [] },
    ]);
  });

  it("orders them by port, status, name and identity, each identity apart", () => {
    const listed = forgottenOf([
      counted({ country: "FR", transfer: null }),
      counted({ status: "presumed" }),
      counted({
        transfer: {
          safeguard: "binding-corporate-rules",
          article: "47",
          regime: "US",
          partialAdequacy: null,
        },
      }),
      counted({ recipient: "Brevo" }),
      counted({ port: "customer.crm" }),
      counted(),
      counted({ kind: "third-party" }),
    ]);
    expect(
      listed.map(({ port, name, country, laws, status }) => [
        port,
        status,
        name,
        laws.gdpr?.kind,
        country,
        laws.gdpr?.transfer?.safeguard ?? null,
      ]),
    ).toEqual([
      ["customer.crm", "disclosed", "Postmark", "processor", "US", "standard-contractual-clauses"],
      ["customer.mailer", "disclosed", "Brevo", "processor", "US", "standard-contractual-clauses"],
      ["customer.mailer", "disclosed", "Postmark", "processor", "FR", null],
      ["customer.mailer", "disclosed", "Postmark", "processor", "US", "binding-corporate-rules"],
      [
        "customer.mailer",
        "disclosed",
        "Postmark",
        "processor",
        "US",
        "standard-contractual-clauses",
      ],
      [
        "customer.mailer",
        "disclosed",
        "Postmark",
        "third-party",
        "US",
        "standard-contractual-clauses",
      ],
      [
        "customer.mailer",
        "presumed",
        "Postmark",
        "processor",
        "US",
        "standard-contractual-clauses",
      ],
    ]);
    expect(
      listed.find(({ laws }) => laws.gdpr?.transfer?.safeguard === "binding-corporate-rules"),
    ).toMatchObject({
      laws: {
        gdpr: {
          transfer: {
            safeguard: "binding-corporate-rules",
            article: "47",
            regime: "US",
            partialAdequacy: null,
          },
        },
      },
    });
  });
});
