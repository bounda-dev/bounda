import { beforeEach, describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { Disclosure } from "../../adapter/storage/recipient-store.ts";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import type {
  PersonalDataForgottenPayload,
  PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import type { PersonalCategoryName } from "../../modules/personal-data.ts";
import { addressed, presumedOf, presumedOfMany } from "./addressing.ts";
import type { CurrentAddressFunction } from "./build.ts";

const AT = "2026-03-01T00:00:00.000Z";

// Nothing renamed.
const same: CurrentAddressFunction = (address) => address;

// `customer.old` renamed to `customer.mailer`.
const renamed: CurrentAddressFunction = (address) =>
  address.port === "customer.old" ? { ...address, port: "customer.mailer" } : address;

const disclosure = (port: string, category: string, person = "c-1"): Disclosure => ({
  person,
  port,
  implementation: "mailchimp",
  recipient: "Mailchimp",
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
  category,
});

const forgotten = (
  overrides: Partial<PersonalDataForgottenPayload> = {},
): PersonalDataForgottenPayload => ({
  personId: "c-1",
  reason: "requested",
  whole: true,
  categories: ["contact", "profile"] as PersonalCategoryName[],
  retained: [],
  expired: [],
  cancelledCommands: [],
  removedDeadLetters: [],
  ...overrides,
});

const redacted = (categories: readonly string[]): PersonalDataRedactedPayload => ({
  personId: "c-1",
  events: [],
  categories: categories as PersonalCategoryName[],
  cancelledCommands: [],
  removedDeadLetters: [],
});

let storage: Storage;

// One event of the person on their own stream or the customer's, at the next position.
const append = async (
  aggregateType: string,
  type: string,
  payload: unknown = {},
  person = "c-1",
): Promise<number> =>
  storage.transact(async (transaction) => {
    const { version } = await transaction.eventStore.load({ aggregateType, aggregateId: person });
    const { events } = await transaction.eventStore.append({
      aggregateType,
      aggregateId: person,
      expectedVersion: version,
      events: [
        {
          id: `${type}-${person}-${version + 1}-${aggregateType}`,
          aggregateType,
          aggregateId: person,
          version: version + 1,
          type,
          payload,
          timestamp: AT,
          metadata: testMetadata,
          person,
        },
      ],
    });
    return events[0]?.position ?? 0;
  });

beforeEach(async () => {
  storage = await memory().createStorage();
});

describe("addressed, the order of the ports told", () => {
  it("is that of their addresses, whether recorded or presumed", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [{ port: "customer.ads", implementation: "mailchimp", categories: ["contact"] }],
      1,
      AT,
    );
    await storage.recipients.disclose([disclosure("customer.mailer", "contact")], AT);
    const payload = await storage.transact((transaction) =>
      addressed(
        transaction,
        { type: "PersonalDataRedacted", payload: redacted(["contact"]) },
        same,
      ),
    );
    expect(payload.recipients?.map(({ port }) => port)).toEqual([
      "customer.ads",
      "customer.mailer",
    ]);
  });
});

