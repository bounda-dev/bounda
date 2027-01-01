import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/create-test-app.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { CATEGORIES } from "./moves.test-support.ts";

// A handler about to be given an event this code reads otherwise than it was stored, whose value a
// redaction sealed while the one before it ran.

interface Shape {
  readonly payload: (args: EventPayloadArgs) => unknown;
  readonly upcast?: (held: Record<string, unknown>) => Record<string, unknown>;
}

type Handler = (args: { readonly event: StoredEvent }) => Promise<void>;

const registryOf = ({ payload, upcast }: Shape, handler: Handler): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: CATEGORIES,
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload,
            evolve: () => ({}),
          },
        },
        ...(upcast === undefined ? {} : { upcasts: { ordered: { upcasts: [upcast] } } }),
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: object) => unknown> }) => [
                events.ordered?.({ address: "the address" }),
              ],
            },
          },
        },
        policies: { tell: { module: { on: "Ordered", handler } } },
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const sealedAddress = ({ z, personal }: EventPayloadArgs) =>
  z.object({ address: personal(z.string(), { category: "contact" as never }).nullable() });

const SHAPES: readonly (readonly [string, Shape, Shape, string])[] = [
  [
    "stored in the clear, before its field was marked",
    {
      payload: ({ z, personal, notPersonal }) =>
        z.object({
          address: notPersonal(z.string()),
          note: personal(z.string(), { category: "contact" as never })
            .nullable()
            .default(null),
        }),
    },
    {
      payload: ({ z, personal }) =>
        z.object({
          address: personal(z.string(), { category: "contact" as never }),
          note: personal(z.string(), { category: "contact" as never })
            .nullable()
            .default(null),
        }),
    },
    "address",
  ],
  [
    "whose upcast leaves the field out once it is gone",
    { payload: sealedAddress },
    {
      payload: ({ z, personal }) =>
        z.object({ street: personal(z.string(), { category: "contact" as never }).optional() }),
      upcast: ({ address }) => (address === null ? {} : { street: address }),
    },
    "street",
  ],
];

describe("an event redacted after a handler's batch was read", () => {
  it.each(SHAPES)("is given as the redaction left it, %s", async (_, stored, now, field) => {
    const adapter = memory();
    const keys = createTestKeys();
    const ledger = memory();
    const deploy = (shape: Shape, handler: Handler) =>
      createApp({
        registry: registryOf(shape, handler),
        config: {
          storage: adapter,
          runtime: { personalData: { ...keys, forgetLedger: { store: ledger } } },
        },
      });
    const before = await deploy(stored, async () => undefined);
    const ordered: string[] = [];
    for (let order = 0; order < 2; order += 1) {
      const commands = before.commands as unknown as Record<
        string,
        (payload: object) => Promise<{ readonly eventIds: readonly string[] }>
      >;
      ordered.push(...((await commands.order?.({ customerId: "c-1" }))?.eventIds ?? []));
    }
    await before.stop();
    const given: unknown[] = [];
    const app = await deploy(now, async ({ event }) => {
      given.push((event.payload as Record<string, unknown>)[field] ?? null);
      if (given.length > 1) return;
      await app.redact("c-1", {
        events: ordered.map((id) => ({
          id,
          type: "Ordered",
          aggregateType: "customer",
          aggregateId: "c-1",
          fields: [field],
        })),
      } as never);
    });
    await app.runUntilIdle();
    expect(await app.deadLetters.list()).toEqual([]);
    await app.stop();
    expect(given).toEqual(["the address", null]);
  });
});
