import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createApp } from "../app.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { ledgerFor } from "../test-support.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const said = { purposes: ["Serve the person"], sources: ["data-subject"] };

// Whether the code declares `marketing`, and whether a recipient is told of it.
interface Deploy {
  readonly marketing: boolean;
  readonly mailer?: boolean;
}

const told = async () => undefined;

const registryOf = ({ marketing, mailer = false }: Deploy): Registry =>
  ({
    personalData: {
      automatedDecisions: {},
      categories: {
        contact: { basis: "consent", retention: "30d", ...said },
        ...(marketing ? { marketing: { basis: "consent", retention: "30d", ...said } } : {}),
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          noteTaken: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ note: personal(z.string(), { category: "contact" as never }) }),
            evolve: () => ({}),
          },
          ...(marketing
            ? {
                topicChosen: {
                  payload: ({ z, personal }: EventPayloadArgs) =>
                    z.object({ topic: personal(z.string(), { category: "marketing" as never }) }),
                  evolve: () => ({}),
                },
              }
            : {}),
        },
        ...(mailer
          ? {
              ports: { mailer: { memory: { default: {} } } },
              recipients: {
                mailer: {
                  recipient: {
                    name: "Mailchimp",
                    kind: "processor",
                    country: "DE",
                    categories: ["marketing"],
                  },
                  onPersonalDataForgotten: told,
                  onProcessingRestricted: told,
                  onProcessingRestrictionLiftAnnounced: told,
                  onProcessingRestrictionLifted: told,
                  onPersonalDataRedacted: told,
                  onTenantForgotten: told,
                },
              },
            }
          : {}),
        commands: {
          takeNote: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), note: notPersonal(z.string()) }),
              handler: ({
                command: { payload },
                events,
              }: {
                readonly command: { readonly payload: { readonly note: string } };
                readonly events: Record<string, (payload: unknown) => unknown>;
              }) => [events.noteTaken?.({ note: payload.note })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      notes: {
        view: {
          fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().notPersonal() }),
          holdsPersonalData: false,
        },
        projections: {
          customer: {
            noteTaken: {
              project: async ({
                event,
                table,
              }: {
                event: StoredEvent;
                table: Table<{ customerId: string }>;
              }) => {
                await table.upsert({ customerId: event.aggregateId });
              },
            },
          },
        },
        queries: {},
      },
    },
  }) as unknown as Registry;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;

const START = new Date("2026-03-01T00:00:00.000Z");

const env = {
  BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
};

// With `keys`, the tenant's keys and its record kept there, as a frozen tenant's needs.
const configOf = (adapter: Adapter, keys?: TenantKeyStore): Config => ({
  storage: adapter,
  runtime: {
    personalData: {
      retention: "1y",
      forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" },
      ...(keys === undefined
        ? {}
        : {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => keys),
          }),
    },
  },
});

const started = async (adapter: Adapter, deploy: Deploy, keys?: TenantKeyStore) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: configOf(adapter, keys),
    env,
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
  });
  stops.push(() => app.stop());
  return app;
};

// A person who holds a key in `contact` alone, never one in `marketing`.
const noted = async (adapter: Adapter, deploy: Deploy, keys?: TenantKeyStore) => {
  const app = await started(adapter, deploy, keys);
  await (
    app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
  ).takeNote?.({ customerId: "c-1", note: "call after five" });
  await app.runUntilIdle();
  return app;
};

const DROPPED = new ConfigurationError(
  'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "marketing". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
);

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a category no key was added in, on %s", (_name, adapterOf) => {
  it("is dropped by code that starts, when nothing the store holds names it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.stop();

    await expect(started(adapter, { marketing: false })).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it once a restriction named it, and starts once it is declared again", async () => {
    const adapter = adapterOf();
    const storage = await adapter.createStorage();
    const app = await noted(adapter, { marketing: true });
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] as never });
    await app.stop();
    expect(await storage.personalKeys.list("c-1")).not.toContainEqual(
      expect.objectContaining({ category: "marketing" }),
    );

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
    await expect(started(adapter, { marketing: true })).resolves.toBeDefined();
  });

  it("refuses a rebuild with no app of code that dropped it, as it refuses the start", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] as never });
    await app.stop();
    const rebuild = (deploy: Deploy) =>
      rebuildReadModel({ registry: registryOf(deploy), config: configOf(adapter), name: "notes" });

    await expect(rebuild({ marketing: false })).rejects.toThrow(DROPPED);
    await expect(rebuild({ marketing: true })).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it once a forgetting named it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.forget("c-1", { categories: ["marketing"] as never });
    await app.stop();

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
  });

  it("refuses the start of code that dropped it once a recipient was declared told of it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true, mailer: true });
    await app.stop();

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
  });

  it("refuses the start, a rebuild and a prune of code that dropped it once a start on the frozen tenant declared a recipient told of it, before the thaw writes that declaration", async () => {
    const adapter = adapterOf();
    const keys = createMemoryTenantKeyStore();
    const app = await noted(adapter, { marketing: true }, keys);
    // An intention left in the ledger, which only the database tells whether it was applied: the
    // freeze commits it first, naming `contact` alone.
    await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: ["contact"],
        eventId: "e-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    await app.freezeTenant(DEFAULT_TENANT);
    await app.stop();
    await (await started(adapter, { marketing: true, mailer: true }, keys)).stop();
    expect((await keys.get(DEFAULT_TENANT))?.pendingRecipients).toHaveLength(1);
    expect(await (await adapter.createStorage()).personalKeys.recordedCategories()).toEqual([
      "contact",
    ]);

    await expect(started(adapter, { marketing: false }, keys)).rejects.toThrow(DROPPED);
    const rebuild = (deploy: Deploy) =>
      rebuildReadModel({
        registry: registryOf(deploy),
        config: configOf(adapter, keys),
        env,
        name: "notes",
      });
    await expect(rebuild({ marketing: false })).rejects.toThrow(DROPPED);
    const prune = (deploy: Deploy) =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: registryOf(deploy),
        config: configOf(adapter, keys),
        env,
        now: new Date(START.getTime() + 32 * 86_400_000),
      });
    await expect(prune({ marketing: false })).rejects.toThrow(DROPPED);
    // The mailer stays declared: its declaration waits, and it is still to be told of the past.
    await expect(started(adapter, { marketing: true, mailer: true }, keys)).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it when the thaw writes that declaration while the start reads the store's catalogue", async () => {
    const adapter = adapterOf();
    const keys = createMemoryTenantKeyStore();
    const app = await noted(adapter, { marketing: true }, keys);
    await app.freezeTenant(DEFAULT_TENANT);
    await app.stop();
    const mailing = await started(adapter, { marketing: true, mailer: true }, keys);
    // The thaw lands just after the start reads the store's catalogue. Read after the tenant key
    // record, which still held the declaration, the catalogue misses nothing; read before it, the
    // record read after the thaw holds the declaration no more, and the start would pass.
    const racing: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        let thawed = false;
        return {
          ...storage,
          personalKeys: {
            ...storage.personalKeys,
            recordedCategories: async () => {
              const recorded = await storage.personalKeys.recordedCategories();
              if (!thawed) {
                thawed = true;
                await mailing.unfreezeTenant(DEFAULT_TENANT);
              }
              return recorded;
            },
          },
        };
      },
    };
    await expect(started(racing, { marketing: false }, keys)).rejects.toThrow(DROPPED);
    expect((await keys.get(DEFAULT_TENANT))?.pendingRecipients).toBeUndefined();
    expect(await (await adapter.createStorage()).personalKeys.recordedCategories()).toEqual([
      "contact",
      "marketing",
    ]);
  });
});
