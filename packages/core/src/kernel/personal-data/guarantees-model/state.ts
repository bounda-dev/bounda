import { type Category, type Declaration, lawsLeft } from "./registry.ts";

// What the model keeps: what a deploy declares of each category, which keys each person holds and
// which value is under which key. It knows nothing of how the runtime stores any of it.

export type Person = "ana" | "bo";

export type ReadModel = "entries" | "accounts" | "histories" | "mirrors";

// What a query names to read what is kept, or restricted as well; nothing for `null`.
export type Basis = "erasure-exemption" | "legal-claims" | null;

export type Change = Partial<Declaration>;

export type Step =
  | { readonly do: "register" | "invoice" | "file" | "visit"; readonly who: Person }
  | { readonly do: "remind" | "greet"; readonly who: Person }
  | {
      readonly do: "forget";
      readonly who: Person;
      // Which categories, the person as a whole when `null`.
      readonly only: readonly Category[] | null;
      readonly objection: boolean;
    }
  | { readonly do: "restrict"; readonly who: Person; readonly only: "contact" | "records" | null }
  | { readonly do: "lift"; readonly who: Person }
  // Redacts one of the person's values that can still be, the `nth` of them round.
  | { readonly do: "redact"; readonly who: Person; readonly nth: number }
  | { readonly do: "rebuild"; readonly readModel: ReadModel }
  // After one with the address in `over`, replaced before it did any of its work.
  | { readonly do: "deploy"; readonly change: Change; readonly over?: Category }
  | { readonly do: "accept" }
  | { readonly do: "wait"; readonly days: number }
  // Waits until a day before, or after, a retention ends: the `nth` of those to come, round.
  | { readonly do: "near"; readonly side: "before" | "after"; readonly nth: number }
  | { readonly do: "backUp" }
  | { readonly do: "restore" };

export const RETENTIONS = ["30d", "1y", "3y", "6y"] as const;

export interface Rule {
  // `null` for ever.
  readonly retention: (typeof RETENTIONS)[number] | null;
  // Whether it outlives a forgetting on request, and one after an objection.
  readonly request: boolean;
  readonly objection: boolean;
}

export type Rules = Readonly<Record<Category, Rule>>;

export const CATEGORIES: readonly Category[] = [
  "default",
  "invoices",
  "contracts",
  "records",
  "contact",
];

// What the GDPR requires kept stays so while the tenant is under it, and what it only lets be kept
// while it is under no other law.
export const rulesOf = (declaration: Declaration): Rules => {
  const { records, contact, idle } = declaration;
  const laws = lawsLeft(declaration);
  const required = laws.includes("gdpr");
  return {
    default: { retention: idle, request: false, objection: false },
    invoices: { retention: "6y", request: required, objection: required },
    contracts: { retention: "6y", request: required, objection: required },
    records: {
      retention: records.retention,
      request: records.exempt && !laws.includes("keeps-nothing"),
      objection: false,
    },
    contact: { retention: contact.retention, request: false, objection: false },
  };
};

export const DAY_MS = 86_400_000;

const YEARS = { "1y": 1, "3y": 3, "6y": 6 } as const;

// Counted here rather than as the app counts it, so that one that ends early or late shows.
export const endOf = (start: number, { retention }: Pick<Rule, "retention">): number => {
  if (retention === null) return Number.POSITIVE_INFINITY;
  if (retention === "30d") return start + 30 * DAY_MS;
  const from = new Date(start);
  const end = new Date(start);
  end.setUTCFullYear(from.getUTCFullYear() + YEARS[retention]);
  // From the 29th of February to a year without one: the very end of the 28th.
  return end.getUTCMonth() === from.getUTCMonth()
    ? end.getTime()
    : Date.UTC(end.getUTCFullYear(), 2, 1) - 1;
};

const lasts = (rule: Rule): number => endOf(0, rule);

