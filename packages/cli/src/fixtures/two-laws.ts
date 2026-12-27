import type { PersonalDataInventory } from "@bounda-dev/core";
import type { LawPrinter } from "../law-output.ts";

// A law of the test's own, which reads what the GDPR does and has its own word for each of them.
export const secondPrinter: LawPrinter<"gdpr"> = {
  record: ({ article }) => ({
    title: `Second act section ${article}`,
    heading: "Register of processing",
    opening: `What the app says for section ${article} of the Second act. Its officer adds the rest.`,
  }),
  withheld: ({ withheld }, reasons) =>
    `section ${withheld.map(({ article }) => article).join()}, for ${[...new Set(reasons)].join()}`,
  category: ({ basis, special, criminal, erasureExemptions }) => ({
    basis: basis ?? "no ground",
    special: special === null ? null : `sensitive: ${special.kinds.join()}`,
    criminal: criminal === null ? null : `convictions, under ${criminal.authority}`,
    exemptions:
      erasureExemptions.length === 0
        ? null
        : erasureExemptions.map(({ exemption }) => exemption).join(),
  }),
  columns: { basis: "Ground", retention: "Kept for", decision: "Ground" },
  headings: {
    special: { line: "sensitive data", column: "Sensitive data" },
    criminal: { line: "convictions", column: "Convictions" },
    exemptions: { line: "retained", column: "Retained" },
    decidedOn: { line: "decides on sensitive data", column: "Decides on sensitive data" },
  },
  decision: ({ ground }) => `the ground ${ground}`,
  store: ({ transfer }) => (transfer === null ? null : `sent abroad under ${transfer.safeguard}`),
  recipient: ({ kind, transfer }) => ({
    kind: `a ${kind}`,
    transfer: transfer === null ? null : `sent abroad under ${transfer.safeguard}`,
  }),
  receiving: () => null,
  recipients: null,
  noTransfer: "at home",
  complete: { line: "No finding", sentence: "No finding." },
};

const CLAUSES = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
} as const;

// What the record holds of an app under two laws, each saying its own of everything it lists.
export const underTwo = {
  version: 4,
  laws: {
    gdpr: {
      article: "30",
      withheld: [
        { reason: "rights-of-others", article: "15(4)" },
        { reason: "trade-secrets", article: "63" },
      ],
    },
    second: { article: "5", withheld: [{ reason: "rights-of-others", article: "9" }] },
  },
  categories: [
    {
      retired: false,
      name: "care",
      laws: {
        gdpr: {
          basis: "contract",
          special: { kinds: ["health"], condition: "explicit-consent" },
          criminal: null,
          erasureExemptions: [{ exemption: "legal-claims", article: "17(3)(e)" }],
        },
        second: {
          basis: null,
          special: null,
          criminal: { authority: "The Care Act" },
          erasureExemptions: [],
        },
      },
      purposes: ["Treat them"],
      processedFor: [],
      holds: ["health"],
      sources: ["data-subject"],
      ports: [],
      retention: null,
      fields: 1,
    },
    {
      retired: false,
      name: "history",
      laws: {
        gdpr: {
          basis: "legal-obligation",
          special: null,
          criminal: { authority: "The Records Act" },
          erasureExemptions: [],
        },
        second: {
          basis: "duty",
          special: { kinds: ["health"], condition: "explicit-consent" },
          criminal: null,
          erasureExemptions: [{ exemption: "archiving", article: "12" }],
        },
      },
      purposes: ["Keep their history"],
      processedFor: [],
      holds: ["health"],
      sources: ["derived"],
      ports: [],
      retention: "6y",
      fields: 0,
    },
  ],
  automatedDecisions: [
    {
      name: "triage",
      categories: ["care", "history"],
      logic: "A score of their symptoms",
      significance: "How soon they are seen",
      consequences: "A later appointment",
      profiling: false,
      laws: { gdpr: { ground: "explicit-consent" }, second: { ground: "contract" } },
    },
  ],
  holders: [
    {
      kind: "event",
      laws: { gdpr: { transfer: CLAUSES }, second: { transfer: null } },
      name: "patient.Admitted",
      person: "patientId",
      fields: [{ name: "symptoms", category: "care", isNot: [], sealing: "sealed" }],
      stores: ["event-store"],
      database: "postgresql",
      location: "us",
    },
  ],
  recipients: [
    {
      port: "patient.lab",
      implementation: "lab-co",
      chosen: true,
      name: "Lab Co",
      laws: {
        gdpr: { kind: "processor", transfer: null },
        second: { kind: "third-party", transfer: CLAUSES },
      },
      country: "FR",
      categories: ["care"],
    },
    {
      port: "patient.post",
      implementation: "post-co",
      chosen: true,
      name: "Post Co",
      laws: {
        gdpr: { kind: "processor", transfer: CLAUSES },
        second: { kind: "processor", transfer: null },
      },
      country: "US",
      categories: ["care"],
    },
  ],
  records: [
    {
      name: "dead-letters",
      where: "postgresql",
      location: "us",
      laws: { gdpr: { transfer: CLAUSES }, second: { transfer: null } },
      keptFor: null,
      withheld: [
        { field: "errorMessage", reason: "rights-of-others" },
        { field: "errorStack", reason: "rights-of-others" },
      ],
    },
  ],
  notPersonal: [],
  unmarked: [],
  security: { masterKey: true, tenantKeys: true, forgetLedger: true },
  findings: [
    {
      kind: "no-basis",
      holder: null,
      field: null,
      message: "care has no ground",
      askedBy: ["second"],
    },
    {
      kind: "error-text",
      holder: null,
      field: null,
      message: "errors are logged",
      askedBy: ["gdpr", "second"],
    },
  ],
} as unknown as PersonalDataInventory;
