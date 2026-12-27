import {
  type AppLawStatements,
  type LawStatements,
  type PrivacyLaw,
  SPECIAL_CATEGORY_CONDITIONS,
  type UkPolicyDocument,
} from "@bounda-dev/core";
import { formatTransfer } from "./transfer-output.ts";

// What a law tells of a category, each as its own cell or line; `null` where it tells nothing.
export interface CategoryWords {
  readonly basis: string;
  readonly special: string | null;
  readonly criminal: string | null;
  readonly exemptions: string | null;
}

// What a line of the terminal and a column of the Markdown table call one of those.
export interface Heading {
  readonly line: string;
  readonly column: string;
}

// What one law says, in words: every word of a record or a status that is a law's own, its
// articles included, is written by its printer, and the rest is the same under every law.
export interface LawPrinter<Law extends PrivacyLaw> {
  // The record the law asks for: as a title names it (`GDPR article 30`), and as the Markdown
  // document opens, its heading and the paragraph that says whose words it holds and what the law
  // leaves for others to add.
  readonly record: (said: LawStatements[Law]["record"]) => {
    readonly title: string;
    readonly heading: string;
    readonly opening: string;
  };
  // What holding a value back from an export for those reasons rests on.
  readonly withheld: (said: LawStatements[Law]["record"], reasons: readonly string[]) => string;
  readonly category: (said: LawStatements[Law]["category"]) => CategoryWords;
  // What the Markdown tables call what allows processing a category, how long it is kept, and what
  // the law reads of an automated decision.
  readonly columns: {
    readonly basis: string;
    readonly retention: string;
    readonly decision: string;
  };
  readonly headings: {
    readonly special: Heading;
    // `null` for a law that tells nothing of criminal data apart from the rest.
    readonly criminal: Heading | null;
    readonly exemptions: Heading;
    // The special data a decision decides on.
    readonly decidedOn: Heading;
  };
  // The ground of an automated decision, or what it is on.
  readonly decision: (said: LawStatements[Law]["decision"]) => string;
  // The transfer keeping a store where it is makes, `null` when it is none.
  readonly store: (said: LawStatements[Law]["store"]) => string | null;
  readonly recipient: (said: LawStatements[Law]["recipient"]) => {
    readonly kind: string;
    readonly transfer: string | null;
  };
  // What the record adds of a recipient by what the law says of the categories it may receive, `null`
  // for nothing.
  readonly receiving: (
    said: LawStatements[Law]["recipient"],
    categories: readonly {
      readonly name: string;
      readonly said: LawStatements[Law]["category"];
    }[],
  ) => string | null;
  // What the record states over its recipients, and the kinds it lists apart from the others, each
  // under a heading, in order; `null` for a law that lists them all at once.
  readonly recipients: {
    readonly statement: string;
    readonly groups: readonly {
      readonly heading: string;
      readonly kinds: readonly LawStatements[Law]["recipient"]["kind"][];
    }[];
  } | null;
  // What a table says of a recipient sending data to whom is no transfer.
  readonly noTransfer: string;
  // What a record without findings ends on, in the terminal and in the Markdown. That every field
  // is classified is for a law that asks `unclassified` alone to say: under another, no finding
  // leaves fields that are not.
  readonly complete: { readonly line: string; readonly sentence: string };
}

// One per law Bounda admits: a law added to `PrivacyLaw` does not compile until it has its own.
export type LawPrinters = { readonly [Law in PrivacyLaw]: LawPrinter<Law> };

type Special = NonNullable<LawStatements["gdpr"]["category"]["special"]>;

// A condition with its point of article 9(2), from (a) to (j) in the order the article gives them.
const conditionOf = ({ condition }: Special): string =>
  `${condition} (article 9(2)(${String.fromCharCode(97 + SPECIAL_CATEGORY_CONDITIONS.indexOf(condition))}))`;

const withheldFor = (
  { withheld }: LawStatements[PrivacyLaw]["record"],
  reasons: readonly string[],
): string =>
  `article ${withheld
    .filter(({ reason }) => reasons.includes(reason))
    .map(({ article }) => article)
    .join(", ")}`;

const exemptionsOf = ({
  erasureExemptions,
}: Pick<LawStatements[PrivacyLaw]["category"], "erasureExemptions">): string | null =>
  erasureExemptions.length === 0
    ? null
    : erasureExemptions
        .map(({ exemption, article }) => `${exemption} (article ${article})`)
        .join(", ");

