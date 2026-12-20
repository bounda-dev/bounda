import {
  type AutomatedDecisions,
  type BoundaClient,
  type DeclaresPersonalData,
  DomainError,
  type EventPayloadArgs,
  type FieldsArgs,
  type ForgetsPersonalData,
  type ImplementationModule,
  type Instant,
  type ObjectionPendingCategoriesOf,
  type PersonalDataCategories,
  type PersonalDataCategory,
  type PersonalDataKind,
  type PersonalDataLaws,
  type PolicyModule,
  type PrivacyLaw,
  type ProcessDeadlineField,
  type ProcessHandlerReturnCheck,
  type ProcessStateOf,
  type Registry,
  type SpecialCategoryKind,
  type Table,
} from "@bounda-dev/core";
import type { Adapter, AdapterDefinition } from "@bounda-dev/core/adapter";
import { defineConfig } from "@bounda-dev/core/config";
import { describe, expectTypeOf, it } from "vitest";
import type { Commands, PersonalData } from "./fixtures/order-app/.bounda/types.ts";
import type { Event as CustomerRegistered } from "./fixtures/order-app/app/domain/customer/+types/customer-registered.ts";
import type { Command as RegisterCustomer } from "./fixtures/order-app/app/domain/customer/commands/+types/register-customer.ts";
import type { Command as PayOrder } from "./fixtures/order-app/app/domain/order/commands/+types/pay-order.ts";
import type { Command as PlaceOrder } from "./fixtures/order-app/app/domain/order/commands/+types/place-order.ts";
import type { Inventory } from "./fixtures/order-app/app/domain/order/inventory.ts";
import type { Process as AtNextReminder } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/at-next-reminder.ts";
import type { Process as OrderPayment } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/index.ts";
import type { Process as OnOrderPaid } from "./fixtures/order-app/app/domain/order/processes/order-payment/+types/on-order-paid.ts";
import type { Projection as ProjectCustomerRegistered } from "./fixtures/order-app/app/read/customer-directory/projections/customer/+types/customer-registered.ts";
import type { Query as GetCustomer } from "./fixtures/order-app/app/read/customer-directory/queries/+types/get-customer.ts";

import type { Projection as ProjectOrderClosed } from "./fixtures/order-app/app/read/order-summary/projections/order/+types/order-closed.ts";
import type { Projection as ProjectOrderPlaced } from "./fixtures/order-app/app/read/order-summary/projections/order/+types/order-placed.ts";

type OrderPaymentModule =
  typeof import("./fixtures/order-app/app/domain/order/processes/order-payment/index.ts");

declare const sqlite: AdapterDefinition<"sqlite", { path: string }>;
// The fixture declares personal data, so every config here names a forget ledger, as
// `defineConfig` requires of it.
declare const ledger: { readonly store: Adapter };

