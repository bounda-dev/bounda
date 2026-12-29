import { describe, expect, it } from "vitest";
import type {
  ForgetLedgerEntry,
  LandedForgetLedgerEntry,
  ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import type { TenantFence } from "../../adapter/storage/tenant-fence.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { TenantForgottenError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import type { TenantForgottenPayload } from "../../modules/bounda-events.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { startedBy } from "../shared/causation.ts";
import { createRecordingLogger } from "../test-support.ts";
import {
  addressedTenant,
  rejecting,
  type SettleTenantForgettingArgs,
  settleTenantForgetting,
} from "./forgotten-tenant.ts";
import { FORGET_LEDGER_PAGE } from "./reconciliation.ts";

const AT = "2026-03-01T00:00:00.000Z";
const FORGETTING = { at: AT, eventId: "tenant-forgotten" };

const forgetting = (index: number): ForgetLedgerEntry => ({
  personId: `p-${index}`,
  categories: null,
  eventId: `f-${String(index).padStart(4, "0")}`,
  forgottenAt: "2026-02-01T00:00:00.000Z",
  reason: "requested",
});

const disclosed: ForgetLedgerEntry = {
  personId: "c-1",
  categories: null,
  eventId: "d-1",
  forgottenAt: "2026-02-02T00:00:00.000Z",
  reason: "requested",
  disclosure: {
    port: "customer.mailer",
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
    category: "contact",
  },
};

// A database bound to its tenant, the cursor of its reconciliation at `cursor`.
const opened = async () => {
  const storage = await memory().createStorage();
  await storage.tenancy.bind({ tenant: "acme", store: "s-1", boundAt: AT });
  return storage;
};

// The entries as a ledger hands them out by landing, one apart each.
const landedOf = (entries: readonly ForgetLedgerEntry[], from = 0): LandedForgetLedgerEntry[] =>
  entries.map((entry, index) => ({ ...entry, landed: from + index + 1 }));

const settle = async (
  storage: Awaited<ReturnType<typeof opened>>,
  readLanded: (args: ReadLandedForgetLedgerArgs) => Promise<readonly LandedForgetLedgerEntry[]>,
  recipientLedger: SettleTenantForgettingArgs["recipientLedger"] = null,
) => {
  await settleTenantForgetting({
    storage: storage.forgotten(),
    readModels: [],
    dropStranded: async () => undefined,
    tenant: "acme",
    forgetting: FORGETTING,
    ledger: {
      read: async () => [],
      readLanded,
      readMark: async () => [],
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    },
    left: null,
    recipientLedger,
    mayBeCopy: true,
    ports: [{ port: "customer.crm", implementation: "mailchimp", categories: ["contact"] }],
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(new Date(AT)),
    logger: silentLogger,
    concurrencyRetries: 3,
    addressOf: (address) =>
      address.implementation === "sendgrid"
        ? { ...address, implementation: "sendgrid-eu" }
        : address,
    context: startedBy("c", undefined),
  });
  const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
  return (event?.payload as TenantForgottenPayload | undefined)?.recipients;
};

describe("addressedTenant", () => {
  it("tells each recipient once, by the key it goes by now, of every category its declarations and disclosures under any key name, presumed when any of them is", async () => {
    const storage = await memory().createStorage();
    await storage.recipients.declare(
      [
        { port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] },
        { port: "customer.newsletter", implementation: "mailchimp", categories: ["invoices"] },
      ],
      3,
      AT,
    );
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "mailchimp", categories: ["contact"] }],
      0,
      AT,
    );
    await storage.recipients.disclose(
      [
        {
          person: "c-1",
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          laws: { gdpr: { kind: "third-party", transfer: null } },
          country: "FR",
          category: "history",
        },
      ],
      AT,
    );
    const addressOf: CurrentAddressFunction = (address) =>
      address.port === "customer.newsletter" ? { ...address, port: "customer.mailer" } : address;
    const told = await addressedTenant(
      storage,
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["profile"] }],
      addressOf,
    );
    expect(told).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        categories: ["history"],
        retained: [],
        presumed: false,
      },
      // Declared with every category a copy of the database may have lost the disclosures of.
      {
        port: "customer.crm",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: true,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "invoices", "profile"],
        retained: [],
        presumed: true,
      },
    ]);
  });
});

const lostRecipient = (implementation: string | null, presumed: boolean) => ({
  port: "customer.mailer",
  implementation,
  categories: ["contact"],
  presumed,
});

const toldPresumed = (port: string, implementation: string) => ({
  port,
  implementation,
  categories: ["contact"],
  retained: [],
  presumed: true,
});