const COLUMNS = {
  basis: "Legal basis",
  retention: "Time limit for erasure",
  decision: "Ground",
};

const COMPLETE = {
  line: "Complete: every field is classified",
  sentence: "None: every field is classified.",
};

export const gdprPrinter: LawPrinter<"gdpr"> = {
  record: ({ article }) => ({
    title: `GDPR article ${article}`,
    heading: "Record of processing activities",
    opening: `What the app's code and configuration say for article ${article} of the GDPR. The controller, its representative and data protection officer, and the security measures outside the app are the controller's to add.`,
  }),
  withheld: withheldFor,
  category: (said) => ({
    basis: said.basis ?? "no basis declared",
    special:
      said.special === null
        ? null
        : `${said.special.kinds.join(", ")}, on ${conditionOf(said.special)}`,
    criminal: said.criminal === null ? null : `under ${said.criminal.authority} (article 10)`,
    exemptions: exemptionsOf(said),
  }),
  columns: COLUMNS,
  headings: {
    special: {
      line: "special categories (article 9)",
      column: "Special categories (article 9)",
    },
    criminal: { line: "criminal data", column: "Criminal data (article 10)" },
    exemptions: { line: "kept past erasure", column: "Kept past erasure (article 17(3))" },
    decidedOn: {
      line: "special categories (article 22(4))",
      column: "Special categories (article 22(4))",
    },
  },
  decision: ({ ground }) => ground,
  store: ({ transfer }) => (transfer === null ? null : formatTransfer(transfer, "provider")),
  recipient: ({ kind, transfer }) => ({
    kind,
    transfer: transfer === null ? null : formatTransfer(transfer, "recipient"),
  }),
  receiving: () => null,
  recipients: null,
  noTransfer: "inside the EEA",
  complete: COMPLETE,
};

// What a rule is of, the article of the UK GDPR and the paragraph of Schedule 1 it must meet too.
const restsOn = (article: string, paragraph: string | null): string =>
  `article ${article}${paragraph === null ? "" : `; DPA 2018, schedule 1, paragraph ${paragraph}`}`;

const documented = (document: UkPolicyDocument | null): string => {
  if (document === null) return "";
  return `, with an appropriate policy document${document.exception === null ? "" : `, but for ${document.exception}`}`;
};

export const ukGdprPrinter: LawPrinter<"uk-gdpr"> = {
  record: ({ article }) => ({
    title: `UK GDPR article ${article}`,
    heading: "Record of processing activities (United Kingdom)",
    opening: `What the app's code and configuration say for article ${article} of the UK GDPR. The controller, its representative and data protection officer, the appropriate policy documents the conditions below ask for, and the security measures outside the app are the controller's to add.`,
  }),
  withheld: withheldFor,
  category: (said) => ({
    basis: said.basis ?? "no basis declared",
    special:
      said.special === null
        ? null
        : `${said.special.kinds.join(", ")}, on ${said.special.condition} (${restsOn(said.special.article, said.special.paragraph)})${documented(said.special.policyDocument)}`,
    criminal:
      said.criminal === null
        ? null
        : `under ${said.criminal.authority} (${restsOn("10", said.criminal.paragraph)})${documented(said.criminal.policyDocument)}`,
    exemptions: exemptionsOf(said),
  }),
  columns: COLUMNS,
  headings: {
    ...gdprPrinter.headings,
    decidedOn: {
      line: "special categories (article 22B)",
      column: "Special categories (article 22B)",
    },
  },
  decision: ({ ground }) => ground ?? "no special categories of data, so no ground asked",
  store: ({ transfer }) => (transfer === null ? null : formatTransfer(transfer, "provider")),
  recipient: ({ kind, transfer }) => ({
    kind,
    transfer: transfer === null ? null : formatTransfer(transfer, "recipient"),
  }),
  receiving: () => null,
  recipients: null,
  noTransfer: "inside the UK",
  complete: COMPLETE,
};

