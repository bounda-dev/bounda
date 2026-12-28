import type {
  AppRecipientDeclaration,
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
import type { AppLaws } from "@bounda-dev/core/register";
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
    // Under the GDPR alone, the laws the fixture registers, it is the declaration as before laws.
    expectTypeOf<AppLaws>().toEqualTypeOf<["gdpr"]>();
    expectTypeOf<Port.Recipient>().toEqualTypeOf<AppRecipientDeclaration>();
    expectTypeOf<Port.Recipient>().toEqualTypeOf<RecipientDeclaration>();
    expectTypeOf<typeof postmark.recipient>().toExtend<Port.Recipient>();
    const inside = { name: "Brevo", kind: "processor", country: "FR" } as const;
    expectTypeOf(inside).toExtend<Port.Recipient>();
    // @ts-expect-error in the European Economic Area, it takes no safeguard
    void ({ ...inside, safeguard: "certification" } as const satisfies Port.Recipient);
    // @ts-expect-error nor in an outermost region of the EU, within it too
    void ({ ...inside, country: "RE", safeguard: "derogation" } as const satisfies Port.Recipient);
    void ({ ...inside, formerly: ["sendinblue"] } as const satisfies Port.Recipient);
    void ({
      ...inside,
      country: "US",
      safeguard: "data-privacy-framework",
      formerly: ["mailchimp"],
    } as const satisfies Port.Recipient);
    // @ts-expect-error a list of the file names it had
    void ({ ...inside, formerly: "sendinblue" } as const satisfies Port.Recipient);
    // @ts-expect-error the port says which categories it sends
    void ({ ...inside, categories: ["delivery"] } as const satisfies Port.Recipient);
    // @ts-expect-error a kind the GDPR does not name
    void ({ ...inside, kind: "partner" } as const satisfies Port.Recipient);
    // @ts-expect-error nor one per law, under one law
    void ({ ...inside, kind: { gdpr: "processor" } } as const satisfies Port.Recipient);
    void ({
      ...inside,
      country: "IN",
      // @ts-expect-error nor a safeguard per law
      safeguard: { gdpr: "certification" },
    } as const satisfies Port.Recipient);
    // @ts-expect-error a country that is no ISO 3166-1 code
    void ({ ...inside, country: "XX" } as const satisfies Port.Recipient);
    // @ts-expect-error it names who receives the data
    void ({ kind: "processor", country: "FR" } as const satisfies Port.Recipient);
    // @ts-expect-error an implementation nothing leaves the app through exports null itself
    void (null satisfies Port.Recipient);
  });

  it("takes no safeguard in a country an adequacy decision covers whole", () => {
    const inside = { name: "Proton", kind: "processor", country: "CH" } as const;
    void (inside satisfies Port.Recipient);
    void ({ ...inside, country: "BR" } as const satisfies Port.Recipient);
    // @ts-expect-error the decision says it, so no one writes it
    void ({ ...inside, safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error nor another safeguard, which the transfer does not need
    void ({ ...inside, safeguard: "certification" } as const satisfies Port.Recipient);
    // @ts-expect-error nor the decision of another country
    void ({ ...inside, safeguard: "data-privacy-framework" } as const satisfies Port.Recipient);
  });

  it("takes the safeguard that names a country's partial decision there alone, or one of articles 46 to 49", () => {
    const at = { name: "Acme", kind: "processor" } as const;
    void ({
      ...at,
      country: "US",
      safeguard: "data-privacy-framework",
    } as const satisfies Port.Recipient);
    void ({ ...at, country: "CA", safeguard: "pipeda" } as const satisfies Port.Recipient);
    void ({ ...at, country: "JP", safeguard: "appi" } as const satisfies Port.Recipient);
    void ({ ...at, country: "KR", safeguard: "pipa" } as const satisfies Port.Recipient);
    void ({
      ...at,
      country: "US",
      safeguard: "standard-contractual-clauses",
    } as const satisfies Port.Recipient);
    void ({
      ...at,
      country: "CA",
      safeguard: "binding-corporate-rules",
    } as const satisfies Port.Recipient);
    void ({ ...at, country: "JP", safeguard: "certification" } as const satisfies Port.Recipient);
    void ({ ...at, country: "KR", safeguard: "derogation" } as const satisfies Port.Recipient);
    // @ts-expect-error each decision covers some recipients alone, so the transfer names what it rests on
    void ({ ...at, country: "US" } as const satisfies Port.Recipient);
    // @ts-expect-error so it does to Canada
    void ({ ...at, country: "CA" } as const satisfies Port.Recipient);
    // @ts-expect-error to Japan
    void ({ ...at, country: "JP" } as const satisfies Port.Recipient);
    // @ts-expect-error and to the Republic of Korea
    void ({ ...at, country: "KR" } as const satisfies Port.Recipient);
    // @ts-expect-error adequacy alone does not say the recipient is one the decision covers
    void ({ ...at, country: "US", safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error the decision for another country
    void ({ ...at, country: "US", safeguard: "pipeda" } as const satisfies Port.Recipient);
    // @ts-expect-error the decision for another country
    void ({ ...at, country: "JP", safeguard: "pipa" } as const satisfies Port.Recipient);
  });

  it("takes a safeguard of articles 46 to 49 where no adequacy decision covers the country", () => {
    const at = { name: "Acme", kind: "processor", country: "IN" } as const;
    void ({ ...at, safeguard: "code-of-conduct" } as const satisfies Port.Recipient);
    void ({ ...at, safeguard: "derogation" } as const satisfies Port.Recipient);
    // @ts-expect-error the transfer names what it rests on
    void (at satisfies Port.Recipient);
    // @ts-expect-error no adequacy decision covers India
    void ({ ...at, safeguard: "adequacy" } as const satisfies Port.Recipient);
    // @ts-expect-error nor does another country's
    void ({ ...at, safeguard: "data-privacy-framework" } as const satisfies Port.Recipient);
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

  it("asks a promise of every method of a port that sends personal data, however deep in it", () => {
    type Checked<Port> = NotifiesRecipient<
      "order.mailer",
      { sendsPersonalData: unknown } & Record<
        | "onPersonalDataForgotten"
        | "onProcessingRestricted"
        | "onProcessingRestrictionLiftAnnounced"
        | "onProcessingRestrictionLifted"
        | "onPersonalDataRedacted"
        | "onTenantForgotten",
        () => void
      >,
      Port
    >;
    type Refused<Method extends string> =
      `Port order.mailer sends personal data, so its method ${Method} must return a promise`;
    interface Grouped {
      readonly mail: { send(to: string): Promise<void>; readonly bulk: { send(): Promise<void> } };
      readonly channels: readonly { send(): Promise<void> }[];
      readonly from: { readonly address: string; readonly tags: readonly string[] };
      readonly sms?: { send(): Promise<void> };
      flush?(): Promise<void>;
    }
    expectTypeOf<Checked<Grouped>>().toEqualTypeOf<true>();
    expectTypeOf<Checked<{ mail: { format(): string } }>>().toEqualTypeOf<Refused<"mail.format">>();
    expectTypeOf<Checked<{ mail?: { format(): string } }>>().toEqualTypeOf<
      Refused<"mail.format">
    >();
    expectTypeOf<Checked<{ channels: { format(): string }[] }>>().toEqualTypeOf<
      Refused<"channels.format">
    >();
    expectTypeOf<
      Checked<{ send: ((to: string) => Promise<void>) & { render(): string } }>
    >().toEqualTypeOf<Refused<"send.render">>();
    expectTypeOf<Checked<{ [Symbol.dispose](): void }>>().toEqualTypeOf<Refused<"[symbol]">>();
    // An `any`, which may answer anything.
    expectTypeOf<Checked<{ mail: { send: ReturnType<typeof JSON.parse> } }>>().toEqualTypeOf<
      Refused<"mail.send">
    >();
    type Opaque<Property extends string> =
      `Port order.mailer sends personal data, so its ${Property} must be a method or plain data: no call to a promise, a class or a built-in object is recorded`;
    interface Client {
      send(): Promise<void>;
    }
    expectTypeOf<Checked<{ pair: readonly [Client, Client] }>>().toEqualTypeOf<true>();
    expectTypeOf<
      Checked<{ channels: readonly Client[] & { byName(name: string): Client } }>
    >().toEqualTypeOf<Refused<"channels.byName">>();
    expectTypeOf<Checked<{ client: Promise<Client> }>>().toEqualTypeOf<Opaque<"client">>();
    expectTypeOf<Checked<{ client: PromiseLike<Client> }>>().toEqualTypeOf<Opaque<"client">>();
    expectTypeOf<Checked<{ by: { country: ReadonlyMap<string, Client> } }>>().toEqualTypeOf<
      Opaque<"by.country">
    >();
    expectTypeOf<Checked<{ all: ReadonlySet<Client> }>>().toEqualTypeOf<Opaque<"all">>();
    expectTypeOf<Checked<{ Client: new () => Client }>>().toEqualTypeOf<Opaque<"Client">>();
    expectTypeOf<Checked<{ since: Date }>>().toEqualTypeOf<Opaque<"since">>();
    interface Itself {
      send(): Promise<void>;
      readonly self: Itself;
    }
    expectTypeOf<Checked<Itself>>().toEqualTypeOf<true>();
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
    >().toEqualTypeOf<'Implementation order.mailer.http: US takes safeguard "data-privacy-framework" when its adequacy decision covers the recipient, or "standard-contractual-clauses" or another of articles 46 to 49'>();
    expectTypeOf<
      NamesRecipient<
        "order.mailer.http",
        Implementation & { recipient: { name: string; kind: "partner"; country: "FR" } }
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
    // One per law, under one law, in the words of the start.
    expectTypeOf<
      NamesRecipient<
        "order.mailer.http",
        { recipient: { name: string; kind: { gdpr: "processor" }; country: "FR" } }
      >
    >().toEqualTypeOf<"Implementation order.mailer.http: recipient gives its kind per law, and the app is under one: give the value alone">();
    expectTypeOf<
      NamesRecipient<
        "order.mailer.http",
        {
          recipient: {
            name: string;
            kind: "processor";
            country: "IN";
            safeguard: { otherwise: "certification" };
          };
        }
      >
    >().toEqualTypeOf<"Implementation order.mailer.http: recipient gives its safeguard per law, and the app is under one: give the value alone">();
  });

  it("says what to write when the safeguard is not the one the recipient's country takes", () => {
    type Of<Country, Safeguard = undefined> = NamesRecipient<
      "order.mailer.http",
      {
        recipient: { name: string; kind: "processor"; country: Country } & (Safeguard extends string
          ? { safeguard: Safeguard }
          : unknown);
      }
    >;
    expectTypeOf<Of<"DE">>().toEqualTypeOf<true>();
    expectTypeOf<Of<"CH">>().toEqualTypeOf<true>();
    expectTypeOf<Of<"US", "data-privacy-framework">>().toEqualTypeOf<true>();
    expectTypeOf<Of<"JP", "standard-contractual-clauses">>().toEqualTypeOf<true>();
    expectTypeOf<Of<"IN", "derogation">>().toEqualTypeOf<true>();
    expectTypeOf<
      Of<"DE", "certification">
    >().toEqualTypeOf<"Implementation order.mailer.http: DE is in the European Economic Area, so recipient takes no safeguard: remove it">();
    expectTypeOf<
      Of<"CH", "adequacy">
    >().toEqualTypeOf<"Implementation order.mailer.http: an adequacy decision covers CH whole, so recipient takes no safeguard: remove it">();
    expectTypeOf<
      Of<"JP">
    >().toEqualTypeOf<'Implementation order.mailer.http: JP takes safeguard "appi" when its adequacy decision covers the recipient, or "standard-contractual-clauses" or another of articles 46 to 49'>();
    expectTypeOf<Of<"JP", "adequacy">>().toEqualTypeOf<Of<"JP">>();
    expectTypeOf<Of<"JP", "pipa">>().toEqualTypeOf<Of<"JP">>();
    expectTypeOf<
      Of<"IN">
    >().toEqualTypeOf<'Implementation order.mailer.http: no adequacy decision covers IN, so recipient takes a safeguard: "standard-contractual-clauses" or another of articles 46 to 49'>();
    expectTypeOf<Of<"IN", "adequacy">>().toEqualTypeOf<Of<"IN">>();
    expectTypeOf<Of<"IN", "appi">>().toEqualTypeOf<Of<"IN">>();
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
