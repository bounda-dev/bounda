import { describe, expect, it } from "vitest";
import { type BoundaClient, type DispatchOptions, idempotencyKeyFor } from "../index.ts";
import { IDEMPOTENCY_KEY_HEADER, keyedClient } from "./keyed-client.ts";

type Commands = Record<string, (payload?: unknown, options?: DispatchOptions) => Promise<unknown>>;

const commandsOf = (client: BoundaClient): Commands => client.commands as unknown as Commands;

const recording = () => {
  const calls: unknown[][] = [];
  const clientAs = (actor?: string): BoundaClient =>
    ({
      commands: {
        placeOrder: async (...args: unknown[]) => calls.push([actor, "placeOrder", ...args]),
        reserveSeats: async (...args: unknown[]) => calls.push([actor, "reserveSeats", ...args]),
        kind: "facade",
      },
      queries: { getOrder: async () => null },
      as: clientAs,
    }) as unknown as BoundaClient;
  return { client: clientAs(), calls };
};

describe("keyedClient", () => {
  it("hands each command a key of its own, the same each time, and leaves the rest alone", async () => {
    const { client, calls } = recording();
    const keyed = keyedClient(client, "req-1");
    expect(keyed.queries).toBe(client.queries);
    expect((keyed.commands as unknown as { readonly kind: string }).kind).toBe("facade");
    await commandsOf(keyed).placeOrder?.({ orderId: "o-1" }, { correlationId: "c-1" });
    await commandsOf(keyed).placeOrder?.();
    await commandsOf(keyed).reserveSeats?.({});
    const place = idempotencyKeyFor("req-1", "placeOrder");
    const reserve = idempotencyKeyFor("req-1", "reserveSeats");
    expect(place).not.toBe(reserve);
    expect(calls).toEqual([
      [
        undefined,
        "placeOrder",
        { orderId: "o-1" },
        { correlationId: "c-1", idempotencyKey: place },
      ],
      [undefined, "placeOrder", undefined, { idempotencyKey: place }],
      [undefined, "reserveSeats", {}, { idempotencyKey: reserve }],
    ]);
  });

  it("prefers the caller's key, and passes an empty one on for the dispatch to refuse", async () => {
    const { client, calls } = recording();
    await commandsOf(keyedClient(client, "req-1")).placeOrder?.({}, { idempotencyKey: "mine" });
    await commandsOf(keyedClient(client, "")).placeOrder?.({});
    expect(calls).toEqual([
      [undefined, "placeOrder", {}, { idempotencyKey: "mine" }],
      [undefined, "placeOrder", {}, { idempotencyKey: "" }],
    ]);
  });

  it("keeps the key when it is bound again", async () => {
    const { client, calls } = recording();
    await commandsOf(keyedClient(client, "req-1").as("user-1").as("user-2")).placeOrder?.({});
    expect(calls).toEqual([
      ["user-2", "placeOrder", {}, { idempotencyKey: idempotencyKeyFor("req-1", "placeOrder") }],
    ]);
  });

  it("works on commands that are a proxy, as a Durable Object's client has", async () => {
    const calls: unknown[][] = [];
    const commands = new Proxy(
      {},
      {
        get: (_target, name) =>
          name === "then" ? undefined : async (...args: unknown[]) => calls.push([name, ...args]),
      },
    );
    const keyed = keyedClient({ commands } as unknown as BoundaClient, "req-2");
    await commandsOf(keyed).anything?.({ id: "1" });
    expect(calls).toEqual([
      ["anything", { id: "1" }, { idempotencyKey: idempotencyKeyFor("req-2", "anything") }],
    ]);
    expect(commandsOf(keyed).then).toBeUndefined();
  });

  it("names the header a request brings its key in", () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe("Idempotency-Key");
  });
});
