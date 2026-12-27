import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import {
  DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
  DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
} from "../../config/defaults.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { gdpr } from "../laws/gdpr.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { declaresPersonalData, withForgetLedgerInForce } from "./ledger-in-force.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

type Mark = "personal" | "person" | "none";

const payloadOf =
  (mark: Mark) =>
  ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
    z.object({
      name:
        mark === "personal"
          ? personal(z.string())
          : mark === "person"
            ? person(z.string())
            : notPersonal(z.string()),
    });

// A customer whose event marks its field as `mark` says, and a read model that marks `view`.
const registryOf = (
  mark: Mark,
  {
    view = "none",
    forgets = false,
    categories,
  }: { readonly view?: Mark; readonly forgets?: boolean; readonly categories?: object } = {},
): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: { customerRegistered: { payload: payloadOf(mark), evolve: () => ({}) } },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
                events.customerRegistered?.({ name: "a name" }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels:
      view === "none" && !forgets
        ? {}
        : {
            directory: {
              view: {
                fields: ({ f }: FieldsArgs) =>
                  view === "person"
                    ? { customerId: f.string().primaryKey().person() }
                    : view === "personal"
                      ? {
                          customerId: f.string().primaryKey().person(),
                          name: f.string().personal(),
                        }
                      : { customerId: f.string().primaryKey().notPersonal() },
              },
              projections: forgets
                ? { bounda: { personalDataForgotten: { project: async () => undefined } } }
                : {},
              queries: {},
            },
          },
    ...(categories === undefined
      ? {}
      : {
          personalData: {
            laws: ["gdpr"],
            categories,
            automatedDecisions: {},
          } as unknown as PersonalDataModule,
        }),
  } as unknown as Registry);

