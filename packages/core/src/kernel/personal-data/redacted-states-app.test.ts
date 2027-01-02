import { afterEach, describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { NewEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/create-test-app.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { CATEGORIES } from "./moves.test-support.ts";

// A command whose handler is still running on the state it loaded when `redact` resolves.

interface Address {
  readonly address: string | null;
}

interface HandlerArgs {
  readonly command: { readonly payload: { readonly how?: string } };
  readonly state: Address;
  readonly events: Record<"ordered" | "copied" | "asked", (payload: object) => NewEvent>;
  readonly reject: (code: string, message: string) => Error;
}

type During = (state: Address) => Promise<void>;
type Dispatch = (payload: object, options?: object) => Promise<unknown>;

const address = ({ z, personal }: EventPayloadArgs) =>
  z.object({ address: personal(z.string(), { category: "contact" as never }).nullable() });
const evolve = ({ event }: { event: { payload: Address } }) => ({ address: event.payload.address });
const customer = ({ z, notPersonal }: CommandPayloadArgs) =>
  z.object({ customerId: notPersonal(z.string()), how: notPersonal(z.string()).optional() });

const registryOf = (during: During): Registry =>
  stamped({
    personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: CATEGORIES },
    aggregates: {
      customer: {
        state: { initialState: { address: null } },
        events: {
          ordered: { payload: address, evolve },
          copied: { payload: address, evolve: ({ state }: { state: Address }) => state },
          asked: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: Address }) => state,
          },
        },
        commands: {
          order: {
            module: {
              payload: customer,
              handler: ({ events }: HandlerArgs) => [events.ordered({ address: "the address" })],
            },
          },
          ask: {
            module: {
              payload: customer,
              handler: ({ events }: HandlerArgs) => [events.asked({})],
            },
          },
          copy: {
            module: {
              payload: customer,
              rejections: () => ({ known: "known" }),
              handler: async ({ command, state, events, reject }: HandlerArgs) => {
                await during(state);
                const made = state.address === null ? null : `to ${state.address}`;
                if (command.payload.how === "reject") throw reject("known", `sent ${made}`);
                return [events.copied({ address: made })];
              },
            },
          },
        },
        policies: {
          follow: {
            module: {
              on: "Asked",
              handler: async ({ commands }: { commands: Record<string, Dispatch> }) => {
                await commands.copy?.({ customerId: "c-1" });
              },
            },
          },
        },
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const ADAPTERS = [
  ["memory", memory],
  ["SQLite", () => createNodeSqliteAdapter().adapter],
] as const;

describe.each(ADAPTERS)("what was decided on a state redacted since, on %s", (_, adapter) => {
  // `again` redacts as each run goes on, not only as the first does.
  const start = async ({
    runtime = {},
    again = false,
  }: {
    readonly runtime?: object;
    readonly again?: boolean;
  } = {}) => {
    const seen: (string | null)[] = [];
    let redact: (() => Promise<unknown>) | null = null;
    const app = await createApp({
      registry: registryOf(async (state) => {
        seen.push(state.address);
        const now = redact;
        if (!again) redact = null;
        await now?.();
      }),
      config: {
        storage: adapter(),
        runtime: {
          ...runtime,
          personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
        },
      },
    } as never);
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      "order" | "ask" | "copy",
      (payload: object, options?: object) => Promise<{ readonly eventIds: readonly string[] }>
    >;
    const eventIds: string[] = [];
    for (let order = 0; order < (again ? 6 : 1); order += 1) {
      eventIds.push(...(await commands.order({ customerId: "c-1" })).eventIds);
    }
    redact = () =>
      app.redact("c-1", {
        events: eventIds.splice(-1).map((id) => ({
          id,
          type: "Ordered",
          aggregateType: "customer",
          aggregateId: "c-1",
          fields: ["address"],
        })),
      } as never);
    const copies = async () =>
      (await app.exportPersonalData("c-1")).events
        .filter(({ type }) => type === "Copied")
        .map(({ data }) => data);
    return { app, commands, seen, copies };
  };

  it("is not stored by a command, which runs again on what is left, however few retries", async () => {
    const { commands, seen, copies } = await start({
      runtime: { commands: { concurrencyRetries: 0 } },
    });
    await commands.copy({ customerId: "c-1" });
    expect(seen).toEqual(["the address", null]);
    expect(await copies()).toEqual([{ address: null }]);
  });

  it("fails a command redactions overtake again and again, once its retries end", async () => {
    const { commands, seen, copies } = await start({
      runtime: { commands: { concurrencyRetries: 2 } },
      again: true,
    });
    await expect(commands.copy({ customerId: "c-1" })).rejects.toThrow(
      "Data of person c-1 was redacted since it was read",
    );
    expect(seen).toHaveLength(3);
    expect(await copies()).toEqual([]);
  });

  it("is not stored by a command with an idempotency key", async () => {
    const { commands, seen, copies } = await start();
    await commands.copy({ customerId: "c-1" }, { idempotencyKey: "k-1" });
    expect(seen).toEqual(["the address", null]);
    expect(await copies()).toEqual([{ address: null }]);
  });

  it("is not stored by a command a policy dispatches, however few retries", async () => {
    const { app, commands, seen, copies } = await start({
      runtime: { commands: { concurrencyRetries: 0 } },
    });
    await commands.ask({ customerId: "c-1" });
    await app.runUntilIdle();
    expect(await app.deadLetters.list()).toEqual([]);
    expect(seen).toEqual(["the address", null]);
    expect(await copies()).toEqual([{ address: null }]);
  });

  it("is not remembered as the answer of a rejection that quotes it", async () => {
    const { commands } = await start();
    const again = () =>
      commands
        .copy({ customerId: "c-1", how: "reject" }, { idempotencyKey: "k-1" })
        .then(null, ({ message }: Error) => message);
    expect(await again()).toBe("sent null");
    expect(await again()).toBe("sent null");
  });
});
