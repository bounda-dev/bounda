import type {
  NamesRecipient,
  NotifiesRecipient,
  PersonalCategoryName,
  PersonalDataForgottenEvent,
  PersonalDataRedactedEvent,
  ProcessingRestrictedEvent,
  ProcessingRestrictionLiftAnnouncedEvent,
  ProcessingRestrictionLiftedEvent,
  RecipientDeclaration,
  RecipientModule,
  Registry,
  RetiredPersonalCategoryName,
  SendsPersonalData,
} from "@bounda-dev/core";
import { standInFor } from "@bounda-dev/core/testing";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { OrderRecipients, TestPorts } from "./fixtures/order-app/.bounda/types.ts";
import type { Port } from "./fixtures/order-app/app/domain/order/+types/mailer.ts";
import type * as postmark from "./fixtures/order-app/app/domain/order/infrastructure/mailer/postmark.ts";
import type * as mailer from "./fixtures/order-app/app/domain/order/mailer.ts";

describe("recipients", () => {
  it("types what a port sends with the app's categories", () => {
    expectTypeOf<Port.SendsPersonalData>().toEqualTypeOf<SendsPersonalData>();
    expectTypeOf<
      Port.SendsPersonalData["categories"][number]
    >().toEqualTypeOf<PersonalCategoryName>();
    expectTypeOf<typeof mailer.sendsPersonalData>().toExtend<Port.SendsPersonalData>();
    void ({
      categories: ["delivery"],
      formerly: ["customer.mailer"],
    } as const satisfies Port.SendsPersonalData);
    // @ts-expect-error a category the app does not declare
    void ({ categories: ["marketing"] } as const satisfies Port.SendsPersonalData);
    // @ts-expect-error a port that sends personal data sends some category
    void ({ categories: [] } as const satisfies Port.SendsPersonalData);
    // @ts-expect-error each implementation says who receives it
    void ({ categories: ["delivery"], name: "Brevo" } as const satisfies Port.SendsPersonalData);
  });

  it("types who receives it through an implementation, and its transfer by its country", () => {
    expectTypeOf<Port.Recipient>().toEqualTypeOf<RecipientDeclaration>();
    expectTypeOf<typeof postmark.recipient>().toExtend<Port.Recipient>();
    const inside = { name: "Brevo", kind: "processor", country: "FR" } as const;
    expectTypeOf(inside).toExtend<Port.Recipient>();
    const outside = { ...inside, country: "US" } as const;
    // @ts-expect-error a transfer out of the EEA names its safeguard
    void (outside satisfies Port.Recipient);
    // @ts-expect-error one within it takes none
    void ({ ...inside, safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error an outermost region of the EU is within it too
    void ({ ...inside, country: "RE", safeguard: "adequacy" } as const satisfies Port.Recipient);
    const dpf = {
      ...outside,
      safeguard: "adequacy",
      adequacyScope: "data-privacy-framework",
    } as const;
    void (dpf satisfies Port.Recipient);
    void ({ ...dpf, country: "CA", adequacyScope: "pipeda" } as const satisfies Port.Recipient);
    void ({ ...inside, country: "CH", safeguard: "adequacy" } as const satisfies Port.Recipient);
    void ({
      ...outside,
      safeguard: "standard-contractual-clauses",
    } as const satisfies Port.Recipient);
    // @ts-expect-error the decision for the United States covers organisations on the Data Privacy Framework List alone
    void ({ ...outside, safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error the decision for Canada covers recipients subject to PIPEDA alone
    void ({ ...inside, country: "CA", safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error each country's decision has its own scope
    void ({ ...dpf, adequacyScope: "pipeda" } as const satisfies Port.Recipient);
    // @ts-expect-error a decision for the whole country takes none
    void ({ ...dpf, country: "CH" } as const satisfies Port.Recipient);
    // @ts-expect-error an adequacyScope goes beside adequacy alone
    void ({ ...dpf, safeguard: "certification" } as const satisfies Port.Recipient);
    // @ts-expect-error and never inside the EEA
    void ({ ...inside, adequacyScope: "pipeda" } as const satisfies Port.Recipient);
    void ({ ...inside, country: "IN", safeguard: "derogation" } as const satisfies Port.Recipient);
    // @ts-expect-error no adequacy decision covers India
    void ({ ...inside, country: "IN", safeguard: "adequacy" } as const satisfies Port.Recipient);
    void ({ ...inside, formerly: ["sendinblue"] } as const satisfies Port.Recipient);
    void ({ ...dpf, formerly: ["mailchimp"] } as const satisfies Port.Recipient);
    // @ts-expect-error a list of the file names it had
    void ({ ...inside, formerly: "sendinblue" } as const satisfies Port.Recipient);
    // @ts-expect-error the port says which categories it sends
    void ({ ...inside, categories: ["delivery"] } as const satisfies Port.Recipient);
    // @ts-expect-error a kind the GDPR does not name
    void ({ ...inside, kind: "partner" } as const satisfies Port.Recipient);
    // @ts-expect-error a country that is no ISO 3166-1 code
    void ({ ...inside, country: "XX" } as const satisfies Port.Recipient);
    // @ts-expect-error it names who receives the data
    void ({ kind: "processor", country: "FR" } as const satisfies Port.Recipient);
    // @ts-expect-error an implementation nothing leaves the app through exports null itself
    void (null satisfies Port.Recipient);
  });

  it("types each handler with its event, what concerns the recipient and the port", () => {
    expectTypeOf<
      Port.OnPersonalDataForgottenArgs["event"]
    >().toEqualTypeOf<PersonalDataForgottenEvent>();
    expectTypeOf<Port.OnPersonalDataForgottenArgs["retained"]>().toEqualTypeOf<
      readonly (PersonalCategoryName | RetiredPersonalCategoryName)[]
    >();
    expectTypeOf<
      Port.OnProcessingRestrictedArgs["event"]
    >().toEqualTypeOf<ProcessingRestrictedEvent>();
    expectTypeOf<
      Port.OnProcessingRestrictionLiftAnnouncedArgs["event"]
    >().toEqualTypeOf<ProcessingRestrictionLiftAnnouncedEvent>();
    expectTypeOf<
      Port.OnProcessingRestrictionLiftedArgs["event"]
    >().toEqualTypeOf<ProcessingRestrictionLiftedEvent>();
    expectTypeOf<
      Port.OnPersonalDataRedactedArgs["event"]
    >().toEqualTypeOf<PersonalDataRedactedEvent>();
    expectTypeOf<Port.OnPersonalDataRedactedArgs["categories"]>().toEqualTypeOf<
      readonly (PersonalCategoryName | RetiredPersonalCategoryName)[]
    >();
    expectTypeOf<Port.OnPersonalDataRedactedArgs["presumed"]>().toEqualTypeOf<boolean>();
    expectTypeOf<Port.OnPersonalDataRedactedArgs["idempotencyKey"]>().toEqualTypeOf<string>();
    expectTypeOf<Port.OnPersonalDataRedactedArgs["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<Port.OnPersonalDataRedactedArgs["mailer"]>().toEqualTypeOf<mailer.Mailer>();
    expectTypeOf<Port.OnPersonalDataRedactedArgs>().not.toHaveProperty("retained");
    expectTypeOf<Port.OnPersonalDataRedactedArgs>().not.toHaveProperty("commands");
  });

  it("checks in the registry and in .bounda/types.ts that a recipient's port module is whole", () => {
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["recipients"]["mailer"]
    >().toExtend<RecipientModule>();
    expectTypeOf<Registry["aggregates"][string]["recipients"]>().toEqualTypeOf<
      Readonly<Record<string, RecipientModule>> | undefined
    >();
    expectTypeOf<OrderRecipients>().toEqualTypeOf<[true, true, true]>();
    const handlers = {
      onPersonalDataForgotten: () => {},
      onProcessingRestricted: () => {},
      onProcessingRestrictionLiftAnnounced: () => {},
      onProcessingRestrictionLifted: () => {},
      onPersonalDataRedacted: () => {},
      onTenantForgotten: () => {},
    };
    interface Async {
      send(): Promise<void>;
    }
    interface Sync {
      send(): Promise<void>;
      format(): string;
    }
    const { onPersonalDataRedacted: _, ...withoutRedacted } = handlers;
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { sendsPersonalData: unknown } & typeof handlers, Async>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      NotifiesRecipient<
        "order.mailer",
        { sendsPersonalData: unknown } & typeof withoutRedacted,
        Async
      >
    >().toEqualTypeOf<"Port order.mailer sends personal data, so it exports onPersonalDataRedacted, which tells its recipient of PersonalDataRedacted">();
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { sendsPersonalData: unknown } & typeof handlers, Sync>
    >().toEqualTypeOf<"Port order.mailer sends personal data, so its method format must return a promise">();
    expectTypeOf<NotifiesRecipient<"order.mailer", object, Sync>>().toEqualTypeOf<true>();
    type Callable = (to: string) => Promise<void>;
    type SyncCallable = (to: string) => void;
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { sendsPersonalData: unknown } & typeof handlers, Callable>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      NotifiesRecipient<
        "order.mailer",
        { sendsPersonalData: unknown } & typeof handlers,
        SyncCallable
      >
    >().toEqualTypeOf<"Port order.mailer sends personal data, so it must return a promise">();
  });

  it("checks in .bounda/types.ts that each implementation says who receives what the port sends", () => {
    type Implementation = { default: { send(): Promise<void> } };
    expectTypeOf<
      NamesRecipient<"order.mailer.memory", Implementation & { recipient: null }>
    >().toEqualTypeOf<true>();
    expectTypeOf<NamesRecipient<"order.mailer.postmark", typeof postmark>>().toEqualTypeOf<true>();
    expectTypeOf<
      NamesRecipient<"order.mailer.http", Implementation>
    >().toEqualTypeOf<"Implementation order.mailer.http is of a port that sends personal data, so it exports recipient: who receives it, or null when nothing leaves the app through it">();
    expectTypeOf<
      NamesRecipient<
        "order.mailer.http",
        Implementation & { recipient: { name: string; kind: "processor"; country: "US" } }
      >
    >().toEqualTypeOf<"Implementation order.mailer.http: recipient does not say who receives the data; type it with satisfies Port.Recipient">();
    const moved = {
      name: "Brevo",
      kind: "processor",
      country: "FR",
      categories: ["contact"],
    } as const;
    expectTypeOf<
      NamesRecipient<"order.mailer.brevo", Implementation & { recipient: typeof moved }>
    >().toEqualTypeOf<"Implementation order.mailer.brevo: recipient has no field categories; type it with satisfies Port.Recipient">();
    expectTypeOf<
      NamesRecipient<"order.mailer.brevo", Implementation & { recipient: typeof moved | null }>
    >().toEqualTypeOf<"Implementation order.mailer.brevo: recipient has no field categories; type it with satisfies Port.Recipient">();
    expectTypeOf<
      NamesRecipient<"order.mailer.brevo", { recipient: RecipientDeclaration | null }>
    >().toEqualTypeOf<true>();
  });

  it("takes in a test a double standing in for an implementation of the port, and no other", () => {
    type Mailers = NonNullable<NonNullable<TestPorts["order"]>["mailer"]>;
    const double = { send: async () => {} };
    expectTypeOf(double).toExtend<Mailers>();
    void ({
      order: { mailer: standInFor("postmark", { send: async () => {} }) },
    } satisfies TestPorts);
    void ({
      order: {
        mailer: standInFor("postmark", {
          send: async (to) => {
            expectTypeOf(to).toEqualTypeOf<string>();
          },
        }),
      },
    } satisfies TestPorts);
    void ({
      order: {
        mailer: [
          standInFor("postmark", double),
          standInFor("memory", {
            send: async (to) => {
              expectTypeOf(to).toEqualTypeOf<string>();
            },
          }),
        ],
      },
    } satisfies TestPorts);
    // @ts-expect-error the port has no such implementation
    void ({ order: { mailer: standInFor("brevo", double) } } satisfies TestPorts);
    const unknown = [standInFor("postmark", double), standInFor("brevo", double)] as const;
    // @ts-expect-error nor one among several
    void ({ order: { mailer: unknown } } satisfies TestPorts);
    const lacking = [standInFor("postmark", double), standInFor("memory", {})] as const;
    // @ts-expect-error each double of several has the port's method
    void ({ order: { mailer: lacking } } satisfies TestPorts);
    // @ts-expect-error a list names the implementation the app sends through
    void ({ order: { mailer: [] } } satisfies TestPorts);
    // @ts-expect-error the double lacks the port's method
    void ({ order: { mailer: standInFor("postmark", {}) } } satisfies TestPorts);
    // @ts-expect-error a port that sends no personal data has no recipient to stand in for
    void ({ order: { inventory: standInFor("memory", double) } } satisfies TestPorts);
  });
});
