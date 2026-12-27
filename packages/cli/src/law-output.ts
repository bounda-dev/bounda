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
  // What the Markdown table of categories calls what allows processing one and how long it is kept.
  readonly columns: { readonly basis: string; readonly retention: string };
  readonly headings: {
    readonly special: Heading;
    // `null` for a law that tells nothing of criminal data apart from the rest.
    readonly criminal: Heading | null;
    readonly exemptions: Heading;
    // The special data a decision decides on.
    readonly decidedOn: Heading;
  };
  // The ground of an automated decision.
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

const COLUMNS = { basis: "Legal basis", retention: "Time limit for erasure" };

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
  columns: { basis: "Justification (article 31)", retention: "Retention period" },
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
  columns: { basis: "Legal basis (article 7)", retention: "Retention period" },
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
  noTransfer: "inside Brazil",
  complete: COMPLETE,
};

export const LAW_PRINTERS: LawPrinters = {
  gdpr: gdprPrinter,
  "uk-gdpr": ukGdprPrinter,
  fadp: fadpPrinter,
  lgpd: lgpdPrinter,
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
  extends Pick<Printer, "columns" | "headings" | "noTransfer" | "complete"> {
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
