import type {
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
} from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { OrderRecipients } from "./fixtures/order-app/.bounda/types.ts";
import type { Port } from "./fixtures/order-app/app/domain/order/+types/mailer.ts";
import type * as mailer from "./fixtures/order-app/app/domain/order/mailer.ts";

describe("recipients", () => {
  it("types a port's recipient with the app's categories, and its transfer by its country", () => {
    expectTypeOf<Port.Recipient>().toEqualTypeOf<RecipientDeclaration>();
    expectTypeOf<Port.Recipient["categories"][number]>().toEqualTypeOf<PersonalCategoryName>();
    expectTypeOf<typeof mailer.recipient>().toExtend<Port.Recipient>();
    const inside = {
      name: "Brevo",
      kind: "processor",
      country: "FR",
      categories: ["delivery"],
    } as const;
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
    // @ts-expect-error a category the app does not declare
    void ({ ...inside, categories: ["marketing"] } as const satisfies Port.Recipient);
    // @ts-expect-error a kind the GDPR does not name
    void ({ ...inside, kind: "partner" } as const satisfies Port.Recipient);
    // @ts-expect-error a country that is no ISO 3166-1 code
    void ({ ...inside, country: "XX" } as const satisfies Port.Recipient);
    // @ts-expect-error a recipient receives some category
    void ({ ...inside, categories: [] } as const satisfies Port.Recipient);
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
    expectTypeOf<OrderRecipients>().toEqualTypeOf<[true]>();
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
      NotifiesRecipient<"order.mailer", { recipient: unknown } & typeof handlers, Async>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { recipient: unknown } & typeof withoutRedacted, Async>
    >().toEqualTypeOf<"Port order.mailer declares a recipient, so it exports onPersonalDataRedacted, which tells it of PersonalDataRedacted">();
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { recipient: unknown } & typeof handlers, Sync>
    >().toEqualTypeOf<"Port order.mailer declares a recipient, so its method format must return a promise">();
    expectTypeOf<NotifiesRecipient<"order.mailer", object, Sync>>().toEqualTypeOf<true>();
    type Callable = (to: string) => Promise<void>;
    type SyncCallable = (to: string) => void;
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { recipient: unknown } & typeof handlers, Callable>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      NotifiesRecipient<"order.mailer", { recipient: unknown } & typeof handlers, SyncCallable>
    >().toEqualTypeOf<"Port order.mailer declares a recipient, so it must return a promise">();
  });
});