describe("addressed", () => {
  it("leaves the payload as it is when no one is to be told", async () => {
    const payload = redacted(["contact"]);
    expect(
      await storage.transact((transaction) =>
        addressed(transaction, { type: "PersonalDataRedacted", payload }, same),
      ),
    ).toBe(payload);
  });

  it("tells each port of what it received that the event touches, sorted, and none of the rest", async () => {
    await storage.recipients.disclose(
      [
        disclosure("customer.mailer", "profile"),
        disclosure("customer.mailer", "contact"),
        disclosure("customer.crm", "invoices"),
        disclosure("customer.ads", "contact", "c-2"),
      ],
      AT,
    );
    const payload = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "PersonalDataRedacted",
          payload: redacted(["profile", "contact"]),
        },
        same,
      ),
    );
    expect(payload.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "profile"],
        retained: [],
        presumed: false,
      },
    ]);
    const restricted = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "ProcessingRestricted",
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: null,
            callsOff: [],
            restrictions: [],
          },
        },
        same,
      ),
    );
    expect((restricted as { recipients?: unknown }).recipients).toEqual([
      {
        port: "customer.crm",
        implementation: "mailchimp",
        categories: ["invoices"],
        retained: [],
        presumed: false,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "profile"],
        retained: [],
        presumed: false,
      },
    ]);
    const lifted = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "ProcessingRestrictionLifted",
          payload: {
            personId: "c-1",
            grounds: ["legal-claims"],
            categories: ["invoices"],
            lifts: [],
            restrictions: [],
          },
        },
        same,
      ),
    );
    expect((lifted as { recipients?: unknown }).recipients).toEqual([
      {
        port: "customer.crm",
        implementation: "mailchimp",
        categories: ["invoices"],
        retained: [],
        presumed: false,
      },
    ]);
  });

  it("tells of a forgetting what it forgot or expired and what it kept, and removes what it forgot", async () => {
    await storage.recipients.disclose(
      [
        disclosure("customer.crm", "invoices"),
        disclosure("customer.crm", "contact"),
        disclosure("customer.old", "marketing"),
        disclosure("customer.mailer", "profile"),
      ],
      AT,
    );
    const payload = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "PersonalDataForgotten",
          payload: forgotten({
            categories: ["contact"] as PersonalCategoryName[],
            retained: ["invoices"] as PersonalCategoryName[],
            expired: ["marketing"] as PersonalCategoryName[],
          }),
        },
        same,
      ),
    );
    expect(payload.recipients).toEqual([
      {
        port: "customer.crm",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: ["invoices"],
        presumed: false,
      },
      {
        port: "customer.old",
        implementation: "mailchimp",
        categories: ["marketing"],
        retained: [],
        presumed: false,
      },
    ]);
    expect(
      (await storage.recipients.disclosures("c-1")).map(({ port, category }) => [port, category]),
    ).toEqual([
      ["customer.crm", "invoices"],
      ["customer.mailer", "profile"],
    ]);
  });

  it("removes nothing for an event other than a forgetting", async () => {
    await storage.recipients.disclose([disclosure("customer.mailer", "contact")], AT);
    await storage.transact((transaction) =>
      addressed(
        transaction,
        { type: "PersonalDataRedacted", payload: redacted(["contact"]) },
        same,
      ),
    );
    expect(await storage.recipients.disclosures("c-1")).toHaveLength(1);
  });

  it("is presumed only for the categories it holds no record of", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
      ],
      1,
      AT,
    );
    await storage.recipients.disclose([disclosure("customer.mailer", "contact")], AT);
    const one = await storage.transact((transaction) =>
      addressed(
        transaction,
        { type: "PersonalDataRedacted", payload: redacted(["contact"]) },
        same,
      ),
    );
    expect(one.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
    const both = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "PersonalDataRedacted",
          payload: redacted(["contact", "profile"]),
        },
        same,
      ),
    );
    expect(both.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "profile"],
        retained: [],
        presumed: false,
      },
    ]);
    const other = await storage.transact((transaction) =>
      addressed(
        transaction,
        { type: "PersonalDataRedacted", payload: redacted(["profile"]) },
        same,
      ),
    );
    expect(other.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["profile"],
        retained: [],
        presumed: true,
      },
    ]);
  });
});

describe("addressed, presumed and recorded", () => {
  it("names the categories in order, those presumed and those recorded together", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      1,
      AT,
    );
    await storage.recipients.disclose([disclosure("customer.mailer", "profile")], AT);
    const payload = await storage.transact((transaction) =>
      addressed(
        transaction,
        {
          type: "PersonalDataRedacted",
          payload: redacted(["contact", "profile"]),
        },
        same,
      ),
    );
    expect(payload.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "profile"],
        retained: [],
        presumed: false,
      },
    ]);
  });
});

