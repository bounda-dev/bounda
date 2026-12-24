import {
  type InventoryAutomatedDecision,
  type InventoryCategory,
  type InventoryHolder,
  type InventoryRecipient,
  type PersonalDataInventory,
  type PrivacyLaw,
  SPECIAL_CATEGORY_CONDITIONS,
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
  // The record the law asks for, as a title names it (`GDPR article 30`) and as a sentence does.
  readonly record: (said: PersonalDataInventory["laws"][Law]) => {
    readonly title: string;
    readonly asked: string;
  };
  // What holding a value back from an export for those reasons rests on.
  readonly withheld: (
    said: PersonalDataInventory["laws"][Law],
    reasons: readonly string[],
  ) => string;
  readonly category: (said: InventoryCategory["laws"][Law]) => CategoryWords;
  readonly headings: {
    readonly special: Heading;
    readonly criminal: Heading;
    readonly exemptions: Heading;
    // The special data a decision decides on.
    readonly decidedOn: Heading;
  };
  // The ground of an automated decision.
  readonly decision: (said: InventoryAutomatedDecision["laws"][Law]) => string;
  // The transfer keeping a store where it is makes, `null` when it is none.
  readonly store: (said: InventoryHolder["laws"][Law]) => string | null;
  readonly recipient: (said: InventoryRecipient["laws"][Law]) => {
    readonly kind: string;
    readonly transfer: string | null;
  };
  // What a table says of a recipient sending data to whom is no transfer.
  readonly noTransfer: string;
}

// One per law Bounda admits: a law added to `PrivacyLaw` does not compile until it has its own.
export type LawPrinters = { readonly [Law in PrivacyLaw]: LawPrinter<Law> };

type Special = NonNullable<InventoryCategory["laws"]["gdpr"]["special"]>;

// A condition with its point of article 9(2), from (a) to (j) in the order the article gives them.
const conditionOf = ({ condition }: Special): string =>
  `${condition} (article 9(2)(${String.fromCharCode(97 + SPECIAL_CATEGORY_CONDITIONS.indexOf(condition))}))`;

export const gdprPrinter: LawPrinter<"gdpr"> = {
  record: ({ article }) => ({
    title: `GDPR article ${article}`,
    asked: `article ${article} of the GDPR`,
  }),
  withheld: ({ withheld }, reasons) =>
    `article ${withheld
      .filter(({ reason }) => reasons.includes(reason))
      .map(({ article }) => article)
      .join(", ")}`,
  category: ({ basis, special, criminal, erasureExemptions }) => ({
    basis: basis ?? "no basis declared",
    special: special === null ? null : `${special.kinds.join(", ")}, on ${conditionOf(special)}`,
    criminal: criminal === null ? null : `under ${criminal.authority} (article 10)`,
    exemptions:
      erasureExemptions.length === 0
        ? null
        : erasureExemptions
            .map(({ exemption, article }) => `${exemption} (article ${article})`)
            .join(", "),
  }),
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
  noTransfer: "inside the EEA",
};

export const LAW_PRINTERS: LawPrinters = { gdpr: gdprPrinter };

export interface LawsToldFunction {
  (laws: object): readonly PrivacyLaw[];
}

// The laws something was told under, in the order the app declares them.
export const lawsTold: LawsToldFunction = (laws) => Object.keys(laws) as PrivacyLaw[];