describe("what does not compile", () => {
  it("an at- handler for a field that is not a deadline() of the state", () => {
    // @ts-expect-error paidAt is an instant(), which only records a moment
    type RecordedMoment = ProcessDeadlineField<OrderPaymentModule, "paidAt">;
    // @ts-expect-error reminders is not a moment at all
    type Counter = ProcessDeadlineField<OrderPaymentModule, "reminders">;
    // @ts-expect-error the state has no such field
    type Typo = ProcessDeadlineField<OrderPaymentModule, "nextRemindr">;
    const fields: [RecordedMoment?, Counter?, Typo?] = [];
    void fields;
  });

  it("a rejection the command does not declare", () => {
    const handler = ({ reject }: PayOrder.HandlerArgs) => {
      // @ts-expect-error pay-order declares NotPlaced only
      return reject("Typo");
    };
    void handler;
    const policy = async ({ commands }: OnOrderPaid.HandlerArgs) => {
      const paid = await commands.payOrder({ orderId: "o-1", method: "card", reference: "r" });
      // @ts-expect-error pay-order never rejects with Typo
      if (paid.rejected === "Typo") return;
      const cancelled = await commands.cancelOrder({ orderId: "o-1", reason: "r" });
      // @ts-expect-error cancel-order declares no rejections
      if (cancelled.rejected === "NotPlaced") return;
    };
    void policy;
  });

  it("reading the case a command's delay rules out", () => {
    const policy = async ({ commands }: OnOrderPaid.HandlerArgs) => {
      const payment = { orderId: "o-1", method: "card", reference: "r" } as const;
      const paid = await commands.payOrder(payment);
      // @ts-expect-error without delay the command is never scheduled
      if (paid.scheduled === true) return;
      const later = await commands.payOrder(payment, { delay: "1h" });
      // @ts-expect-error with delay nothing was decided yet
      return later.eventTypes;
    };
    void policy;
    const request = async (commands: Commands) => {
      const payment = { orderId: "o-1", method: "card", reference: "r" } as const;
      const paid = await commands.payOrder(payment);
      // @ts-expect-error without delay the command is stored, not scheduled
      return paid.executeAt;
    };
    void request;
  });

  it("a DomainError built by hand", () => {
    // @ts-expect-error only reject() makes the Rejection a DomainError takes
    const error = new DomainError({ code: "NotPlaced", message: "no" });
    void error;
  });

  it("a delay after() cannot read", () => {
    const handler = ({ state, after }: OnOrderPaid.HandlerArgs) => ({
      ...state,
      // @ts-expect-error "24x" has no unit after() knows
      nextReminder: after("24x"),
    });
    void handler;
  });

  it("a handler that returns a state its process refuses", () => {
    type State = ProcessStateOf<OrderPaymentModule>;
    type Returning<Result> = { handler: () => Result };
    type Accepted = [
      ProcessHandlerReturnCheck<State, Returning<{ reminders: number }>>,
      ProcessHandlerReturnCheck<State, Returning<Promise<State>>>,
      ProcessHandlerReturnCheck<State, Returning<undefined>>,
      ProcessHandlerReturnCheck<State, Returning<{ nextReminder: Instant | null }>>,
      ProcessHandlerReturnCheck<
        State,
        Returning<Promise<{ reminders: number } | { paidAt: null } | undefined>>
      >,
      ProcessHandlerReturnCheck<State, Returning<void>>,
      ProcessHandlerReturnCheck<State, Returning<{ contact: null; customerId: string }>>,
    ];
    type Plain = Returning<{ nextReminder: string }>;
    type Wrong = Returning<{ reminders: "1" }>;
    type Other = Returning<Promise<string>>;
    // @ts-expect-error a deadline takes an Instant from after() or asInstant, not a plain string
    type PlainString = ProcessHandlerReturnCheck<State, Plain>;
    // @ts-expect-error reminders is a number
    type WrongField = ProcessHandlerReturnCheck<State, Wrong>;
    type NotAnEmail = Returning<{ contact: number }>;
    // @ts-expect-error a personal field keeps its schema's type, null aside
    type WrongPersonal = ProcessHandlerReturnCheck<State, NotAnEmail>;
    // @ts-expect-error a handler returns the next state, not anything else
    type NotAState = ProcessHandlerReturnCheck<State, Other>;
    type Misspelt = Returning<{ reminders: number; remindrs: number }>;
    type MisspeltInABranch = Returning<
      Promise<{ reminders: number } | { paidAt: null; remindrs: number } | undefined>
    >;
    // @ts-expect-error remindrs is not a field of the state, so the schema would drop it
    type Typo = ProcessHandlerReturnCheck<State, Misspelt>;
    // @ts-expect-error in any branch of what it returns
    type TypoInABranch = ProcessHandlerReturnCheck<State, MisspeltInABranch>;
    const checks: [
      Accepted?,
      PlainString?,
      WrongField?,
      WrongPersonal?,
      NotAState?,
      Typo?,
      TypoInABranch?,
    ] = [];
    void checks;
  });

  it("an at- handler that leaves out its deadline", () => {
    type State = ProcessStateOf<OrderPaymentModule>;
    type Field = ProcessDeadlineField<OrderPaymentModule, "nextReminder">;
    type Returning<Result> = { handler: () => Result };
    type Accepted = [
      ProcessHandlerReturnCheck<State, Returning<{ nextReminder: null }>, Field>,
      ProcessHandlerReturnCheck<
        State,
        Returning<Promise<{ reminders: number; nextReminder: Instant }>>,
        Field
      >,
    ];
    // @ts-expect-error left out, the deadline would stay at the moment that came due
    type LeftOut = ProcessHandlerReturnCheck<State, Returning<{ reminders: number }>, Field>;
    // @ts-expect-error nothing keeps the deadline at the moment that came due too
    type Nothing = ProcessHandlerReturnCheck<State, Returning<Promise<undefined>>, Field>;
    type Misspelt = Returning<{ nextReminder: null; remindrs: number }>;
    // @ts-expect-error remindrs is not a field of the state
    type Typo = ProcessHandlerReturnCheck<State, Misspelt, Field>;
    const checks: [Accepted?, LeftOut?, Nothing?, Typo?] = [];
    void checks;
  });

  it("a field returned by a process without state", () => {
    type State = ProcessStateOf<{ readonly config: () => { readonly startedBy: [] } }>;
    type Returning<Result> = { handler: () => Result };
    type Accepted = [
      ProcessHandlerReturnCheck<State, Returning<undefined>>,
      ProcessHandlerReturnCheck<State, Returning<Promise<void>>>,
      ProcessHandlerReturnCheck<State, Returning<Record<never, never>>>,
    ];
    type Seen = Returning<{ seen: true }>;
    // @ts-expect-error a process without state has no field to set
    type Field = ProcessHandlerReturnCheck<State, Seen>;
    const checks: [Accepted?, Field?] = [];
    void checks;
  });

  it("a where operator a field's type has no use for, or an operand of another type", () => {
    interface Row {
      readonly id: string;
      readonly active: boolean;
      readonly tags: readonly string[];
      readonly total: number;
      readonly status: "placed" | "paid";
    }
    const table = {} as Table<Row>;
    // @ts-expect-error a boolean has no order to range over
    void table.findMany({ where: { active: { gt: false } } });
    // @ts-expect-error a JSON value matches by equality only
    void table.findMany({ where: { tags: { in: [["a"]] } } });
    // @ts-expect-error the operand has the field's type
    void table.count({ total: { gte: "10" } });
    // @ts-expect-error a value outside the field's union
    void table.findOne({ status: { in: ["cancelled"] } });
    // @ts-expect-error a required field always has a value
    void table.delete({ total: null });
    // @ts-expect-error a range takes no null
    void table.findMany({ where: { total: { lt: null } } });
    // @ts-expect-error no such operator
    void table.update({ total: { between: 1 } }, {});
    // @ts-expect-error no such field
    void table.findMany({ where: { missing: 1 } });
  });

  it("a plain string where an Instant is expected", () => {
    // @ts-expect-error a plain string is not an Instant
    const moment: Instant = "2026-01-01T00:00:00.000Z";
    const handler = ({ state }: AtNextReminder.DeadlineArgs) => ({
      ...state,
      nextReminder: moment,
    });
    void handler;
  });

  it("marking personal data in a query, or reading it as if it could not be forgotten", () => {
    // @ts-expect-error a query's payload has no personal: queries are never stored
    const query = ({ z, personal }: GetCustomer.PayloadArgs) =>
      z.object({ email: personal(z.email()) });
    void query;
    const builder = ({ events }: RegisterCustomer.HandlerArgs) => [
      // @ts-expect-error a personal field is written as its schema takes it, never as null
      events.customerRegistered({ email: null }),
    ];
    void builder;
    // A field sealed at rest reads as null once its person is forgotten, as the event's does.
    const projection = async ({ event, table }: ProjectCustomerRegistered.Args) => {
      await table.upsert({ customerId: event.aggregateId, email: event.payload.email });
    };
    void projection;
    const evolve = ({ event }: CustomerRegistered.EvolveArgs) =>
      // @ts-expect-error the same in evolve
      event.payload.email.toLowerCase();
    void evolve;
    const marks = ({ z, personal, person }: EventPayloadArgs) =>
      z.object({ customerId: person(z.string()), email: personal(z.email()) });
    void marks;
  });

  it("a category bounda.personal-data.ts does not declare, or a declaration Bounda cannot read", () => {
    const marks = ({ z, personal }: EventPayloadArgs) =>
      z.object({
        note: personal(z.string(), { category: "delivery" }),
        // @ts-expect-error a misspelled category does not compile
        invoice: personal(z.string(), { category: "invoice" }),
        // @ts-expect-error nor a category bounda.personal-data.ts retired
        points: personal(z.string(), { category: "loyalty" }),
      });
    void marks;
    const fields = ({ f }: FieldsArgs) => ({
      // @ts-expect-error nor in a read model's view
      note: f.string().personal({ category: "deliveries" }),
      // @ts-expect-error nor a retired one
      points: f.string().personal({ category: "loyalty" }),
    });
    void fields;
    const forget = (app: BoundaClient) => [
      app.forget("c-1", { categories: ["default", "invoices"] }),
      // A retired category still names what was marked in it.
      app.forget("c-1", { categories: ["loyalty"] }),
      // @ts-expect-error nor in forget
      app.forget("c-1", { categories: ["profile"] }),
    ];
    void forget;
    type Expect<Check extends true> = Check;
    const year: PersonalDataCategory = {
      basis: "legal-obligation",
      retention: "6y",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const weeks: PersonalDataCategory = {
      basis: "consent",
      // @ts-expect-error a retention takes days, months or years, never weeks
      retention: "2w",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const unsaid: PersonalDataCategory = {
      basis: "consent",
      retention: "1d",
      // @ts-expect-error a category says at least one purpose
      purposes: [],
      holds: [],
      // @ts-expect-error and comes from a source Bounda knows
      sources: ["rumour"],
    };
    // @ts-expect-error a category names its basis
    const unbased: PersonalDataCategory = {
      retention: "1d",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    // @ts-expect-error and its retention
    const unbounded: PersonalDataCategory = {
      basis: "consent",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    // @ts-expect-error and what it holds
    const unheld: PersonalDataCategory = {
      basis: "consent",
      retention: "1d",
      purposes: ["Serve the person"],
      sources: ["data-subject"],
    };
    const retired: PersonalDataCategory = { ...year, retired: true };
    // @ts-expect-error a category in use leaves retired out
    const unretired: PersonalDataCategory = { ...year, retired: false };
    void [year, weeks, unsaid, unbased, unbounded, unheld, retired, unretired];
    interface Profile {
      readonly basis: "consent";
      readonly retention: "1d";
      readonly purposes: readonly ["Greet them"];
      readonly holds: readonly ["identifiers"];
      readonly sources: readonly [{ readonly kind: "third-party"; readonly name: "A broker" }];
    }
    interface Scoring {
      readonly categories: readonly ["profile"];
      readonly logic: "A score of their answers";
      readonly significance: "Whether they may pay later";
      readonly consequences: "Paying upfront";
      readonly profiling: true;
      readonly ground: "contract";
    }
    type Complete = Expect<
      DeclaresPersonalData<{
        readonly laws: readonly ["gdpr"];
        readonly categories: { readonly profile: Profile };
        readonly automatedDecisions: { readonly scoring: Scoring };
      }>
    >;
    type DeclaresDefault = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly default: Profile };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    type UnknownBasis = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Omit<Profile, "basis"> & { basis: "whim" } };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    // @ts-expect-error "default" is the category of fields marked without one
    type Default = Expect<DeclaresPersonalData<DeclaresDefault>>;
    // @ts-expect-error a basis article 6 does not name
    type Basis = Expect<DeclaresPersonalData<UnknownBasis>>;
    type WithoutBasis = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Omit<Profile, "basis"> };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    type WithoutRetention = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Omit<Profile, "retention"> };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    // @ts-expect-error a category without a basis
    type Unbased = Expect<DeclaresPersonalData<WithoutBasis>>;
    // @ts-expect-error a category without a retention
    type Unbounded = Expect<DeclaresPersonalData<WithoutRetention>>;
    type WithoutHolds = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Omit<Profile, "holds"> };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    // @ts-expect-error a category that does not say what it holds
    type Unheld = Expect<DeclaresPersonalData<WithoutHolds>>;
    type OnlyLaws = { readonly laws: readonly ["gdpr"] };
    // @ts-expect-error a module without categories
    type Nothing = Expect<DeclaresPersonalData<OnlyLaws>>;
    type SilentModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Profile };
    };
    type UndeclaredModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Profile };
      readonly automatedDecisions: {
        readonly scoring: Omit<Scoring, "categories"> & {
          readonly categories: readonly ["credit"];
        };
      };
    };
    type RetiredModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Profile & { readonly retired: true } };
      readonly automatedDecisions: { readonly scoring: Scoring };
    };
    type GroundlessModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly profile: Profile };
      readonly automatedDecisions: {
        readonly scoring: Omit<Scoring, "ground"> & { readonly ground: "whim" };
      };
    };
    // @ts-expect-error a module that does not say whether it decides by automated means alone
    type Silent = Expect<DeclaresPersonalData<SilentModule>>;
    // @ts-expect-error a decision on a category the module does not declare
    type Undeclared = Expect<DeclaresPersonalData<UndeclaredModule>>;
    // @ts-expect-error a decision on a category the module retired
    type Retired = Expect<DeclaresPersonalData<RetiredModule>>;
    // @ts-expect-error a decision article 22(2) does not allow
    type Groundless = Expect<DeclaresPersonalData<GroundlessModule>>;
    const checks: [
      Complete?,
      Default?,
      Basis?,
      Unbased?,
      Unbounded?,
      Unheld?,
      Nothing?,
      Silent?,
      Undeclared?,
      Retired?,
      Groundless?,
    ] = [];
    void checks;
  });

  it("laws that name none, one twice or one Bounda does not admit", () => {
    const declared = ["gdpr"] satisfies PersonalDataLaws;
    expectTypeOf(declared).toEqualTypeOf<["gdpr"]>();
    // @ts-expect-error a law Bounda does not admit
    const unadmitted = ["ccpa"] satisfies PersonalDataLaws;
    // @ts-expect-error nor beside one it does
    const beside = ["gdpr", "ccpa"] satisfies PersonalDataLaws;
    // @ts-expect-error an app is under at least one law
    const none = [] satisfies PersonalDataLaws;
    // @ts-expect-error and names it once
    const twice = ["gdpr", "gdpr"] satisfies PersonalDataLaws;
    // @ts-expect-error in a list
    const bare = "gdpr" satisfies PersonalDataLaws;
    void [unadmitted, beside, none, twice, bare];
    type Expect<Check extends true> = Check;
    type Under<Laws> = {
      readonly laws: Laws;
      readonly categories: Readonly<Record<never, never>>;
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    type Declared = Expect<DeclaresPersonalData<Under<typeof declared>>>;
    type Constant = Expect<DeclaresPersonalData<Under<readonly ["gdpr"]>>>;
    const refused =
      "bounda.personal-data.ts exports laws that name none, one twice or one Bounda does not admit: it admits gdpr; type them with satisfies PersonalData.Laws" as const;
    expectTypeOf<DeclaresPersonalData<Under<["ccpa"]>>>().toEqualTypeOf<typeof refused>();
    expectTypeOf<DeclaresPersonalData<Under<[]>>>().toEqualTypeOf<typeof refused>();
    expectTypeOf<DeclaresPersonalData<Under<["gdpr", "gdpr"]>>>().toEqualTypeOf<typeof refused>();
    expectTypeOf<DeclaresPersonalData<Under<"gdpr">>>().toEqualTypeOf<typeof refused>();
    const bareList = ["gdpr"];
    const constant = ["gdpr"] as const;
    const widened =
      'bounda.personal-data.ts exports laws that TypeScript widened, as it does to string[], so their type no longer says which they are: write ["gdpr"] satisfies PersonalData.Laws, or ["gdpr"] as const' as const;
    expectTypeOf<DeclaresPersonalData<Under<typeof bareList>>>().toEqualTypeOf<typeof widened>();
    expectTypeOf<DeclaresPersonalData<Under<PrivacyLaw[]>>>().toEqualTypeOf<typeof widened>();
    expectTypeOf<DeclaresPersonalData<Under<typeof constant>>>().toEqualTypeOf<true>();
    void [bareList, constant];
    const missing =
      'bounda.personal-data.ts must export laws, the privacy laws the app is under, ["gdpr"]: gdpr is the only one Bounda admits' as const;
    expectTypeOf<DeclaresPersonalData<Omit<Under<["gdpr"]>, "laws">>>().toEqualTypeOf<
      typeof missing
    >();
    // Said before what the categories lack.
    expectTypeOf<DeclaresPersonalData<{ readonly other: true }>>().toEqualTypeOf<typeof missing>();
    // @ts-expect-error which `.bounda/types.ts` fails to compile on
    type Missing = Expect<DeclaresPersonalData<{ readonly other: true }>>;
    const checks: [Declared?, Constant?, Missing?] = [];
    void checks;
  });

  it("special categories of data or criminal data without what articles 9, 10 and 22(4) ask", () => {
    type Expect<Check extends true> = Check;
    const said = {
      basis: "contract",
      retention: "1y",
      purposes: ["Treat them"],
      sources: ["data-subject"],
    } as const;
    const special = { condition: "explicit-consent" } as const;
    const criminal = { authority: "law" } as const;
    const accepted: readonly PersonalDataCategory[] = [
      { ...said, holds: [] },
      { ...said, holds: ["identifiers", "biometric-not-identifying", "administrative-sanctions"] },
      { ...said, holds: ["health", "identifiers"], special },
      { ...said, holds: ["criminal-records", "identifiers"], criminal },
      { ...said, holds: ["health", "criminal-records"], special, criminal },
    ];
    const gossip: PersonalDataCategory = {
      ...said,
      // @ts-expect-error a kind of data Bounda does not know
      holds: ["identifiers", "gossip"],
    };
    const single: PersonalDataCategory = {
      ...said,
      // @ts-expect-error a list, of one kind too
      holds: "identifiers",
    };
    // @ts-expect-error special categories of data without the condition of article 9(2)
    const unconditioned: PersonalDataCategory = { ...said, holds: ["identifiers", "health"] };
    const whim: PersonalDataCategory = {
      ...said,
      holds: ["health"],
      // @ts-expect-error a condition article 9(2) does not name
      special: { condition: "whim" },
    };
    const kinds: PersonalDataCategory = {
      ...said,
      holds: ["health"],
      // @ts-expect-error which says no kinds: holds does
      special: { kinds: ["health"], condition: "explicit-consent" },
    };
    // @ts-expect-error criminal data without the authority of article 10
    const unauthorised: PersonalDataCategory = { ...said, holds: ["criminal-records"] };
    const court: PersonalDataCategory = {
      ...said,
      holds: ["criminal-records"],
      // @ts-expect-error an authority article 10 does not name
      criminal: { authority: "court" },
    };
    const both = ["health", "criminal-records"] as const;
    // @ts-expect-error both kinds with the condition alone
    const unauthorisedToo: PersonalDataCategory = { ...said, holds: both, special };
    // @ts-expect-error both kinds with the authority alone
    const unconditionedToo: PersonalDataCategory = { ...said, holds: both, criminal };
    void [accepted, gossip, single, unconditioned, whim, kinds, unauthorised, court];
    void [unauthorisedToo, unconditionedToo];
    // Every kind of data the GDPR asks a condition for, and no other.
    type Asks<Kind extends PersonalDataKind> = Kind extends unknown
      ? { readonly holds: readonly [Kind] } & typeof said extends PersonalDataCategory
        ? never
        : Kind
      : never;
    expectTypeOf<Asks<PersonalDataKind>>().toEqualTypeOf<
      SpecialCategoryKind | "criminal-records"
    >();
    // With `satisfies`, as in bounda.personal-data.ts, the error lands on the category's own name.
    const named = {
      care: { ...said, holds: ["health"], special },
      // @ts-expect-error special categories of data without their condition
      unconditioned: { ...said, holds: ["health"] },
      // @ts-expect-error criminal data without its authority
      unauthorised: { ...said, holds: ["criminal-records"] },
      // @ts-expect-error what it holds
      unheld: { ...said },
    } satisfies PersonalData.Categories;
    void named;
    const decisions = {
      triage: {
        categories: ["care"],
        logic: "A score",
        significance: "How soon",
        consequences: "Later",
        profiling: true,
        ground: "contract",
      },
    } satisfies AutomatedDecisions<"care">;
    const undeclared = {
      triage: {
        // @ts-expect-error a decision names categories the app declares
        categories: ["credit"],
        logic: "A score",
        significance: "How soon",
        consequences: "Later",
        profiling: true,
        ground: "contract",
      },
    } satisfies AutomatedDecisions<"care">;
    void [decisions, undeclared];
    interface Care {
      readonly basis: "contract";
      readonly retention: "1y";
      readonly purposes: readonly ["Treat them"];
      readonly holds: readonly ["health"];
      readonly sources: readonly ["data-subject"];
      readonly special: { readonly condition: "explicit-consent" };
    }
    interface Triage {
      readonly categories: readonly ["care", "default"];
      readonly logic: "A score of their symptoms";
      readonly significance: "How soon they are seen";
      readonly consequences: "A later appointment";
      readonly profiling: true;
      readonly ground: "explicit-consent";
      readonly measures: "A nurse reviews it";
    }
    type Public = Omit<Care, "holds" | "special"> & {
      readonly holds: readonly ["biometric"];
      readonly special: { readonly condition: "substantial-public-interest" };
    };
    type Treated = Omit<Care, "special"> & {
      readonly special: { readonly condition: "health-or-social-care" };
    };
    type Convictions = Omit<Care, "holds" | "special"> & {
      readonly holds: readonly ["criminal-records"];
      readonly criminal: { readonly authority: "law" };
    };
    type Complete = Expect<
      DeclaresPersonalData<{
        readonly laws: readonly ["gdpr"];
        readonly categories: {
          readonly care: Care;
          readonly public: Public;
          readonly treated: Treated;
          readonly record: Convictions;
        };
        readonly automatedDecisions: {
          readonly triage: Triage;
          readonly gate: Omit<Triage, "categories"> & {
            readonly categories: readonly ["public"];
          };
          readonly vetting: Omit<Triage, "categories" | "measures"> & {
            readonly categories: readonly ["record", "default"];
          };
        };
      }>
    >;
    type KeptModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: {
        readonly care: Omit<Care, "basis"> & { readonly basis: "legal-obligation" };
      };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    type UnallowedModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly care: Care; readonly treated: Treated };
      readonly automatedDecisions: {
        readonly triage: Omit<Triage, "categories"> & {
          readonly categories: readonly ["care", "treated"];
        };
      };
    };
    type UnmeasuredModule = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly care: Care };
      readonly automatedDecisions: { readonly triage: Omit<Triage, "measures"> };
    };
    type Declaring<Category> = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly care: Category };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    type Holding<Kind> = Omit<Care, "holds"> & { readonly holds: readonly [Kind] };
    type Accused = Omit<Convictions, "holds"> & { readonly holds: readonly ["identifiers"] };
    // @ts-expect-error special data kept past a forgetting on consent a withdrawal ends
    type Kept = Expect<DeclaresPersonalData<KeptModule>>;
    // @ts-expect-error a decision on special data article 22(4) does not allow
    type Unallowed = Expect<DeclaresPersonalData<UnallowedModule>>;
    // @ts-expect-error a decision on special data without its measures
    type Unmeasured = Expect<DeclaresPersonalData<UnmeasuredModule>>;
    // @ts-expect-error a kind of data Bounda does not know
    type UnknownKind = Expect<DeclaresPersonalData<Declaring<Holding<"gossip">>>>;
    // @ts-expect-error special categories of data without their condition
    type Unconditioned = Expect<DeclaresPersonalData<Declaring<Omit<Care, "special">>>>;
    // @ts-expect-error criminal data without its authority
    type Unauthorised = Expect<DeclaresPersonalData<Declaring<Omit<Convictions, "criminal">>>>;
    // @ts-expect-error a condition for special categories of data it does not hold
    type Conditioned = Expect<DeclaresPersonalData<Declaring<Holding<"identifiers">>>>;
    // @ts-expect-error an authority for criminal data it does not hold
    type Authorised = Expect<DeclaresPersonalData<Declaring<Accused>>>;
    const conditioned =
      'bounda.personal-data.ts: category "care" gives special, while its holds names no special category of data (article 9): leave special out, or add to holds what it contains' as const;
    const authorised =
      'bounda.personal-data.ts: category "care" gives criminal, while its holds names no criminal-records (article 10): leave criminal out, or add them to holds' as const;
    expectTypeOf<DeclaresPersonalData<Declaring<Holding<"identifiers">>>>().toEqualTypeOf<
      typeof conditioned
    >();
    expectTypeOf<
      DeclaresPersonalData<Declaring<Omit<Care, "holds"> & { readonly holds: readonly [] }>>
    >().toEqualTypeOf<typeof conditioned>();
    expectTypeOf<DeclaresPersonalData<Declaring<Accused>>>().toEqualTypeOf<typeof authorised>();
    const checks: [
      Complete?,
      Kept?,
      Unallowed?,
      Unmeasured?,
      UnknownKind?,
      Unconditioned?,
      Unauthorised?,
      Conditioned?,
      Authorised?,
    ] = [];
    void checks;
  });

  it("a value under a law's name that the law does not admit, or under a name the app is not under", () => {
    type Expect<Check extends true> = Check;
    const said = {
      retention: "1y",
      purposes: ["Serve them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    } as const;
    const named = {
      orders: { ...said, basis: { gdpr: "legal-obligation" } },
      care: {
        ...said,
        basis: { gdpr: "contract" },
        holds: ["health"],
        special: { gdpr: { condition: "health-or-social-care" } },
      },
      whim: {
        ...said,
        // @ts-expect-error a basis the law does not name, under its name
        basis: { gdpr: "whim" },
      },
      rest: {
        ...said,
        // @ts-expect-error otherwise, where it would answer for no law
        basis: { gdpr: "contract", otherwise: "contract" },
      },
      other: {
        ...said,
        // @ts-expect-error a law the app is not under
        basis: { gdpr: "contract", other: "contract" },
      },
      unsaid: {
        ...said,
        basis: "contract",
        // @ts-expect-error undefined under the law's name
        erasureExemption: { gdpr: undefined },
      },
    } satisfies PersonalData.Categories;
    const decisions = {
      scoring: {
        categories: ["delivery"],
        logic: "A score",
        significance: "Credit",
        consequences: "None",
        profiling: true,
        ground: { gdpr: "contract" },
      },
      ungrounded: {
        categories: ["delivery"],
        logic: "A score",
        significance: "Credit",
        consequences: "None",
        profiling: true,
        // @ts-expect-error a ground the law does not name, under its name
        ground: { gdpr: "whim" },
      },
    } satisfies PersonalData.AutomatedDecisions;
    void [named, decisions];
    // What the law checks of a category, it checks of the value under its name.
    interface Care {
      readonly basis: { readonly gdpr: "legal-obligation" };
      readonly retention: "1y";
      readonly purposes: readonly ["Treat them"];
      readonly holds: readonly ["health"];
      readonly sources: readonly ["data-subject"];
      readonly special: { readonly gdpr: { readonly condition: "legal-claims" } };
    }
    type Declaring<Category, Decisions = Readonly<Record<string, never>>> = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly care: Category };
      readonly automatedDecisions: Decisions;
    };
    interface Triage {
      readonly categories: readonly ["care"];
      readonly logic: "A score";
      readonly significance: "How soon";
      readonly consequences: "Later";
      readonly profiling: true;
      readonly ground: { readonly gdpr: "contract" };
      readonly measures: "A nurse reviews it";
    }
    type Consented = Omit<Care, "special"> & {
      readonly special: { readonly gdpr: { readonly condition: "explicit-consent" } };
    };
    type Complete = Expect<DeclaresPersonalData<Declaring<Care>>>;
    // @ts-expect-error special data kept past a forgetting on consent a withdrawal ends
    type Kept = Expect<DeclaresPersonalData<Declaring<Consented>>>;
    // @ts-expect-error a decision on special data article 22(4) does not allow
    type Unallowed = Expect<DeclaresPersonalData<Declaring<Care, { readonly triage: Triage }>>>;
    expectTypeOf<DeclaresPersonalData<Declaring<Consented>>>().toEqualTypeOf<
      DeclaresPersonalData<
        Declaring<
          Omit<Consented, "basis" | "special"> & {
            readonly basis: "legal-obligation";
            readonly special: { readonly condition: "explicit-consent" };
          }
        >
      >
    >();
    // An object fits a union when each of its keys is one of some member's, so what types the
    // declaration lets this through: the check of the whole declaration is what refuses it.
    type Both = Omit<Care, "special"> & {
      readonly special: {
        readonly condition: "legal-claims";
        readonly gdpr: { readonly condition: "legal-claims" };
      };
    };
    // @ts-expect-error a condition alone beside one under the law's name
    type Twice = Expect<DeclaresPersonalData<Declaring<Both>>>;
    type Unsaid = Omit<Care, "special"> & { readonly special: { readonly gdpr: undefined } };
    // @ts-expect-error undefined under the law's name
    type Unanswered = Expect<DeclaresPersonalData<Declaring<Unsaid>>>;
    const checks: [Complete?, Kept?, Unallowed?, Twice?, Unanswered?] = [];
    void checks;
  });

  it("purposes and erasure exemptions that articles 17(3), 21 and 89(1) do not allow", () => {
    type Expect<Check extends true> = Check;
    const said = {
      retention: "1y",
      purposes: ["Write to them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    } as const;
    const news: PersonalDataCategory = {
      basis: "consent",
      ...said,
      processedFor: ["direct-marketing"],
    };
    const study: PersonalDataCategory = {
      basis: "legitimate-interests",
      ...said,
      processedFor: ["statistics", "scientific-or-historical-research"],
      erasureExemption: "archiving-research-or-statistics",
    };
    const whim: PersonalDataCategory = {
      basis: "consent",
      ...said,
      // @ts-expect-error a purpose the GDPR has no rules of its own for
      processedFor: ["gossip"],
    };
    const none: PersonalDataCategory = {
      basis: "consent",
      ...said,
      // @ts-expect-error at least one purpose when given
      processedFor: [],
    };
    const claimed: PersonalDataCategory = {
      basis: "contract",
      ...said,
      // @ts-expect-error an exemption a basis or a condition carries, never claimed
      erasureExemption: "legal-obligation",
    };
    void [news, study, whim, none, claimed];
    // With `satisfies`, as in bounda.personal-data.ts: the literals the checks read stay.
    const categories = {
      news: { basis: "consent", ...said, processedFor: ["direct-marketing"] },
      offers: { basis: "legitimate-interests", ...said, processedFor: ["direct-marketing"] },
      census: { basis: "public-task", ...said, processedFor: ["statistics"] },
      lab: {
        basis: "contract",
        ...said,
        holds: ["health"],
        special: { condition: "health-or-social-care" },
        erasureExemption: "public-health",
      },
      study: {
        basis: "vital-interests",
        ...said,
        holds: ["genetic"],
        special: { condition: "archiving-research-or-statistics" },
        processedFor: ["scientific-or-historical-research"],
        erasureExemption: "archiving-research-or-statistics",
      },
      dispute: {
        basis: "contract",
        ...said,
        holds: ["health"],
        special: { condition: "legal-claims" },
      },
      promoted: {
        basis: "consent",
        ...said,
        holds: ["health"],
        special: { condition: "public-health" },
        processedFor: ["direct-marketing"],
      },
    } satisfies PersonalDataCategories;
    type Declared = Expect<
      DeclaresPersonalData<{
        readonly laws: readonly ["gdpr"];
        readonly categories: typeof categories;
        readonly automatedDecisions: Readonly<Record<string, never>>;
      }>
    >;
    type With<Category> = {
      readonly laws: readonly ["gdpr"];
      readonly categories: { readonly refused: Category };
      readonly automatedDecisions: Readonly<Record<string, never>>;
    };
    interface Said {
      readonly retention: "1y";
      readonly purposes: readonly ["Write to them"];
      readonly sources: readonly ["data-subject"];
    }
    interface Base extends Said {
      readonly holds: readonly ["identifiers"];
    }
    interface Special<Condition> extends Said {
      readonly holds: readonly ["health"];
      readonly special: { readonly condition: Condition };
    }
    type Unserved = With<
      { readonly basis: "contract" } & Special<"archiving-research-or-statistics">
    >;
    type Marketed = With<
      {
        readonly basis: "contract";
        readonly processedFor: readonly ["direct-marketing"];
      } & Special<"archiving-research-or-statistics">
    >;
    type OnConsent = With<
      Base & {
        readonly basis: "consent";
        readonly processedFor: readonly ["statistics"];
        readonly erasureExemption: "archiving-research-or-statistics";
      }
    >;
    type Unhealthy = With<
      {
        readonly basis: "contract";
        readonly erasureExemption: "public-health";
      } & Special<"vital-interests">
    >;
    type Unresearched = With<
      Base & {
        readonly basis: "contract";
        readonly processedFor: readonly ["direct-marketing"];
        readonly erasureExemption: "archiving-research-or-statistics";
      }
    >;
    type PublicConsent = With<{ readonly basis: "public-task" } & Special<"explicit-consent">>;
    type ClaimedConsent = With<
      {
        readonly basis: "contract";
        readonly processedFor: readonly ["statistics"];
        readonly erasureExemption: "archiving-research-or-statistics";
      } & Special<"explicit-consent">
    >;
    type KeptMarketing = With<
      Base & {
        readonly basis: "legal-obligation";
        readonly processedFor: readonly ["direct-marketing"];
      }
    >;
    type ClaimedMarketing = With<
      Base & {
        readonly basis: "contract";
        readonly processedFor: readonly ["statistics", "direct-marketing"];
        readonly erasureExemption: "archiving-research-or-statistics";
      }
    >;
    type DisputedMarketing = With<
      {
        readonly basis: "contract";
        readonly processedFor: readonly ["direct-marketing"];
      } & Special<"legal-claims">
    >;
    type UnknownPurpose = With<
      Base & { readonly basis: "contract"; readonly processedFor: readonly ["gossip"] }
    >;
    // @ts-expect-error special data on archiving-research-or-statistics without its purpose
    type Unserved1 = Expect<DeclaresPersonalData<Unserved>>;
    // @ts-expect-error nor with direct-marketing alone
    type Unserved2 = Expect<DeclaresPersonalData<Marketed>>;
    // @ts-expect-error an erasure exemption claimed on consent
    type Unfounded1 = Expect<DeclaresPersonalData<OnConsent>>;
    // @ts-expect-error public-health without special data on health-or-social-care or public-health
    type Unfounded2 = Expect<DeclaresPersonalData<Unhealthy>>;
    // @ts-expect-error archiving-research-or-statistics without a purpose of article 89(1)
    type Unfounded3 = Expect<DeclaresPersonalData<Unresearched>>;
    // @ts-expect-error kept on public-task, on explicit consent a withdrawal ends
    type KeptConsent1 = Expect<DeclaresPersonalData<PublicConsent>>;
    // @ts-expect-error kept on a claimed exemption, on explicit consent
    type KeptConsent2 = Expect<DeclaresPersonalData<ClaimedConsent>>;
    // @ts-expect-error direct marketing kept on a legal obligation
    type Kept1 = Expect<DeclaresPersonalData<KeptMarketing>>;
    // @ts-expect-error direct marketing kept on a claimed exemption
    type Kept2 = Expect<DeclaresPersonalData<ClaimedMarketing>>;
    // @ts-expect-error direct marketing kept for legal claims
    type Kept3 = Expect<DeclaresPersonalData<DisputedMarketing>>;
    // @ts-expect-error a purpose Bounda does not know
    type Unknown = Expect<DeclaresPersonalData<UnknownPurpose>>;
    type Weighing = {
      readonly categories: {
        readonly weighed: Base & { readonly basis: "legitimate-interests" };
        readonly census: Base & { readonly basis: "public-task" };
        readonly offers: Base & {
          readonly basis: "legitimate-interests";
          readonly processedFor: readonly ["direct-marketing"];
        };
        readonly served: Base & { readonly basis: "contract" };
        readonly counted: Base & {
          readonly basis: "contract";
          readonly processedFor: readonly ["statistics"];
        };
      };
    };
    expectTypeOf<ObjectionPendingCategoriesOf<Weighing>>().toEqualTypeOf<"weighed" | "census">();
    // From a declaration with `satisfies`, the literals the check reads stay.
    expectTypeOf<
      ObjectionPendingCategoriesOf<{ readonly categories: typeof categories }>
    >().toEqualTypeOf<"census">();
    const unserved =
      "bounda.personal-data.ts declares special data on archiving-research-or-statistics without naming in processedFor the purpose of article 89(1) it serves" as const;
    const unfounded =
      "bounda.personal-data.ts declares an erasureExemption that does not apply: never on consent, public-health only on special data on health-or-social-care or public-health, archiving-research-or-statistics only for a purpose of article 89(1)" as const;
    const keptConsent =
      "bounda.personal-data.ts declares a category that an exemption of article 17(3) keeps past a forgetting whose special data rests on explicit-consent, which a withdrawal ends" as const;
    const keptMarketing =
      "bounda.personal-data.ts declares a category for direct-marketing that an exemption of article 17(3) keeps past a forgetting, while an objection must stop it (article 21(3))" as const;
    expectTypeOf<DeclaresPersonalData<Unserved>>().toEqualTypeOf<typeof unserved>();
    expectTypeOf<DeclaresPersonalData<Marketed>>().toEqualTypeOf<typeof unserved>();
    expectTypeOf<DeclaresPersonalData<OnConsent>>().toEqualTypeOf<typeof unfounded>();
    expectTypeOf<DeclaresPersonalData<Unhealthy>>().toEqualTypeOf<typeof unfounded>();
    expectTypeOf<DeclaresPersonalData<Unresearched>>().toEqualTypeOf<typeof unfounded>();
    expectTypeOf<DeclaresPersonalData<PublicConsent>>().toEqualTypeOf<typeof keptConsent>();
    expectTypeOf<DeclaresPersonalData<ClaimedConsent>>().toEqualTypeOf<typeof keptConsent>();
    expectTypeOf<DeclaresPersonalData<KeptMarketing>>().toEqualTypeOf<typeof keptMarketing>();
    expectTypeOf<DeclaresPersonalData<ClaimedMarketing>>().toEqualTypeOf<typeof keptMarketing>();
    expectTypeOf<DeclaresPersonalData<DisputedMarketing>>().toEqualTypeOf<typeof keptMarketing>();
    const checks: [
      Declared?,
      Unserved1?,
      Unserved2?,
      Unfounded1?,
      Unfounded2?,
      Unfounded3?,
      KeptConsent1?,
      KeptConsent2?,
      Kept1?,
      Kept2?,
      Kept3?,
      Unknown?,
    ] = [];
    void checks;
  });

  it("a read model that projects personal fields without handling forgetting", () => {
    type Expect<Check extends true> = Check;
    type Unhandled = ForgetsPersonalData<
      "customerDirectory",
      typeof import("./fixtures/order-app/app/domain/customer/customer-registered.ts"),
      false
    >;
    // @ts-expect-error the read model needs projections/bounda/personal-data-forgotten.ts
    type Refused = Expect<Unhandled>;
    type Handled = Expect<
      ForgetsPersonalData<
        "customerDirectory",
        typeof import("./fixtures/order-app/app/domain/customer/customer-registered.ts"),
        true
      >
    >;
    const checks: [Refused?, Handled?] = [];
    void checks;
  });

  it("marks on read-model fields that the generator's check refuses", () => {
    type Expect<Check extends true> = Check;
    const personalWithoutPerson = {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey(),
        email: f.string().personal(),
      }),
    };
    const twoPersons = {
      fields: ({ f }: FieldsArgs) => ({
        orderId: f.string().primaryKey().person(),
        customerId: f.string().person(),
      }),
    };
    const marked = {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey().person(),
        email: f.string().personal({ clear: true }),
      }),
    };
    type NoPerson = Expect<
      // @ts-expect-error a read model with personal fields needs a person field
      ForgetsPersonalData<"customers", never, true, typeof personalWithoutPerson>
    >;
    // @ts-expect-error a read model has at most one person field
    type TwoPersons = Expect<ForgetsPersonalData<"customers", never, true, typeof twoPersons>>;
    // @ts-expect-error a read model with fields in the clear needs projections/bounda/personal-data-forgotten.ts
    type Unforgotten = Expect<ForgetsPersonalData<"customers", never, false, typeof marked>>;
    type Forgotten = Expect<ForgetsPersonalData<"customers", never, true, typeof marked>>;
    type Unmarked = Expect<
      ForgetsPersonalData<"customers", never, false, { fields: () => { id: { mark: null } } }>
    >;
    const checks: [NoPerson?, TwoPersons?, Unforgotten?, Forgotten?, Unmarked?] = [];
    void checks;
  });

  it("a read model that projects personal data and says neither whose its rows are nor that it holds none", () => {
    type Expect<Check extends true> = Check;
    type Registered =
      typeof import("./fixtures/order-app/app/domain/customer/customer-registered.ts");
    const unmapped = {
      fields: ({ f }: FieldsArgs) => ({ plan: f.string().primaryKey(), customers: f.number() }),
    };
    const stated = { ...unmapped, holdsPersonalData: false as const };
    const statedButMarked = {
      fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().person() }),
      holdsPersonalData: false as const,
    };
    const mapped = {
      fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().person() }),
    };
    type Unmapped = Expect<
      // @ts-expect-error it needs a .person() field or holdsPersonalData = false
      ForgetsPersonalData<"plans", Registered, true, typeof unmapped>
    >;
    type Stated = Expect<ForgetsPersonalData<"plans", Registered, false, typeof stated>>;
    type StatedButMarked = Expect<
      // @ts-expect-error a read model that holds no personal data marks no field
      ForgetsPersonalData<"plans", Registered, true, typeof statedButMarked>
    >;
    type Mapped = Expect<ForgetsPersonalData<"plans", Registered, true, typeof mapped>>;
    type MappedUnforgotten = Expect<
      // @ts-expect-error the read model needs projections/bounda/personal-data-forgotten.ts
      ForgetsPersonalData<"plans", Registered, false, typeof mapped>
    >;
    // The message a read model without a view gets.
    expectTypeOf<ForgetsPersonalData<"plans", Registered, false, typeof mapped>>().toEqualTypeOf<
      ForgetsPersonalData<"plans", Registered, false>
    >();
    type Unprojected = Expect<ForgetsPersonalData<"plans", never, false, typeof unmapped>>;
    const checks: [
      Unmapped?,
      Stated?,
      StatedButMarked?,
      Mapped?,
      MappedUnforgotten?,
      Unprojected?,
    ] = [];
    void checks;
  });

  it("marking a field that is not a string as the person, or a field twice", () => {
    const fields = ({ f }: FieldsArgs) => ({
      // @ts-expect-error the person field holds the person's id, a string
      count: f.number().person(),
      // @ts-expect-error a field is personal data or the person's id, not both
      both: f.string().person().personal(),
      // @ts-expect-error marked once
      twice: f.string().personal().personal(),
    });
    void fields;
  });

  it("emitting an event of another aggregate", () => {
    const handler = ({ events }: PlaceOrder.HandlerArgs) => [
      // @ts-expect-error customerRegistered belongs to the customer aggregate
      events.customerRegistered({ email: "a@b.c" }),
    ];
    void handler;
  });

  it("building an event with the wrong payload", () => {
    const handler = ({ events }: PayOrder.HandlerArgs) => [
      // @ts-expect-error method must be "card" | "transfer"
      events.orderPaid({ method: "cash", reference: "x" }),
    ];
    void handler;
  });

  it("using a port of another aggregate", () => {
    // @ts-expect-error inventory belongs to order, not to customer
    const handler = ({ inventory }: RegisterCustomer.HandlerArgs) => inventory;
    void handler;
  });

  it("an implementation that does not fulfil its port's contract", () => {
    // @ts-expect-error reserve is missing
    const wrongShape = { default: {} } satisfies ImplementationModule<Inventory>;
    const wrongSignature = {
      // @ts-expect-error reserve takes the skus, not a number
      default: { reserve: async (count: number) => count },
    } satisfies ImplementationModule<Inventory>;
    const namedExport = {
      // @ts-expect-error an implementation module exports the port as default
      reserve: async () => {},
    } satisfies ImplementationModule<Inventory>;
    void [wrongShape, wrongSignature, namedExport];
  });

  it("an implementation module with both a default export and a create, or a create that builds the wrong port", () => {
    const both = {
      default: { reserve: async () => {} },
      create: () => ({ reserve: async () => {} }),
      // @ts-expect-error an implementation exports default or create, never both
    } satisfies ImplementationModule<Inventory>;
    const wrongPort = {
      // @ts-expect-error create must build an Inventory
      create: () => ({ reserve: async (count: number) => count }),
    } satisfies ImplementationModule<Inventory>;
    void [both, wrongPort];
  });

  it("a ports configuration that leaves a choice open or names what does not exist", () => {
    // @ts-expect-error inventory has two implementations, so the config must choose one
    defineConfig({ runtime: { personalData: { forgetLedger: ledger } }, storage: sqlite });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error inventory has three implementations, so the config must choose one
      ports: { order: { mailer: "memory" } },
    });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error "fak" is not an implementation of inventory
      ports: { order: { inventory: "fak", mailer: "memory" } },
    });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error notifier is not a port of order
      ports: { order: { inventory: "fake", mailer: "memory", notifier: "x" } },
    });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error customer has no ports
      ports: { order: { inventory: "fake", mailer: "memory" }, customer: {} },
    });
    const fromEnvironment: string = "fake";
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error a plain string is not one of the implementation names
      ports: { order: { inventory: fromEnvironment, mailer: "memory" } },
    });
  });

  it("an unqualified event name in a process config", () => {
    const config = ({ events }: OrderPayment.ConfigArgs) => ({
      // @ts-expect-error events are grouped by aggregate: events.order.OrderPlaced
      startedBy: [events.OrderPlaced],
    });
    void config;
  });

  it("correlating an event the aggregate does not have", () => {
    const correlate = ({ from }: OrderPayment.CorrelateArgs) => [
      // @ts-expect-error CustomerDeleted is not an event of customer
      from.customer.CustomerDeleted(() => null),
    ];
    void correlate;
  });

  it("a correlate that returns no instance id", () => {
    const correlate = ({ from }: OrderPayment.CorrelateArgs) => [
      // @ts-expect-error an instance id is a string, or null for none
      from.customer.CustomerRegistered(() => 42),
    ];
    void correlate;
  });

  it("a delay that is not a duration", () => {
    const policy: PolicyModule = {
      handler: () => undefined,
      // @ts-expect-error "10 minutes" is not a duration string
      delay: "10 minutes",
    };
    void policy;
  });

  it("a typo in a process event name", () => {
    const config = ({ events }: OrderPayment.ConfigArgs) => ({
      // @ts-expect-error OrderPlacd is not an event of the aggregate
      startedBy: [events.order.OrderPlacd],
    });
    void config;
  });

  it("writing a column the read model does not have", () => {
    const project = async ({ table }: ProjectOrderPlaced.Args) => {
      await table.upsert({
        orderId: "1",
        customerId: "c",
        status: "placed",
        total: 1,
        // @ts-expect-error discount is not a column of order-summary
        discount: 2,
      });
    };
    void project;
  });

  it("omitting a required column", () => {
    const project = async ({ table }: ProjectOrderPlaced.Args) => {
      // @ts-expect-error total is required
      await table.upsert({ orderId: "1", customerId: "c", status: "placed" });
    };
    void project;
  });

  it("a column marked both personal and not", () => {
    ({ f }: FieldsArgs) => ({
      // @ts-expect-error: .notPersonal() comes only on a column no other mark took
      email: f.string().personal().notPersonal(),
      // @ts-expect-error: .personal() comes only on a column no other mark took
      sku: f.string().notPersonal().personal(),
      // @ts-expect-error: .person() comes only on a column no other mark took
      customerId: f.string().notPersonal().person(),
    });
  });
});