describe("settling a tenant's forgetting with a forget ledger", () => {
  it("tells the recipients presumed that the ledger holds and the database lost, and no other of those it lost", async () => {
    const storage = await opened();
    const sms = { port: "customer.sms", implementation: "sendgrid", categories: ["contact"] };
    await storage.recipients.declare([sms], 0, AT);
    const recipients = await settle(storage, async () => [], {
      known: async () => [
        lostRecipient("mailchimp", true),
        lostRecipient("brevo", false),
        lostRecipient(null, true),
        // Declared by the database under the name it had.
        { ...lostRecipient("sendgrid-eu", true), port: "customer.sms" },
      ],
    });
    expect(recipients).toEqual([toldPresumed("customer.mailer", "mailchimp")]);
  });

  it("presumes every declared recipient holds the tenant's data when the ledger cannot tell those the database lost", async () => {
    const recipients = await settle(await opened(), async () => [], {
      known: async () => {
        throw new Error("ledger down");
      },
    });
    expect(recipients).toEqual([toldPresumed("customer.crm", "mailchimp")]);
  });

  it("records again the disclosures the ledger holds past the database's cursor, page after page, by landing", async () => {
    const storage = await opened();
    const first = landedOf(
      Array.from({ length: FORGET_LEDGER_PAGE }, (_, index) => forgetting(index)),
    );
    const reads: ReadLandedForgetLedgerArgs[] = [];
    const recipients = await settle(storage, async (args) => {
      reads.push(args);
      return reads.length === 1 ? first : landedOf([disclosed], FORGET_LEDGER_PAGE);
    });
    const last = first.at(-1);
    expect(reads).toEqual([
      { limit: FORGET_LEDGER_PAGE },
      { after: { landed: last?.landed, eventId: last?.eventId }, limit: FORGET_LEDGER_PAGE },
    ]);
    // Told as received, not presumed: the ledger said who received what.
    expect(recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
    expect(
      await storage.recipients.personsOf({
        port: "customer.mailer",
        implementation: "mailchimp",
        after: null,
        limit: 10,
      }),
    ).toEqual(["c-1"]);
  });

  it("reads the ledger from its first entry for a database that applied none", async () => {
    const storage = await opened();
    const reads: ReadLandedForgetLedgerArgs[] = [];
    await settle(storage, async (args) => {
      reads.push(args);
      return [];
    });
    expect(reads).toStrictEqual([{ limit: FORGET_LEDGER_PAGE }]);
  });

  it("rejects, presuming nothing, when the database fails to record a lost disclosure again", async () => {
    const storage = await opened();
    const failing = {
      ...storage,
      forgotten: () => ({
        ...storage.forgotten(),
        transact: () => Promise.reject(new Error("the database went away")),
      }),
    } as typeof storage;
    await expect(settle(failing, async () => landedOf([disclosed]))).rejects.toThrow(
      "the database went away",
    );
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toEqual([]);
  });

  it("reads nothing of the ledger for a database that holds the forgetting already", async () => {
    const storage = await opened();
    let reads = 0;
    const read = async () => {
      reads += 1;
      return [];
    };
    await settle(storage, read);
    await settle(storage, read);
    expect(reads).toBe(1);
  });
});

describe("settling a tenant's forgetting with forget ledger stores left behind", () => {
  const settleLeft = async (
    storage: Awaited<ReturnType<typeof opened>>,
    left: SettleTenantForgettingArgs["left"],
    logger = silentLogger,
  ) => {
    await settleTenantForgetting({
      storage: storage.forgotten(),
      readModels: [],
      dropStranded: async () => undefined,
      tenant: "acme",
      forgetting: FORGETTING,
      ledger: null,
      left,
      recipientLedger: null,
      mayBeCopy: false,
      ports: [{ port: "customer.crm", implementation: "mailchimp", categories: ["contact"] }],
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(new Date(AT)),
      logger,
      concurrencyRetries: 3,
      addressOf: (address) => address,
      context: startedBy("c", undefined),
    });
    const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    return (event?.payload as TenantForgottenPayload | undefined)?.recipients;
  };
  const storeHolding = (entries: readonly ForgetLedgerEntry[]) => ({
    namedBy: "acme",
    former: true,
    open: async () => ({
      ledger: { ...createMemoryForgetLedgers().ledgerOf("acme"), read: async () => entries },
      given: false,
      close: async () => undefined,
    }),
  });

  it("records again the disclosures a store left behind holds, read whole, so their recipients are told", async () => {
    const storage = await opened();
    const recipients = await settleLeft(storage, async () => ({
      stores: [storeHolding([forgetting(1), disclosed])],
      unreached: [],
    }));
    expect(recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
  });

  it("presumes every declared recipient holds the tenant's data when a store left behind cannot be read, and says so", async () => {
    const storage = await opened();
    const { logger, entries } = createRecordingLogger();
    const recipients = await settleLeft(
      storage,
      async () => {
        throw new Error("store down");
      },
      logger,
    );
    expect(recipients).toEqual([
      {
        port: "customer.crm",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: true,
      },
    ]);
    expect(entries.map(({ level, message, fields }) => [level, message, fields?.tenant])).toEqual([
      [
        "error",
        "a forget ledger store left behind could not be read for the disclosures the database lost: every declared recipient is presumed to hold the tenant's data",
        "acme",
      ],
    ]);
  });

  it("reads no store left behind for a database that holds the forgetting already", async () => {
    const storage = await opened();
    let reached = 0;
    const left = async () => {
      reached += 1;
      return { stores: [], unreached: [] };
    };
    await settleLeft(storage, left);
    await settleLeft(storage, left);
    expect(reached).toBe(1);
  });
});

describe("settling a tenant's forgetting behind its fences", () => {
  it("raises the ledger's fence, then the database's, before it reads anything, and every read model's", async () => {
    const storage = await opened();
    const steps: string[] = [];
    const fenceOf = (name: string) => ({
      read: async () => ({ state: "open" }) as const,
      set: async (fence: TenantFence) => {
        steps.push(`${name} ${fence.state}`);
        return fence;
      },
    });
    const forgotten = storage.forgotten();
    const readModel = (name: string, personal: boolean) => ({
      name,
      personal,
      storage: {
        fence: fenceOf(name),
        transact: async <T>(args: {
          readonly forgotten?: boolean;
          readonly subscriber: string;
        }) => {
          steps.push(`${name} rows deleted ${String(args.forgotten)} ${args.subscriber}`);
          return { acquired: true, value: undefined as T } as const;
        },
      },
    });
    await settleTenantForgetting({
      storage: {
        ...forgotten,
        fence: {
          ...forgotten.fence,
          set: async (fence) => {
            steps.push(`storage ${fence.state}`);
            return forgotten.fence.set(fence);
          },
        },
        tenancy: {
          ...forgotten.tenancy,
          forget: async (at) => {
            steps.push("binding");
            await forgotten.tenancy.forget(at);
          },
        },
      },
      readModels: [readModel("customers", true), readModel("totals", false)] as never,
      dropStranded: async () => {
        steps.push("stranded dropped");
      },
      tenant: "acme",
      forgetting: FORGETTING,
      ledger: {
        read: async () => [],
        readLanded: async () => {
          steps.push("ledger read");
          return [];
        },
        readMark: async () => [],
        fence: fenceOf("ledger"),
      },
      left: null,
      recipientLedger: null,
      mayBeCopy: false,
      ports: [],
      addressOf: (address) => address,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(new Date(AT)),
      logger: silentLogger,
      concurrencyRetries: 3,
      context: startedBy("c", undefined),
    });
    expect(steps).toEqual([
      "ledger forgotten",
      "storage forgotten",
      "binding",
      "ledger read",
      "customers forgotten",
      "customers rows deleted true projection:customers",
      "totals forgotten",
      "stranded dropped",
    ]);
    expect(await storage.fence.read()).toEqual({
      state: "forgotten",
      tenant: "acme",
      since: FORGETTING.at,
    });
  });

  it("logs a ledger that does not take its fence, and settles the rest", async () => {
    const storage = await opened();
    const { logger, entries } = createRecordingLogger();
    await settleTenantForgetting({
      storage: storage.forgotten(),
      readModels: [],
      dropStranded: async () => undefined,
      tenant: "acme",
      forgetting: FORGETTING,
      ledger: {
        read: async () => [],
        readLanded: async () => [],
        readMark: async () => [],
        fence: {
          read: async () => ({ state: "open" }),
          set: async () => {
            throw new Error("ledger down");
          },
        },
      },
      left: null,
      recipientLedger: null,
      mayBeCopy: false,
      ports: [],
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(new Date(AT)),
      logger,
      concurrencyRetries: 3,
      addressOf: (address) => address,
      context: startedBy("c", undefined),
    });
    expect(entries.map(({ level, message, fields }) => [level, message, fields?.tenant])).toEqual([
      [
        "error",
        "the forget ledger's fence could not be raised for the tenant's forgetting",
        "acme",
      ],
    ]);
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });
});

describe("rejecting", () => {
  it("owns every name, at any depth, each of which rejects with the forgetting, and is no promise", async () => {
    const forgetting = new TenantForgottenError("acme", "2026-01-01T00:00:00.000Z");
    const facade = rejecting(() => forgetting) as Readonly<Record<string, unknown>>;
    expect(Object.hasOwn(facade, "placeOrder")).toBe(true);
    const placeOrder = Reflect.get(facade, "placeOrder") as () => Promise<unknown>;
    await expect(placeOrder()).rejects.toBe(forgetting);
    const deep = Reflect.get(Reflect.get(facade, "deadLetters") as object, "list");
    await expect((deep as () => Promise<unknown>)()).rejects.toBe(forgetting);
    expect(Object.getOwnPropertyDescriptor(facade, "placeOrder")).toEqual({
      value: facade,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    // Its own, as the function it stands on has them.
    expect(Object.getOwnPropertyDescriptor(facade, "length")).toMatchObject({ value: 0 });
    expect(Object.hasOwn(facade, "then")).toBe(false);
    expect(Reflect.get(facade, "then")).toBeUndefined();
    expect(Object.hasOwn(facade, Symbol.iterator)).toBe(false);
    await expect(Promise.resolve(facade)).resolves.toBe(facade);
  });
});
