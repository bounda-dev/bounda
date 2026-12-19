import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "./backfill.ts";

interface Deploy {
  // Whether the address is marked, in the category the tax id is in.
  readonly marked: boolean;
  // Whether the event has an upcast, which trims the address.
  readonly upcast: boolean;
}

const registryOf = ({ marked, upcast }: Deploy): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        invoices: {
          basis: "legal-obligation",
          retention: "6y",
          purposes: ["Keep the books"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          invoiced: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                taxId: personal(z.string(), { category: "invoices" as never }),
                address: marked
                  ? personal(z.string(), { category: "invoices" as never })
                  : notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        ...(upcast
          ? {
              upcasts: {
                invoiced: {
                  upcasts: [
                    (payload: { readonly address: unknown }) => ({
                      ...payload,
                      address: `${payload.address}`.trim(),
                    }),
                  ],
                },
              },
            }
          : {}),
        commands: {
          invoice: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), nth: z.number() }),
              handler: ({
                command,
                events,
              }: {
                readonly command: { readonly payload: { readonly nth: number } };
                readonly events: Record<string, (payload: object) => unknown>;
              }) => [
                events.invoiced?.({
                  taxId: `tax ${command.payload.nth}`,
                  address: `${command.payload.nth} St`,
                }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

// A clock that moves each time it is read, as a real one does between what a forgetting is dated
// and the keys it keeps.
const runningClock = () => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const still = clock.now;
  clock.now = () => {
    clock.advance(1);
    return still();
  };
  return clock;
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("what a forgetting kept by law, on %s", (_name, adapterOf) => {
  const opened = () => {
    const adapter = adapterOf();
    const clock = runningClock();
    let starts = 0;
    return async (deploy: Deploy) => {
      starts += 1;
      const app = await createApp({
        registry: registryOf(deploy),
        config: {
          storage: adapter,
          runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
        },
        ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
        clock,
      });
      stops.push(() => app.stop());
      // The walk leaves to its next turn what it rewrites in its current shape.
      await app.runUntilIdle();
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await app.runUntilIdle();
      const { invoice } = app.commands as unknown as Record<
        string,
        (payload: object) => Promise<unknown>
      >;
      return {
        app,
        invoice: async (nth: number) => {
          await invoice?.({ customerId: "ana", nth });
          await app.runUntilIdle();
        },
        // The invoices as the person is handed them.
        kept: async () => {
          const { events } = await app.exportPersonalData("ana");
          return events.filter(({ type }) => type === "Invoiced").map(({ data }) => data);
        },
        // The key each field of each invoice is sealed under.
        keys: async () =>
          (await app.events.read({ limit: 100 }))
            .filter(({ type }) => type === "Invoiced")
            .map(({ payload }) =>
              Object.values(payload as Record<string, SealedValue | string>).map((value) =>
                typeof value === "string" ? null : value.$personal.key,
              ),
            ),
      };
    };
  };

  // Two invoices, each kept by a forgetting of its own, the first one alone with `1`.
  const forgotten = async (
    start: ReturnType<typeof opened>,
    deploy: Deploy,
    times: 1 | 2,
  ): Promise<readonly string[]> => {
    const { app, invoice, keys } = await start(deploy);
    for (let nth = 1; nth <= times; nth += 1) {
      await invoice(nth);
      await app.forget("ana");
      await app.runUntilIdle();
    }
    const taxIds = (await keys()).map(([taxId]) => taxId as string);
    await app.stop();
    expect(new Set(taxIds).size).toBe(times);
    return taxIds;
  };

  it.each([
    ["a field of the same event is marked in its category", false, false],
    ["its event gets an upcast, with nothing classified anew", true, true],
  ])("stays when %s", async (_when, marked, upcast) => {
    const start = opened();
    await forgotten(start, { marked, upcast: false }, 1);
    const { kept } = await start({ marked: true, upcast });
    expect(await kept()).toEqual([{ taxId: "tax 1", address: "1 St" }]);
  });

  it.each([
    ["a field of the same events is marked in its category", false, false],
    ["their event gets an upcast", true, true],
  ])("stays under the key its own forgetting kept when %s", async (_when, marked, upcast) => {
    const start = opened();
    const [first, second] = await forgotten(start, { marked, upcast: false }, 2);
    const { kept, keys } = await start({ marked: true, upcast });
    expect(await keys()).toEqual([
      [first, first],
      [second, second],
    ]);
    expect(await kept()).toHaveLength(2);
  });
});