export const fadpPrinter: LawPrinter<"fadp"> = {
  record: ({ article }) => ({
    title: `FADP article ${article}`,
    heading: "Record of processing activities (Switzerland)",
    opening: `What the app's code and configuration say for article ${article} of the Swiss Federal Act on Data Protection (FADP). The controller, the country of a store whose location names only an area, and the security measures outside the app are the controller's to add.`,
  }),
  withheld: withheldFor,
  category: (said) => ({
    basis: said.basis ?? "no basis declared, none asked",
    special: said.sensitive === null ? null : said.sensitive.kinds.join(", "),
    criminal: null,
    exemptions: exemptionsOf(said),
  }),
  columns: {
    basis: "Justification (article 31)",
    retention: "Retention period",
    decision: "Ground",
  },
  headings: {
    special: {
      line: "sensitive personal data (article 5(c))",
      column: "Sensitive personal data (article 5(c))",
    },
    criminal: null,
    exemptions: { line: "kept past erasure", column: "Kept past erasure (article 31)" },
    decidedOn: {
      line: "sensitive personal data (article 5(c))",
      column: "Sensitive personal data (article 5(c))",
    },
  },
  decision: ({ ground }) => ground ?? "no ground declared, none asked",
  store: ({ transfer }) => (transfer === null ? null : formatTransfer(transfer, "provider")),
  recipient: ({ kind, transfer }) => ({
    kind,
    transfer: transfer === null ? null : formatTransfer(transfer, "recipient"),
  }),
  receiving: ({ kind }, categories) => {
    const unjustified = categories.filter(
      ({ said }) => said.sensitive !== null && said.basis === null,
    );
    return kind !== "third-party" || unjustified.length === 0
      ? null
      : `sensitive personal data disclosed to a third party with no basis declared (article 30(2)(c)): ${unjustified.map(({ name }) => name).join(", ")}`;
  },
  recipients: null,
  noTransfer: "inside Switzerland",
  complete: COMPLETE,
};

export const lgpdPrinter: LawPrinter<"lgpd"> = {
  record: ({ article }) => ({
    title: `LGPD article ${article}`,
    heading: "Record of processing operations (Brazil)",
    opening: `What the app's code and configuration say for article ${article} of the Brazilian General Data Protection Law (LGPD). The controller, its data protection officer, the country of a store whose location names only an area, and the security measures outside the app are the controller's to add.`,
  }),
  withheld: withheldFor,
  category: (said) => ({
    basis:
      said.basis ??
      (said.sensitive === null
        ? "no basis declared"
        : "none: the condition of article 11 stands in for it"),
    special:
      said.sensitive === null
        ? null
        : `${said.sensitive.kinds.join(", ")}, on ${said.sensitive.condition} (article ${said.sensitive.article})`,
    criminal: null,
    exemptions: exemptionsOf(said),
  }),
  columns: { basis: "Legal basis (article 7)", retention: "Retention period", decision: "Ground" },
  headings: {
    special: {
      line: "sensitive personal data (article 11)",
      column: "Sensitive personal data (article 11)",
    },
    criminal: null,
    exemptions: { line: "kept past erasure", column: "Kept past erasure" },
    decidedOn: {
      line: "sensitive personal data (article 11)",
      column: "Sensitive personal data (article 11)",
    },
  },
  decision: () => "no ground asked",
  store: ({ transfer }) => (transfer === null ? null : formatTransfer(transfer, "provider")),
  recipient: ({ kind, transfer }) => ({
    kind,
    transfer: transfer === null ? null : formatTransfer(transfer, "recipient"),
  }),
  receiving: () => null,
  recipients: null,
  noTransfer: "inside Brazil",
  complete: COMPLETE,
};

// A section of the Civil Code by its word, one of the regulations as it is.
const section = (article: string): string =>
  article.startsWith("11 CCR") ? article : `section ${article}`;