const MARKETING = {
  marketing: {
    basis: "consent",
    retention: "2y",
    purposes: ["Serve the person"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
};

const started = async (registry: Registry, config: Config): Promise<BoundaApp> => {
  const app = await createApp({ registry, config });
  stops.push(() => app.stop());
  return app;
};

describe("what declares personal data", () => {
  it("is a field marked personal() or person(), a read model that projects the forgetting, or a category bounda.personal-data.ts declares", () => {
    expect(declaresPersonalData({ marks: true, forgets: false, module: undefined })).toBe(
      "The registry marks fields personal() or person()",
    );
    const module = (categories: unknown) =>
      ({ laws: ["gdpr"], categories, automatedDecisions: {} }) as unknown as PersonalDataModule;
    expect(declaresPersonalData({ marks: false, forgets: false, module: module(MARKETING) })).toBe(
      "bounda.personal-data.ts declares categories",
    );
    for (const categories of [{}, null, undefined, "marketing"]) {
      expect(
        declaresPersonalData({ marks: false, forgets: false, module: module(categories) }),
      ).toBeNull();
    }
    expect(declaresPersonalData({ marks: false, forgets: false, module: undefined })).toBeNull();
    expect(declaresPersonalData({ marks: false, forgets: true, module: undefined })).toBe(
      "A read model projects PersonalDataForgotten",
    );
  });
});

describe("the forget ledger in force", () => {
  const fallback = defineForgetLedger(() => {
    throw new Error("never opened here");
  });

  it("is the one the configuration names, whatever the app declares", () => {
    const named = memory();
    const config = resolveConfig(
      {
        storage: memory(),
        runtime: { personalData: { forgetLedger: { store: named } } },
      },
      [gdpr],
      null,
    );
    for (const declared of [null, "The registry marks fields personal() or person()"]) {
      expect(withForgetLedgerInForce({ config, declared, fallback })).toBe(config);
    }
  });

  it("is none for an app that declares no personal data and names none", () => {
    const config = resolveConfig({ storage: memory() }, [gdpr], null);
    expect(withForgetLedgerInForce({ config, declared: null, fallback })).toBe(config);
  });

  it("is the fallback, with the defaults, for an app that declares personal data and names none", () => {
    const config = resolveConfig({ storage: memory() }, [gdpr], null);
    const kept = withForgetLedgerInForce({ config, declared: "declared", fallback });
    expect(kept.runtime.personalData.forgetLedger).toEqual({
      store: fallback,
      reconcileEveryMs: DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
      keepForMs: null,
      timeoutMs: DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
    });
    expect(kept.forAggregate("customer")).toEqual(config.forAggregate("customer"));
    expect(kept.storage).toBe(config.storage);
  });

  it("refuses an app that declares personal data with neither, naming what declares it and the former ledgers", () => {
    const sqlite = createNodeSqliteAdapter().adapter;
    const refusal = (config: Config) => {
      try {
        withForgetLedgerInForce({
          config: resolveConfig(config, [gdpr], null),
          declared: "bounda.personal-data.ts declares categories",
          fallback: undefined,
        });
      } catch (error) {
        return error;
      }
      throw new Error("expected a refusal");
    };
    const alone = refusal({ storage: sqlite });
    expect(alone).toBeInstanceOf(ConfigurationError);
    expect(alone).toMatchObject({
      message:
        'bounda.personal-data.ts declares categories, so runtime.personalData.forgetLedger is required: without it, a restored backup brings back whoever was forgotten after it was taken. Give it a store apart from the database, such as sqlite({ path: "./ledger/forget-ledger.db" }), durableObjectForgetLedger({ storage }) on Cloudflare, or one from defineForgetLedger',
    });
    expect(
      refusal({ storage: sqlite, runtime: { personalData: { formerForgetLedgers: [memory()] } } }),
    ).toMatchObject({
      message: expect.stringMatching(
        /or one from defineForgetLedger; runtime\.personalData\.formerForgetLedgers only names where entries were kept before$/,
      ),
    });
  });
});

describe("an app that declares personal data", () => {
  // On a file, whose data outlives the process: SQLite in memory brings a ledger of its own.
  const directory = mkdtempSync(join(tmpdir(), "bounda-ledger-in-force-"));
  let files = 0;
  const sqlite = () => {
    files += 1;
    return createNodeSqliteAdapter(join(directory, `store-${files}.db`)).adapter;
  };

  it.each([
    ["an event's field marked personal()", registryOf("personal")],
    ["an event's field marked person()", registryOf("person")],
    ["a read model's field marked .person()", registryOf("none", { view: "person" })],
    ["a category of bounda.personal-data.ts", registryOf("none", { categories: MARKETING })],
    ["a read model that projects the forgetting", registryOf("none", { forgets: true })],
  ])("does not start without a forget ledger when it has %s", async (_what, registry) => {
    await expect(started(registry, { storage: sqlite() })).rejects.toThrow(
      "so runtime.personalData.forgetLedger is required",
    );
    // Not with former ledgers alone either.
    await expect(
      started(registry, {
        storage: sqlite(),
        runtime: { personalData: { formerForgetLedgers: [memory()] } },
      }),
    ).rejects.toThrow("formerForgetLedgers only names where entries were kept before");
    const app = await started(registry, {
      storage: sqlite(),
      runtime: { personalData: { ...createTestKeys(), forgetLedger: { store: memory() } } },
    });
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
  });

  it("refuses before it opens the storage", async () => {
    let opened = 0;
    const storage = sqlite();
    const counting: Adapter = {
      ...storage,
      createStorage: async () => {
        opened += 1;
        return storage.createStorage();
      },
    };
    await expect(started(registryOf("person"), { storage: counting })).rejects.toBeInstanceOf(
      ConfigurationError,
    );
    expect(opened).toBe(0);
  });

  it("keeps the ledger SQLite in memory brings when it names none", async () => {
    const storage = createNodeSqliteAdapter().adapter;
    const app = await started(registryOf("person"), { storage });
    expect(app.config.runtime.personalData.forgetLedger?.store).toBe(storage.ephemeralForgetLedger);
    expect(storage.ephemeralForgetLedger).toMatchObject({ kind: "bounda-forget-ledger" });
    expect(sqlite().ephemeralForgetLedger).toBeUndefined();
  });

  it("keeps the ledger memory() brings when it names none, and the one it names otherwise", async () => {
    const storage = memory();
    const app = await started(registryOf("person"), { storage });
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    expect(app.config.runtime.personalData.forgetLedger?.store).toBe(storage.ephemeralForgetLedger);
    const named = memory();
    const other = await started(registryOf("person"), {
      storage: memory(),
      runtime: { personalData: { forgetLedger: { store: named } } },
    });
    expect(other.config.runtime.personalData.forgetLedger?.store).toBe(named);
  });

  it("refuses strict, which is gone, naming the change", async () => {
    await expect(
      started(registryOf("person"), {
        storage: memory(),
        runtime: { personalData: { forgetLedger: { store: memory(), strict: true } as never } },
      }),
    ).rejects.toThrow("strict is gone: the forget ledger is always strict");
  });
});

describe("an app that declares no personal data", () => {
  it("starts without a forget ledger, and keeps none", async () => {
    for (const storage of [createNodeSqliteAdapter().adapter, memory()]) {
      const app = await started(registryOf("none"), { storage });
      expect(await app.getLag()).toMatchObject({ forgetLedger: null });
      expect(app.config.runtime.personalData.forgetLedger).toBeNull();
    }
  });
});

describe("a test app", () => {
  it("keeps a ledger in memory for an app that declares personal data, the same for every app over one adapter", async () => {
    const adapter = createNodeSqliteAdapter().adapter;
    const first = await createTestApp({ registry: registryOf("personal"), adapter });
    stops.push(() => first.app.stop());
    const ledger = first.app.config.runtime.personalData.forgetLedger?.store;
    expect(ledger).toMatchObject({ kind: "bounda-forget-ledger" });
    await first.app.forget("c-1");
    await first.app.stop();
    const second = await createTestApp({ registry: registryOf("personal"), adapter });
    stops.push(() => second.app.stop());
    expect(second.app.config.runtime.personalData.forgetLedger?.store).toBe(ledger);
    const other = await createTestApp({
      registry: registryOf("personal"),
      adapter: createNodeSqliteAdapter().adapter,
    });
    stops.push(() => other.app.stop());
    expect(other.app.config.runtime.personalData.forgetLedger?.store).not.toBe(ledger);
  });

  it("keeps the ledger the configuration names, and none for an app that declares no personal data", async () => {
    const named = memory();
    const { app } = await createTestApp({
      registry: registryOf("personal"),
      config: { runtime: { personalData: { forgetLedger: { store: named } } } },
    });
    stops.push(() => app.stop());
    await app.forget("c-1");
    const kept = await named.createForgetLedger({ tenant: DEFAULT_TENANT });
    expect((await kept.read({ limit: 10 })).map(({ personId }) => personId)).toEqual(["c-1"]);
    const { app: plain } = await createTestApp({ registry: registryOf("none") });
    stops.push(() => plain.stop());
    expect(plain.config.runtime.personalData.forgetLedger).toBeNull();
  });
});