describe("a projection that exports on", () => {
  it("is handed none of the events its on leaves out", () => {
    expectTypeOf<"OrderPlaced">().not.toExtend<ProjectOrderClosed.Args["event"]["type"]>();
    const project = ({ event }: ProjectOrderClosed.Args) =>
      // @ts-expect-error OrderPlaced is not in on, so no event it is handed has a customerId.
      event.payload.customerId;
    expectTypeOf(project).toBeFunction();
  });
});

describe("a registry entry without the generator's literals", () => {
  const aggregate = { events: {}, commands: {}, policies: {}, processes: {} };
  const readModel = { view: { fields: () => ({}) }, projections: {}, queries: {} };

  it("is no registry entry, so an unstamped registry fails to compile", () => {
    // @ts-expect-error an aggregate needs the literals bounda generate stamps
    const unstampedAggregate: Registry = { aggregates: { order: aggregate }, readModels: {} };
    // @ts-expect-error a read model needs the literals bounda generate stamps
    const unstampedReadModel: Registry = { aggregates: {}, readModels: { orders: readModel } };
    void [unstampedAggregate, unstampedReadModel];
  });

  it("is a registry once it carries literals, however empty", () => {
    const stamped = {
      aggregates: { order: { ...aggregate, literals: {} } },
      readModels: { orders: { ...readModel, literals: {} } },
    };
    expectTypeOf(stamped).toExtend<Registry>();
  });
});
