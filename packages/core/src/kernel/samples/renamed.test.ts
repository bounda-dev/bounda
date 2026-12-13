import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { checkStoredSamples } from "./check.ts";
import { STORED_SAMPLES_FORMAT, STORED_SAMPLES_VERSION } from "./format.ts";

interface Names {
  // The order aggregate's name, and the names it had.
  readonly aggregate: string;
  readonly aggregateFormerly?: readonly string[];
  // The process's key within it, and the keys it had.
  readonly process: string;
  readonly processFormerly?: readonly string[];
  // The command that settles an order, and the names it had.
  readonly settle: string;
  readonly settleFormerly?: readonly string[];
  // With schemas that refuse what was stored: the total a text, the order's id a number.
  readonly strict?: boolean;
}

const same = ({ state }: { readonly state: object }) => state;

// Orders, placed with their total, which a process keeps, and settled later by a scheduled command.
const registryOf = ({
  aggregate,
  aggregateFormerly = [],
  process,
  processFormerly = [],
  settle,
  settleFormerly = [],
  strict = false,
}: Names): Registry =>
  stamped({
    aggregates: {
      [aggregate]: {
        state: {
          initialState: {},
          ...(aggregateFormerly.length === 0
            ? {}
            : { aggregateId: "orderId", formerly: aggregateFormerly }),
        },
        events: {
          orderPlaced: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ total: notPersonal(strict ? z.string() : z.number()) }),
            evolve: same,
          },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()), total: notPersonal(z.number()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { total: number } };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [events.orderPlaced?.({ total: command.payload.total })],
            },
          },
          [settle]: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(strict ? z.number() : z.string()) }),
              handler: () => [],
            },
            ...(settleFormerly.length === 0 ? {} : { upcasts: { formerly: settleFormerly } }),
          },
        },
        policies: {},
        processes: {
          [process]: {
            module: {
              config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
                startedBy: [events[aggregate]?.OrderPlaced],
              }),
              state: ({ z, notPersonal }: ProcessStateArgs) =>
                z.object({
                  total: strict
                    ? notPersonal(z.string()).default("")
                    : notPersonal(z.number()).default(0),
                }),
              ...(processFormerly.length === 0 ? {} : { formerly: processFormerly }),
            },
            handlers: {
              [aggregate]: {
                orderPlaced: {
                  handler: ({ event }: { event: { payload: { total: number } } }) => ({
                    total: event.payload.total,
                  }),
                },
              },
            },
          },
        },
        ports: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const before = registryOf({ aggregate: "order", process: "payment", settle: "settleOrder" });

// What the store holds once the code before placed an order and scheduled its settlement.
const written = async () => {
  const adapter = memory();
  const { app } = await createTestApp({ registry: before, adapter });
  const commands = app.commands as unknown as Record<
    string,
    (payload: object, options?: object) => Promise<unknown>
  >;
  await commands.placeOrder?.({ orderId: "o-1", total: 10 });
  await commands.settleOrder?.({ orderId: "o-1" }, { delay: "1h" });
  await app.runUntilIdle();
  await app.stop();
  return adapter;
};

describe("the samples of a store written before a rename", () => {
  it.each([
    ["an aggregate", { aggregate: "purchase", aggregateFormerly: ["order"] }],
    ["a process", { process: "billing", processFormerly: ["payment"] }],
    ["a command", { settle: "payOrder", settleFormerly: ["SettleOrder"] }],
  ] as const)("are read by the code that renamed %s", async (_renamed, renamed) => {
    const names = { aggregate: "order", process: "payment", settle: "settleOrder", ...renamed };
    const after = registryOf(names);
    const { app } = await createTestApp({ registry: after, adapter: await written() });
    const captured = await app.captureStoredSamples();
    await app.stop();
    const samples = { ...captured, format: STORED_SAMPLES_FORMAT, version: STORED_SAMPLES_VERSION };
    expect(checkStoredSamples({ registry: after, samples })).toEqual([]);
    // Each checked against today's schema, none passed over as retired.
    expect(
      checkStoredSamples({ registry: registryOf({ ...names, strict: true }), samples }).map(
        ({ kind, reason }) => [kind, reason],
      ),
    ).toEqual([
      ["event", "schema"],
      ["processState", "schema"],
      ["scheduledCommand", "schema"],
    ]);
  });
});