// Whether data would go that `accepted` keeps.
export const keepsLess = (declared: Rule, accepted: Rule): boolean =>
  lasts(declared) < lasts(accepted) ||
  (accepted.request && !declared.request) ||
  (accepted.objection && !declared.objection);

export const widest = (one: Rule, other: Rule): Rule => ({
  retention: lasts(one) >= lasts(other) ? one.retention : other.retention,
  request: one.request || other.request,
  objection: one.objection || other.objection,
});

export interface Key {
  readonly id: number;
  readonly person: Person;
  readonly category: Category;
  // `null` until an event names the person.
  lastActive: number | null;
  // The forgetting that kept it, `null` in force.
  keptBy: number | null;
  // Whether a move made it, for what was kept in another category: that forgetting left nothing of
  // this one under it.
  readonly moved: boolean;
}

export interface Value {
  readonly text: string;
  readonly person: Person;
  readonly event: string;
  readonly type: "CustomerRegistered" | "InvoiceIssued" | "RecordFiled";
  readonly field: string;
  readonly order: number;
  // When it was written.
  readonly at: number;
  // The key it is sealed under, `clear` in a field no mark reached, `null` once nothing opens it.
  under: number | "clear" | null;
  // The key of the read model's copy, where it is another than the event's; `none` once a rebuild
  // found nothing in the event to copy.
  copiedUnder: number | "none" | null;
  // The key of the category that copy was taken from, where it is another than the column's.
  copiedFrom: number | null;
  redacted: boolean;
  // Whether a forgetting ever kept it: from then on only a query that names a basis reads it.
  kept: boolean;
}

export interface Forgetting {
  readonly order: number;
  readonly person: Person;
  readonly whole: boolean;
  readonly categories: readonly Category[];
  readonly retained: readonly Category[];
  // When it was asked for, which a copy restored does not change, and the keys it reached.
  readonly at: number;
  readonly reason: Reason;
  readonly keys: readonly number[];
}

// What the one field that gathers a customer's tax ids holds, and the key it is under.
export interface History {
  readonly texts: readonly string[];
  readonly under: number;
}

// A text in the process's state, and the key it is under.
export interface Copied {
  readonly text: string;
  readonly person: Person;
  readonly under: number;
  // The key of the category it was copied from, where it is another than the field's.
  readonly from: number | null;
}

// What the process holds of a customer: the tax ids of their first invoice and of their last, and
// the email of the last in the category of those.
export interface Followed {
  readonly first: Copied | null;
  readonly last: Copied | null;
  readonly email: Copied | null;
}

interface Reminder {
  readonly person: Person;
  // When it runs, and whether it did, and failed.
  readonly at: number;
  ran: boolean;
  readonly values: readonly { readonly text: string; readonly under: number }[];
}

export interface Restriction {
  readonly id: number;
  readonly person: Person;
  readonly category: Category | null;
}

// Where the address may be, its own category last, and since when.
export interface Place {
  readonly address: readonly Category[];
  readonly since: number;
}

export interface Ruled {
  readonly rule: Rule;
  readonly since: number;
}

export interface Accepted {
  readonly rules: Rules;
  // Since when each category has its rule.
  readonly ruled: Readonly<Record<Category, number>>;
  // The rules each had before, oldest first, each with when it was accepted.
  readonly ruledBefore: Readonly<Record<Category, readonly Ruled[]>>;
  // The categories the address may be in, its own last; `null` before any deploy marked it.
  readonly address: readonly Category[] | null;
  // Since when it is there.
  readonly since: number;
  // Where it was before, oldest first.
  readonly before: readonly Place[];
}