export const ccpaPrinter: LawPrinter<"ccpa"> = {
  record: ({ article }) => ({
    title: `CCPA section ${article}`,
    heading: "Personal information for the privacy policy (California)",
    opening: `What the app's code and configuration say of what section ${article} of the California Consumer Privacy Act (CCPA) asks a privacy policy to describe. The policy's text, how to submit a request, the methods to limit the use of sensitive personal information, and what the business collects outside the app are the business's to add.`,
  }),
  // The record gives the reasons of what is sealed under someone else too; a text that may quote what
  // is never disclosed is held back whoever it is sealed under.
  withheld: ({ withheld }, reasons) =>
    [
      ...withheld
        .filter(({ reason }) => reasons.includes(reason))
        .map(({ article }) => section(article)),
      ...withheld
        .filter(({ reason }) => reason === "never-disclosed")
        .map(
          ({ article }) => `and whenever it may quote data ${section(article)} never lets be shown`,
        ),
    ].join("; "),
  category: ({ enumerated, sensitive, erasureExemptions }) => ({
    basis:
      enumerated.length === 0
        ? "none from what it holds"
        : enumerated.map(({ letter, name }) => `(${letter}) ${name}`).join("; "),
    special:
      sensitive === null
        ? null
        : `${sensitive.kinds.join(", ")} (section 1798.140(ae)${sensitive.points.join(", ")})`,
    criminal: null,
    exemptions:
      erasureExemptions.length === 0
        ? null
        : erasureExemptions
            .map(({ exemption, article }) => `${exemption} (${section(article)})`)
            .join(", "),
  }),
  columns: {
    basis: "Category in the act (section 1798.140(v)(1))",
    retention: "Retention period",
    decision: "About",
  },
  headings: {
    special: {
      line: "sensitive personal information",
      column: "Sensitive personal information",
    },
    criminal: null,
    exemptions: { line: "kept past deletion", column: "Kept past deletion" },
    decidedOn: {
      line: "sensitive personal information",
      column: "Sensitive personal information",
    },
  },
  decision: ({ about }) =>
    about === "other" ? "no significant subject" : `${about} (11 CCR 7001(ddd))`,
  store: () => null,
  recipient: ({ kind }) => ({ kind, transfer: null }),
  receiving: () => null,
  recipients: {
    statement:
      "The app declares no recipient that personal information is sold to or shared with (section 1798.130(a)(5)(C)(i)). What it does outside Bounda is not in this record.",
    groups: [
      {
        heading: "Service providers and contractors",
        kinds: ["service-provider", "contractor"],
      },
      { heading: "Third parties", kinds: ["third-party"] },
    ],
  },
  noTransfer: "no rule in the act",
  complete: COMPLETE,
};

export const LAW_PRINTERS: LawPrinters = {
  gdpr: gdprPrinter,
  "uk-gdpr": ukGdprPrinter,
  fadp: fadpPrinter,
  lgpd: lgpdPrinter,
  ccpa: ccpaPrinter,
};

export interface LawsToldFunction {
  (laws: object): readonly PrivacyLaw[];
}

// The laws something was told under, in the order the app declares them.
export const lawsTold: LawsToldFunction = (laws) => Object.keys(laws) as PrivacyLaw[];

type Printer = LawPrinter<PrivacyLaw>;

// A law's printer as the record and the status hold it: handed the whole `laws` of each thing, it
// writes what its own law says there.
export interface LawWords
  extends Pick<Printer, "columns" | "headings" | "recipients" | "noTransfer" | "complete"> {
  readonly record: (laws: AppLawStatements<"record">) => ReturnType<Printer["record"]>;
  readonly withheld: (laws: AppLawStatements<"record">, reasons: readonly string[]) => string;
  readonly category: (laws: AppLawStatements<"category">) => CategoryWords;
  readonly decision: (laws: AppLawStatements<"decision">) => string;
  readonly store: (laws: AppLawStatements<"store">) => string | null;
  readonly recipient: (laws: AppLawStatements<"recipient">) => ReturnType<Printer["recipient"]>;
  readonly receiving: (
    laws: AppLawStatements<"recipient">,
    categories: readonly {
      readonly name: string;
      readonly laws: AppLawStatements<"category">;
    }[],
  ) => string | null;
}

export interface LawWordsOfFunction {
  <Law extends PrivacyLaw>(law: Law, printer: LawPrinter<Law>): LawWords;
}

// The app a record tells of is not the project this package is compiled as, which registers no
// laws: it may be under any that Bounda admits.
export const lawWordsOf: LawWordsOfFunction = <Law extends PrivacyLaw>(
  law: Law,
  printer: LawPrinter<Law>,
) => {
  const own = <Subject extends keyof LawStatements[PrivacyLaw]>(
    laws: AppLawStatements<Subject>,
  ): LawStatements[Law][Subject] =>
    (laws as Readonly<Record<string, unknown>>)[law] as LawStatements[Law][Subject];
  return {
    ...printer,
    record: (laws) => printer.record(own<"record">(laws)),
    withheld: (laws, reasons) => printer.withheld(own<"record">(laws), reasons),
    category: (laws) => printer.category(own<"category">(laws)),
    decision: (laws) => printer.decision(own<"decision">(laws)),
    store: (laws) => printer.store(own<"store">(laws)),
    recipient: (laws) => printer.recipient(own<"recipient">(laws)),
    receiving: (laws, categories) =>
      printer.receiving(
        own<"recipient">(laws),
        categories.map((category) => ({
          name: category.name,
          said: own<"category">(category.laws),
        })),
      ),
  };
};