describe("presumedOf", () => {
  it("presumes a port declared after the person's first event, through its position, and none declared at 0", async () => {
    const first = await append("customer", "CustomerRegistered");
    await append("customer", "CustomerRegistered", {}, "c-2");
    await storage.recipients.declare(
      [{ port: "customer.zero", implementation: "mailchimp", categories: ["contact"] }],
      0,
      AT,
    );
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
      ],
      first,
      AT,
    );
    const presumed = await storage.transact((transaction) => presumedOf(transaction, "c-1", same));
    expect(presumed).toEqual(
      new Map([["customer.mailer.mailchimp", new Set(["contact", "profile"])]]),
    );
    expect(await storage.transact((transaction) => presumedOf(transaction, "c-2", same))).toEqual(
      new Map(),
    );
    expect(await storage.transact((transaction) => presumedOf(transaction, "c-9", same))).toEqual(
      new Map(),
    );
  });

  it("reads no event while no port is declared late, and loads no stream of a person none is presumed to hold", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [{ port: "customer.zero", implementation: "mailchimp", categories: ["contact"] }],
      0,
      AT,
    );
    const reads: string[] = [];
    const counted = (transaction: Parameters<typeof presumedOf>[0]) => ({
      ...transaction,
      eventStore: {
        ...transaction.eventStore,
        firstPositions: (persons: readonly string[]) => {
          reads.push("firstPositions");
          return transaction.eventStore.firstPositions(persons);
        },
        load: (args: Parameters<typeof transaction.eventStore.load>[0]) => {
          reads.push("load");
          return transaction.eventStore.load(args);
        },
      },
    });
    expect(
      await storage.transact((transaction) => presumedOf(counted(transaction), "c-1", same)),
    ).toEqual(new Map());
    expect(reads).toEqual([]);
    await append("customer", "CustomerRegistered", {}, "c-2");
    await storage.recipients.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      1,
      AT,
    );
    expect(
      await storage.transact((transaction) => presumedOf(counted(transaction), "c-2", same)),
    ).toEqual(new Map());
    expect(reads).toEqual(["firstPositions"]);
  });

  it("drops what a forgetting told a port to erase, and nothing other events named", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
        { port: "customer.crm", implementation: "mailchimp", categories: ["contact"] },
      ],
      1,
      AT,
    );
    await append("bounda", "ProcessingRestricted", {
      personId: "c-1",
      recipients: [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["profile"],
          retained: [],
          presumed: true,
        },
      ],
    });
    await append("bounda", "PersonalDataForgotten", {
      ...forgotten(),
      recipients: [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact"],
          retained: [],
          presumed: true,
        },
        {
          port: "customer.gone",
          implementation: "mailchimp",
          categories: ["contact"],
          retained: [],
          presumed: false,
        },
      ],
    });
    await append("bounda", "PersonalDataForgotten", forgotten());
    expect(await storage.transact((transaction) => presumedOf(transaction, "c-1", same))).toEqual(
      new Map([
        ["customer.crm.mailchimp", new Set(["contact"])],
        ["customer.mailer.mailchimp", new Set(["profile"])],
      ]),
    );
  });

  it("drops what a forgetting told a port under a key it had before a rename", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
      ],
      1,
      AT,
    );
    await append("bounda", "PersonalDataForgotten", {
      ...forgotten(),
      recipients: [
        {
          port: "customer.old",
          implementation: "mailchimp",
          categories: ["contact"],
          retained: [],
          presumed: true,
        },
      ],
    });
    expect(
      await storage.transact((transaction) => presumedOf(transaction, "c-1", renamed)),
    ).toEqual(new Map([["customer.mailer.mailchimp", new Set(["profile"])]]));
  });

  it("keeps what a forgetting told a port before what it is presumed to hold ends, as a restore moves it on", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "profile"],
        },
      ],
      1,
      AT,
    );
    const told = await append("bounda", "PersonalDataForgotten", {
      ...forgotten(),
      recipients: [
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact"],
          retained: [],
          presumed: true,
        },
      ],
    });
    await storage.recipients.presumeThrough(told);
    expect(await storage.transact((transaction) => presumedOf(transaction, "c-1", same))).toEqual(
      new Map([["customer.mailer.mailchimp", new Set(["contact", "profile"])]]),
    );
  });

  it("joins under the key a port goes by now what its declarations kept apart presume", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        { port: "customer.old", implementation: "mailchimp", categories: ["contact"] },
        { port: "customer.mailer", implementation: "mailchimp", categories: ["profile"] },
      ],
      1,
      AT,
    );
    await append("customer", "CustomerRegistered", {}, "c-2");
    const persons = await storage.transact(async (transaction) =>
      presumedOfMany(transaction, ["c-1", "c-2"], await transaction.recipients.declared(), renamed),
    );
    expect(persons).toEqual(
      new Map([
        ["c-1", new Map([["customer.mailer.mailchimp", new Set(["contact", "profile"])]])],
        ["c-2", new Map()],
      ]),
    );
  });
});

describe("addressed, by the key a port goes by now", () => {
  it("tells a port once, of what it holds under every key it had", async () => {
    await append("customer", "CustomerRegistered");
    await storage.recipients.declare(
      [
        { port: "customer.old", implementation: "mailchimp", categories: ["contact"] },
        { port: "customer.mailer", implementation: "mailchimp", categories: ["profile"] },
      ],
      1,
      AT,
    );
    await storage.recipients.disclose([disclosure("customer.old", "invoices")], AT);
    const payload = await storage.transact((transaction) =>
      addressed(
        transaction,
        { type: "PersonalDataRedacted", payload: redacted(["contact", "invoices", "profile"]) },
        renamed,
      ),
    );
    expect(payload.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "invoices", "profile"],
        retained: [],
        presumed: false,
      },
    ]);
  });
});