// What the database holds, which a copy of it brings back.
export interface Database {
  order: number;
  keys: Key[];
  values: Value[];
  forgettings: Forgetting[];
  reminders: Reminder[];
  restrictions: Restriction[];
  activity: Record<Person, { last: number | null; forgotten: boolean }>;
  // The tax ids of the account by customer: those of their first invoice and of their last.
  accounts: Partial<Record<Person, { readonly first: string; readonly last: string }>>;
  // The tax ids of every invoice by customer, in one field.
  histories: Partial<Record<Person, History>>;
  // The state of the process by customer, and what every step of it wrote, which stays stored.
  follows: Partial<Record<Person, Followed>>;
  followed: Copied[];
  // Whose visits the process has yet to follow, one by one: its state held what a restriction holds.
  held: Person[];
  accepted: Accepted | null;
  // How many of the ledger's entries it holds.
  applied: number;
}

export type Reason = "requested" | "objection" | "retention";

export type Entry =
  | {
      readonly kind: "forgetting";
      readonly person: Person;
      readonly only: readonly Category[] | null;
      readonly reason: Reason;
      readonly at: number;
      readonly keys: readonly number[];
      // What its database kept of it.
      readonly retained: readonly Category[];
    }
  | { readonly kind: "redaction"; readonly text: string }
  | { readonly kind: "restriction"; readonly restriction: Restriction }
  | { readonly kind: "lift"; readonly ids: readonly number[] };

/**
 * The defects known and not fixed. Each is pinned by its name in `guarantees.test.ts`, and a step
 * that would run into one is not taken, unless it says otherwise: once it is fixed, remove it here
 * and what names it.
 */
export type Defect =
  // A field that gathers what was kept and what was given since is under the kept key alone: it
  // goes whole with it, though a rebuild brings back what was given since, and lasts as long, though
  // a restriction holds that key past what destroyed the rest. The same for one made of an event that
  // holds both in the category, once a field moved there. Its steps are taken, and such a field is
  // let read either.
  | "PD19"
  // An objection made once the tenant left the GDPR ends nothing that a forgetting before kept, as
  // the law left gives none.
  | "OBJECTION-AFTER-LEAVING"
  // Someone forgotten who had nothing sealed is forgotten again in a copy whose walk is not over, and
  // in another is not: their retention, of nothing, is counted there or is not. The same of someone
  // forgotten again once the law kept something of theirs the copy never held, as the address moved.
  | "NOTHING-HELD"
  // A step of the process that waited for a restriction runs before the retention, once it is lifted,
  // and counts as activity of the person: what was past its days by then is kept for as long again.
  | "LIFT-AFTER-DAYS";

export interface State {
  readonly declared: Declaration;
  readonly db: Database;
  // Outside the database, as no restore takes it back.
  readonly ledger: readonly Entry[];
  readonly ledgerAccepted: Accepted | null;
  // The last copy taken.
  readonly copy: Database | null;
  readonly nextId: number;
  // The texts the process was handed in the last step, which no redaction of an invoice reaches.
  readonly handed: readonly string[];
}

/**
 * The values a step writes, with the event that holds them: none for a reminder or a greeting, which
 * holds them in its payload.
 */
export interface Written {
  readonly event: string;
  readonly texts: Readonly<Record<string, string>>;
}

export const FIELDS = {
  register: { type: "CustomerRegistered", fields: { name: "default", email: "contact" } },
  invoice: {
    type: "InvoiceIssued",
    fields: { taxId: "invoices", address: "address", email: "contact" },
  },
  file: { type: "RecordFiled", fields: { note: "records" } },
  remind: { type: null, fields: { email: "contact", taxId: "invoices" } },
  greet: { type: null, fields: { name: "default" } },
} as const;

export type Write = Extract<
  Step,
  { readonly do: "register" | "invoice" | "file" | "visit" | "remind" | "greet" }
>;

export type Scheduling = Extract<Write, { readonly do: "remind" | "greet" }>;

export const isScheduling = (step: Step): step is Scheduling =>
  step.do === "remind" || step.do === "greet";

export const isWrite = (step: Step): step is Write => step.do in FIELDS || step.do === "visit";
