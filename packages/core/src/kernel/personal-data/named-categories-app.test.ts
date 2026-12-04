import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createApp } from "../app.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { ledgerFor } from "../test-support.ts";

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

const configOf = (adapter: Adapter): Config => ({
  storage: adapter,
  runtime: { personalData: { retention: "1y", forgetLedger: { store: ledgerFor(adapter) } } },
});

const started = async (adapter: Adapter, deploy: Deploy) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: configOf(adapter),
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
  });
  stops.push(() => app.stop());
  return app;
};

// A person who holds a key in `contact` alone, never one in `marketing`.
const noted = async (adapter: Adapter, deploy: Deploy) => {
  const app = await started(adapter, deploy);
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
});
