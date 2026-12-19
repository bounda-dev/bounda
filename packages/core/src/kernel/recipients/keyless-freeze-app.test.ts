import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { RecipientDeclaration, SendsPersonalData } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";

const CATEGORY = {
  basis: "consent",
  retention: "730d",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
} as const;

const told = async (): Promise<void> => undefined;

// What a port sends and who receives it, as `registryOf` splits it.
type Declared = RecipientDeclaration & SendsPersonalData<string>;

const portOf = ({ categories, formerly }: Declared) => ({
  sendsPersonalData: { categories, ...(formerly === undefined ? {} : { formerly }) },
  onPersonalDataForgotten: told,
  onProcessingRestricted: told,
  onProcessingRestrictionLiftAnnounced: told,
  onProcessingRestrictionLifted: told,
  onPersonalDataRedacted: told,
  onTenantForgotten: told,
});

interface Code {
  // The categories `bounda.personal-data.ts` declares.
  readonly categories: readonly string[];
  // Each port's recipient, by port name.
  readonly recipients: Readonly<Record<string, Declared>>;
}

// An app that marks nothing personal, so it keeps no keys and no tenant key store.
const registryOf = ({ categories, recipients }: Code): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: Object.fromEntries(categories.map((name) => [name, CATEGORY])),
    },
    aggregates: {
      customer: {
        events: {
          customerRegistered: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        ports: Object.fromEntries(
          Object.entries(recipients).map(
            ([port, { categories: _, formerly: __, ...recipient }]) => [
              port,
              { [recipient.name.toLowerCase()]: { default: {}, recipient } },
            ],
          ),
        ),
        recipients: Object.fromEntries(
          Object.entries(recipients).map(([port, recipient]) => [port, portOf(recipient)]),
        ),
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const MAILER: Declared = {
  name: "Mailchimp",
  kind: "processor",
  country: "DE",
  categories: ["contact"],
};

const CRM: Declared = {
  name: "Brevo",
  kind: "third-party",
  country: "FR",
  categories: ["contact"],
};

const V1: Code = { categories: ["contact", "invoices"], recipients: { mailer: MAILER } };

let starts = 0;

const startOn = (adapter: Adapter, code: Code) => {
  starts += 1;
  return createApp({
    registry: registryOf(code),
    config: { storage: adapter, ports: {} } as never,
    clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
  });
};

// What the database holds of the recipients and of the categories they name.
const heldBy = async (adapter: Adapter) => {
  const storage = await adapter.createStorage();
  try {
    return {
      declared: (await storage.recipients.declared()).map(
        ({ port, implementation, categories }) => ({
          port,
          implementation,
          categories: [...categories].sort(),
        }),
      ),
      recorded: [...(await storage.personalKeys.recordedCategories())].sort(),
    };
  } finally {
    await storage.close();
  }
};

// A frozen tenant whose database V1 declared, with no tenant key store.
const frozenAfterV1 = async (): Promise<Adapter> => {
  const { ephemeralKeys: _, ...keyless } = memory();
  const first = await startOn(keyless, V1);
  await first.freezeTenant("default");
  await first.stop();
  return keyless;
};

describe("a start on a frozen tenant with no tenant key store", () => {
  it("refuses a declaration the database does not hold, which a later start dropping its category would never see, and takes it once the tenant thaws", async () => {
    const adapter = await frozenAfterV1();
    const before = await heldBy(adapter);
    expect(before).toEqual({
      declared: [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      recorded: ["contact"],
    });
    const v2: Code = {
      categories: ["contact", "invoices"],
      recipients: { mailer: { ...MAILER, categories: ["contact", "invoices"] }, crm: CRM },
    };
    const refused = await startOn(adapter, v2).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ConfigurationError);
    expect((refused as Error).message).toBe(
      "Tenant default is frozen, and this start declares recipients its database does not hold yet (customer.crm.brevo, customer.mailer.mailchimp; categories invoices): with no runtime.personalData.tenantKeys, the declaration has nowhere every instance reads to wait for the thaw. Start this code once the tenant is unfrozen, or set runtime.personalData.keyWrapper and runtime.personalData.tenantKeys",
    );
    expect(await heldBy(adapter)).toEqual(before);
    // The code whose declaration the database holds starts, and a deploy that drops the category
    // meets it nowhere it could be lost.
    const again = await startOn(adapter, V1);
    const dropped = await startOn(adapter, { ...V1, categories: ["contact"] });
    await dropped.stop();
    await again.unfreezeTenant("default");
    await again.stop();
    expect(await heldBy(adapter)).toEqual(before);
    const thawed = await startOn(adapter, v2);
    await thawed.stop();
    expect(await heldBy(adapter)).toEqual({
      declared: [
        { port: "customer.crm", implementation: "brevo", categories: ["contact"] },
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: ["contact", "invoices"],
        },
      ],
      recorded: ["contact", "invoices"],
    });
    // From then on the category is the store's, as a written declaration's always is.
    await expect(startOn(adapter, { ...v2, categories: ["contact"] })).rejects.toThrow(
      'categories the store has recorded: "invoices"',
    );
  });

  it("refuses a rename that moves a declaration the database holds, and starts one it moved already", async () => {
    const adapter = await frozenAfterV1();
    const renamed: Code = {
      ...V1,
      recipients: { newsletter: { ...MAILER, formerly: ["customer.mailer"] } },
    };
    await expect(startOn(adapter, renamed)).rejects.toThrow(
      "this start declares recipients its database does not hold yet (customer.mailer.mailchimp, customer.newsletter.mailchimp)",
    );
    const thaw = await startOn(adapter, V1);
    await thaw.unfreezeTenant("default");
    await thaw.stop();
    const moved = await startOn(adapter, renamed);
    await moved.freezeTenant("default");
    await moved.stop();
    const frozen = await startOn(adapter, renamed);
    await frozen.stop();
    expect((await heldBy(adapter)).declared).toEqual([
      { port: "customer.newsletter", implementation: "mailchimp", categories: ["contact"] },
    ]);
  });
});
