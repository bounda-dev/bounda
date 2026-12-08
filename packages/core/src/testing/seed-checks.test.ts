import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { memory } from "../memory/index.ts";
import type { EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp, type SeededEvent } from "./index.ts";
import { stamped } from "./stamped.ts";

const same = ({ state }: { readonly state: object }) => state;

const registry = stamped({
  personalData: {
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Bill the person"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, person }: EventPayloadArgs) =>
            z.object({ customerId: person(z.string()), email: personal(z.string()) }),
          evolve: same,
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const registered = (rest: Partial<SeededEvent>): SeededEvent => ({
  aggregateType: "customer",
  aggregateId: "c-1",
  type: "CustomerRegistered",
  payload: { customerId: "c-1", email: "c-1@example.com" },
  ...rest,
});

// Refused before anything is written: the adapter holds nothing after.
const refusal = async (events: readonly SeededEvent[]): Promise<unknown> => {
  const adapter = memory();
  const error = await createTestApp({ registry, adapter, events }).catch((caught) => caught);
  const held = await (await adapter.createStorage()).eventStore.readAll({
    afterPosition: 0,
    limit: 10,
  });
  expect(held).toEqual([]);
  return error;
};

const refused = (...problems: string[]) =>
  new ConfigurationError(
    `createTestApp cannot store these events:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
  );

describe("createTestApp events that no version could have stored", () => {
  it("refuses an aggregate the registry does not have", async () => {
    expect(await refusal([registered({ aggregateType: "custmer" })])).toEqual(
      refused(
        'seed-1 (custmer.CustomerRegistered of custmer:c-1) names the aggregate "custmer", which the registry does not have',
      ),
    );
  });

  it("refuses a schema version that is not a positive integer", async () => {
    const label = (n: number) => `seed-${n} (customer.CustomerRegistered of customer:c-1)`;
    expect(
      await refusal([
        registered({ schemaVersion: 0 }),
        registered({ schemaVersion: 1.5 }),
        registered({ schemaVersion: -1 }),
        registered({ schemaVersion: 1 }),
      ]),
    ).toEqual(
      refused(
        `${label(1)} has the schema version 0, which is no positive integer`,
        `${label(2)} has the schema version 1.5, which is no positive integer`,
        `${label(3)} has the schema version -1, which is no positive integer`,
      ),
    );
  });

  it("refuses marks no schema could have given, and a person they do not name", async () => {
    const label = (n: number) => `seed-${n} (customer.CustomerRegistered of customer:c-1)`;
    expect(
      await refusal([
        registered({ person: "c-1" }),
        registered({ payload: "c-1@example.com", marks: { fields: ["email"] } }),
        registered({ marks: { person: "customerId", fields: ["email", "email", "customerId"] } }),
        registered({
          marks: { fields: ["email"], categories: { email: "health", phone: "default" } },
        }),
        registered({ marks: { person: "phone", fields: ["email"] } }),
        registered({ marks: { person: "customerId", fields: ["email"] }, person: "c-2" }),
        registered({ marks: { person: "customerId", fields: ["email"] }, person: "c-1" }),
      ]),
    ).toEqual(
      refused(
        `${label(1)} names the person "c-1" without marks: an event names whom its marks name`,
        `${label(2)} has marks, but its payload is no object, whose fields they could mark`,
        `${label(3)} marks "email" personal twice`,
        `${label(3)} marks "customerId" both person and personal`,
        `${label(4)} seals "email" in the category "health", which bounda.personal-data.ts neither declares nor retires`,
        `${label(4)} gives "phone" a category, but does not mark it`,
        `${label(5)} names no person in "phone"`,
        `${label(6)} names the person "c-2", but its marks name "c-1"`,
      ),
    );
  });

  it("accepts a seed whose marks name a declared category and the person given", async () => {
    const { app } = await createTestApp({
      registry,
      events: [
        registered({
          marks: { person: "customerId", fields: ["email"], categories: { email: "invoices" } },
          person: "c-1",
        }),
      ],
    });
    await app.stop();
  });
});
