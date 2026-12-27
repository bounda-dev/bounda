import { describe, expect, it } from "vitest";
import type { Adapter, CreateReadModelArgs } from "../../adapter/adapter.ts";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { ReadModelEntry, Registry } from "../../modules/registry.ts";
import { type FieldsArgs, type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { gdpr } from "../laws/gdpr.ts";
import { choosePorts, defaultPorts } from "../test-support.ts";
import {
  buildReadModels,
  checkReadModelPersons,
  personalDataOf,
  readModelsMarkPersonalData,
  readModelsProjectForgetting,
} from "./build-read-models.ts";

const view = { fields: ({ f }: FieldsArgs) => ({ orderId: f.string().primaryKey() }) };

const registry: Registry = {
  aggregates: {},
  readModels: {
    orderSummary: {
      view,
      projections: {
        order: {
          orderPlaced: { project: () => undefined },
          paid: { on: "OrderPaid", project: () => undefined },
          anyChange: { on: ["OrderPlaced", "OrderArchived"], project: () => undefined },
        },
      },
      queries: {},
      literals: {},
    },
    customerOrders: { view, projections: {}, queries: {}, literals: {} },
  },
};

const countingAdapter = (): { readonly adapter: Adapter; readonly closes: () => number } => {
  const base = memory();
  let closes = 0;
  return {
    adapter: {
      ...base,
      createReadModel: async <Row extends object>(args: CreateReadModelArgs) => {
        const model = await base.createReadModel<Row>(args);
        return {
          ...model,
          close: async () => {
            closes += 1;
            await model.close();
          },
        };
      },
    },
    closes: () => closes,
  };
};

describe("buildReadModels", () => {
  it("indexes projections by the qualified events they declare, defaulting to the capitalized key", async () => {
    const readModels = await buildReadModels({
      registry,
      config: resolveConfig({ storage: memory() }, [gdpr], null),
      logger: silentLogger,
    });
    const byEvent = readModels.byName.orderSummary?.projectionsByEvent ?? {};
    expect(
      Object.fromEntries(
        Object.entries(byEvent).map(([type, list]) => [type, list.map((p) => p.key)]),
      ),
    ).toEqual({
      "order.OrderPlaced": ["order.orderPlaced", "order.anyChange"],
      "order.OrderPaid": ["order.paid"],
      "order.OrderArchived": ["order.anyChange"],
    });
    expect(readModels.byName.customerOrders?.projectionsByEvent).toEqual({});
    await readModels.close();
  });

  it("indexes a projection whose file is named after a former name by the current event", async () => {
    const noop = () => ({});
    const readModels = await buildReadModels({
      registry: {
        aggregates: {
          order: {
            events: { orderPlaced: { evolve: noop } },
            upcasts: { orderPlaced: { formerly: ["OrderCreated"] } },
            commands: {},
            policies: {},
            processes: {},
            literals: {},
          },
        },
        readModels: {
          orderSummary: {
            view,
            projections: { order: { orderCreated: { project: () => undefined } } },
            queries: {},
            literals: {},
          },
        },
      },
      config: resolveConfig({ storage: memory() }, [gdpr], null),
      logger: silentLogger,
    });
    expect(
      Object.entries(readModels.byName.orderSummary?.projectionsByEvent ?? {}).map(
        ([type, list]) => [type, list.map(({ key, on }) => [key, on])],
      ),
    ).toEqual([["order.OrderPlaced", [["order.orderCreated", ["OrderPlaced"]]]]]);
    await readModels.close();
  });

  it("requires a real adapter for a read model configured on its own", async () => {
    await expect(
      buildReadModels({
        registry,
        config: resolveConfig(
          {
            storage: memory(),
            readModels: { orderSummary: { kind: "bounda-adapter", name: "sqlite", options: {} } },
          },
          [gdpr],
          null,
        ),
        logger: silentLogger,
      }),
    ).rejects.toThrow(
      'Read model "orderSummary" is configured with "sqlite", which is a definition',
    );
  });

  it("closes every read model when closed", async () => {
    const { adapter, closes } = countingAdapter();
    const readModels = await buildReadModels({
      registry,
      config: resolveConfig({ storage: adapter }, [gdpr], null),
      logger: silentLogger,
    });
    expect(closes()).toBe(0);
    await readModels.close();
    expect(closes()).toBe(2);
  });
});

describe("personalDataOf", () => {
  const forgetting: ReadModelEntry = {
    view,
    projections: { bounda: { personalDataForgotten: { project: () => undefined } } },
    queries: {},
    literals: {},
  };
  const of = (fields: FieldsRecord, entry: ReadModelEntry = forgetting) =>
    personalDataOf({ name: "customers", entry, aggregates: {}, fields });
  const unforgotten = new ConfigurationError(
    'Read model "customers" keeps fields marked .personal({ clear: true }) (email), so it needs a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts',
  );

  it("names the person field, the personal ones and the primary key", () => {
    expect(
      of({
        orderId: f.string().primaryKey(),
        customerId: f.string().person(),
        email: f.string().personal(),
        total: f.number(),
        address: f.json<{ street: string }>().personal().optional(),
      }),
    ).toEqual({ person: "customerId", personal: ["email", "address"], primaryKey: "orderId" });
    expect(
      of({ customerId: f.string().primaryKey().person() }, { ...forgetting, projections: {} }),
    ).toEqual({ person: "customerId", personal: [], primaryKey: "customerId" });
  });

  it("is null for a read model without a person field", () => {
    expect(of({ orderId: f.string().primaryKey(), total: f.number() })).toBeNull();
  });

  it("refuses more than one person field, personal fields without one, and fields in the clear that are never forgotten", () => {
    expect(() => of({ id: f.string().primaryKey().person(), other: f.string().person() })).toThrow(
      new ConfigurationError(
        'Read model "customers" marks more than one field with .person(): id, other',
      ),
    );
    expect(() => of({ id: f.string().primaryKey(), email: f.string().personal() })).toThrow(
      new ConfigurationError(
        'Read model "customers" has fields marked .personal() and none marked .person(), the id of the person they belong to',
      ),
    );
    const clear = {
      id: f.string().primaryKey().person(),
      email: f.string().personal({ clear: true }),
      note: f.string().personal(),
    };
    expect(() => of(clear, { view, projections: {}, queries: {}, literals: {} })).toThrow(
      unforgotten,
    );
    expect(() =>
      of(clear, { view, projections: { bounda: {} }, queries: {}, literals: {} }),
    ).toThrow(unforgotten);
    expect(() =>
      of(
        { ...clear, phone: f.string().personal({ clear: true }) },
        { view, projections: {}, queries: {}, literals: {} },
      ),
    ).toThrow("(email, phone), so it needs a projection of PersonalDataForgotten");
  });

  it("tells a projection of PersonalDataForgotten by what it is handed, not by its file's name", () => {
    const clear = {
      id: f.string().primaryKey().person(),
      email: f.string().personal({ clear: true }),
    };
    const projecting = (bounda: ReadModelEntry["projections"][string]): ReadModelEntry => ({
      view,
      projections: { bounda },
      queries: {},
      literals: {},
    });
    expect(
      of(
        clear,
        projecting({
          personalDataRedacted: {
            on: ["PersonalDataForgotten", "PersonalDataRedacted"],
            project: () => undefined,
          },
        }),
      ),
    ).toEqual({ person: "id", personal: ["email"], primaryKey: "id" });
    expect(() =>
      of(
        clear,
        projecting({
          personalDataForgotten: { on: ["PersonalDataRedacted"], project: () => undefined },
        }),
      ),
    ).toThrow(unforgotten);
  });

  it("needs no projection of PersonalDataForgotten for personal fields that are all sealed", () => {
    expect(
      of(
        { id: f.string().primaryKey().person(), email: f.string().personal() },
        { view, projections: {}, queries: {}, literals: {} },
      ),
    ).toEqual({ person: "id", personal: ["email"], primaryKey: "id" });
  });

  it("fails the start before opening the read model's storage", async () => {
    const { adapter, closes } = countingAdapter();
    let opened = 0;
    const counted: Adapter = {
      ...adapter,
      createReadModel: <Row extends object>(args: CreateReadModelArgs) => {
        opened += 1;
        return adapter.createReadModel<Row>(args);
      },
    };
    await expect(
      buildReadModels({
        registry: {
          aggregates: {},
          readModels: {
            customers: {
              view: {
                fields: ({ f: field }: FieldsArgs) => ({
                  id: field.string().primaryKey(),
                  email: field.string().personal(),
                }),
              },
              projections: {},
              queries: {},
              literals: {},
            },
          },
        },
        config: resolveConfig({ storage: counted }, [gdpr], null),
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    expect(opened).toBe(0);
    expect(closes()).toBe(0);
  });
});

describe("checkReadModelPersons", () => {
  const withView = (fields: (args: FieldsArgs) => FieldsRecord): Registry =>
    ({
      aggregates: {},
      readModels: {
        totals: { view: { fields, holdsPersonalData: false }, projections: {}, queries: {} },
      },
    }) as unknown as Registry;
  const aggregates = { byName: {} } as unknown as Parameters<
    typeof checkReadModelPersons
  >[0]["aggregates"];

  it("lets a read model that holds no personal data mark its columns not personal", () => {
    expect(() =>
      checkReadModelPersons({
        registry: withView(({ f }) => ({ day: f.string().primaryKey().notPersonal() })),
        aggregates,
      }),
    ).not.toThrow();
  });

  // A read model of an order whose placing names a customer and holds a personal note.
  const checkOrders = (
    projections: ReadModelEntry["projections"],
    fields: (args: FieldsArgs) => FieldsRecord = ({ f: field }) => ({
      orderId: field.string().primaryKey().notPersonal(),
    }),
  ) => {
    const registry = {
      aggregates: {
        order: {
          state: { initialState: {} },
          events: {
            orderPlaced: {
              payload: ({ z, person, personal }: EventPayloadArgs) =>
                z.object({ customerId: person(z.string()), note: personal(z.string()) }),
              begin: () => ({}),
            },
            orderPaid: { evolve: () => ({}) },
          },
          upcasts: { orderPlaced: { formerly: ["OrderCreated"] } },
          commands: {},
          policies: {},
          processes: {},
        },
      },
      readModels: { totals: { view: { fields }, projections, queries: {} } },
    } as unknown as Registry;
    checkReadModelPersons({
      registry,
      aggregates: buildAggregates({
        registry,
        ports: choosePorts(
          registry,
          resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
        ),
      }),
    });
  };
  const project = () => undefined;

  it("finds the personal events a read model without a person projects by what each projection is handed", () => {
    const check = (order: ReadModelEntry["projections"][string]) => checkOrders({ order });
    const refused = new ConfigurationError(
      'Read model "totals" projects events with personal fields (order.orderPlaced), so it needs a field marked .person(), the id of the person each row is about, or export const holdsPersonalData = false from its view.ts when it keeps nothing derived from that data',
    );
    expect(() => check({ orderCreated: { project } })).toThrow(refused);
    expect(() => check({ summary: { on: ["OrderPaid", "OrderPlaced"], project } })).toThrow(
      refused,
    );
    expect(() =>
      check({ orderPlaced: { project }, summary: { on: "OrderPlaced", project } }),
    ).toThrow(refused);
    expect(() =>
      check({ orderPaid: { project }, summary: { on: "OrderPaid", project } }),
    ).not.toThrow();
  });

  it("refuses a read model with a person and nothing marked personal that projects personal events, unless a projection is handed PersonalDataForgotten", () => {
    const owned = ({ f: field }: FieldsArgs) => ({
      orderId: field.string().primaryKey(),
      customerId: field.string().person(),
    });
    const refused = new ConfigurationError(
      'Read model "totals" projects personal data (order.orderPlaced), so it needs fields marked .personal() or a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts',
    );
    expect(() => checkOrders({ order: { orderCreated: { project } } }, owned)).toThrow(refused);
    expect(() =>
      checkOrders(
        {
          order: { orderPlaced: { project } },
          bounda: { forgotten: { on: "PersonalDataRedacted", project } },
        },
        owned,
      ),
    ).toThrow(refused);
    expect(() =>
      checkOrders(
        {
          order: { orderPlaced: { project } },
          bounda: { forgotten: { on: "PersonalDataForgotten", project } },
        },
        owned,
      ),
    ).not.toThrow();
    expect(() => checkOrders({ order: { orderPaid: { project } } }, owned)).not.toThrow();
    expect(() =>
      checkOrders({ order: { orderPlaced: { project } } }, ({ f: field }) => ({
        orderId: field.string().primaryKey(),
        customerId: field.string().person(),
        note: field.string().personal(),
      })),
    ).not.toThrow();
  });

  it.each([
    [
      "personal",
      ({ f }: FieldsArgs) => ({ day: f.string().primaryKey(), note: f.string().personal() }),
    ],
    ["person", ({ f }: FieldsArgs) => ({ day: f.string().primaryKey().person() })],
  ])("refuses one that marks a column %s all the same", (_, fields) => {
    expect(() => checkReadModelPersons({ registry: withView(fields), aggregates })).toThrow(
      new ConfigurationError(
        'Read model "totals" exports holdsPersonalData = false, so it marks no field with .personal() or .person()',
      ),
    );
  });
});

describe("readModelsMarkPersonalData", () => {
  const registryOf = (...views: readonly ((args: FieldsArgs) => FieldsRecord)[]) =>
    ({
      readModels: Object.fromEntries(
        views.map((fields, index) => [`model${index}`, { view: { fields } }]),
      ),
    }) as unknown as Pick<Registry, "readModels">;

  it("tells a read model that marks a field personal or person, beside others, from none", () => {
    const plain = ({ f: fields }: FieldsArgs) => ({ id: fields.string().primaryKey() });
    expect(readModelsMarkPersonalData(registryOf())).toBe(false);
    expect(readModelsMarkPersonalData(registryOf(plain))).toBe(false);
    expect(
      readModelsMarkPersonalData(
        registryOf(plain, ({ f: fields }) => ({
          id: fields.string().primaryKey(),
          customerId: fields.string().person(),
        })),
      ),
    ).toBe(true);
    expect(
      readModelsMarkPersonalData(
        registryOf(({ f: fields }) => ({
          id: fields.string().primaryKey(),
          note: fields.string().personal(),
        })),
      ),
    ).toBe(true);
  });
});

describe("readModelsProjectForgetting", () => {
  const registryOf = (...projections: readonly object[]) =>
    ({
      aggregates: {},
      readModels: Object.fromEntries(
        projections.map((projected, index) => [`model${index}`, { projections: projected }]),
      ),
    }) as unknown as Pick<Registry, "aggregates" | "readModels">;

  it("tells a read model that projects bounda's PersonalDataForgotten from one that projects other events", () => {
    const forgetting = { bounda: { personalDataForgotten: { project: () => undefined } } };
    expect(readModelsProjectForgetting(registryOf())).toBe(false);
    expect(
      readModelsProjectForgetting(
        registryOf(
          { customer: { customerRegistered: {} } },
          { bounda: { processingRestricted: {} } },
        ),
      ),
    ).toBe(false);
    expect(readModelsProjectForgetting(registryOf({ customer: {} }, forgetting))).toBe(true);
  });

  it("tells it by what a projection is handed, not by its file's name", () => {
    const project = () => undefined;
    expect(
      readModelsProjectForgetting(
        registryOf({
          bounda: {
            personalDataRedacted: {
              on: ["PersonalDataForgotten", "PersonalDataRedacted"],
              project,
            },
          },
        }),
      ),
    ).toBe(true);
    expect(
      readModelsProjectForgetting(
        registryOf({ bounda: { personalDataForgotten: { on: "PersonalDataRedacted", project } } }),
      ),
    ).toBe(false);
  });
});
