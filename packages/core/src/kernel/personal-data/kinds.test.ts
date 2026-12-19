import { describe, expect, it } from "vitest";
import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { PersonalOptions } from "../../modules/personal.ts";
import { PERSONAL_DATA_KINDS } from "../../modules/personal-data-kind.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { personalDataInventory } from "./inventory.ts";
import { checkIsNot } from "./kinds.ts";

const known = describeNames(PERSONAL_DATA_KINDS);
const unknown = (at: string, kind: string) =>
  new ConfigurationError(
    `${at} names ${kind} in isNot, a kind of data Bounda does not know; it knows ${known}`,
  );

describe("checkIsNot", () => {
  const at = 'Read model "orders", field "email"';

  it("takes any kind Bounda knows, and none", () => {
    expect(() => checkIsNot({ named: PERSONAL_DATA_KINDS, at })).not.toThrow();
    expect(() => checkIsNot({ named: [], at })).not.toThrow();
  });

  it("refuses a kind Bounda does not know, and what is no list", () => {
    expect(() => checkIsNot({ named: ["health", "helth"], at })).toThrow(unknown(at, '"helth"'));
    expect(() => checkIsNot({ named: "health", at })).toThrow(
      new ConfigurationError(
        `${at} must list in isNot the kinds of personal data it does not hold, any of ${known}`,
      ),
    );
  });
});

describe("a field whose isNot names a kind Bounda does not know", () => {
  // As a project that skipped the type check gives it.
  const misspelt = { isNot: ["helth"] } as unknown as PersonalOptions;
  const answered: PersonalOptions = { isNot: ["health"] };

  interface MarkedArgs {
    readonly event?: PersonalOptions;
    readonly command?: PersonalOptions;
    readonly state?: PersonalOptions;
    readonly view?: PersonalOptions;
  }

  const registryOf = ({
    event = answered,
    command = answered,
    state = answered,
    view = answered,
  }: MarkedArgs): Registry =>
    stamped({
      aggregates: {
        customer: {
          events: {
            customerTreated: {
              payload: ({ z, personal }: EventPayloadArgs) =>
                z.object({ note: personal(z.string(), event) }),
              begin: () => ({}),
            },
          },
          commands: {
            treat: {
              module: {
                payload: ({ z, personal }: EventPayloadArgs) =>
                  z.object({ note: personal(z.string(), command) }),
                handler: () => [],
              },
            },
          },
          policies: {},
          processes: {
            care: {
              module: {
                config: () => ({ startedBy: ["customer.CustomerTreated"] }),
                state: ({ z, personal }: EventPayloadArgs) =>
                  z.object({ note: personal(z.string(), state).nullable().default(null) }),
              },
              handlers: { customer: { customerTreated: { handler: () => ({}) } } },
            },
          },
        },
      },
      readModels: {
        customers: {
          view: {
            fields: ({ f }: FieldsArgs) => ({
              id: f.string().primaryKey().person(),
              note: f.string().personal(view),
            }),
          },
          projections: {},
          queries: {},
        },
      },
    } as unknown as HandBuiltRegistry);

  const inventoryOf = (marked: MarkedArgs) => () =>
    personalDataInventory({ registry: registryOf(marked), config: { storage: memory() } });

  it("lets the app start and the record be told when every kind is known", async () => {
    await expect(createTestApp({ registry: registryOf({}) })).resolves.toBeDefined();
    expect(inventoryOf({})).not.toThrow();
  });

  it.each([
    [
      "an event",
      { event: misspelt },
      'aggregates.customer.events.customerTreated: field "note"',
      'customer.CustomerTreated: field "note"',
    ],
    [
      "a command",
      { command: misspelt },
      'aggregates.customer.commands.treat: field "note"',
      'customer.treat: field "note"',
    ],
    [
      "a process's state",
      { state: misspelt },
      'aggregates.customer.processes.care.state: field "note"',
      'customer.care: field "note"',
    ],
    [
      "a read model",
      { view: misspelt },
      'Read model "customers", field "note"',
      'Read model "customers", field "note"',
    ],
  ])(
    "is refused when the app starts and in the record, on %s",
    async (_, marked, started, told) => {
      await expect(createTestApp({ registry: registryOf(marked) })).rejects.toThrow(
        unknown(started, '"helth"'),
      );
      expect(inventoryOf(marked)).toThrow(unknown(told, '"helth"'));
    },
  );
});
