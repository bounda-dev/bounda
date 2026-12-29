import { type BoundaClient, ValidationError } from "@bounda-dev/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ActorFunction, createBounda } from "./server.ts";
import { type registry, rejections } from "./test-support/registry.ts";

const next = vi.hoisted(() => ({
  connection: async (): Promise<void> => undefined,
  headers: {} as Record<string, string>,
  // React's `cache` keeps a value only while it renders a page, which a test is not.
  rendering: false,
}));
vi.mock("next/headers.js", () => ({ headers: async () => new Headers(next.headers) }));
vi.mock("next/server.js", () => ({ connection: () => next.connection() }));
vi.mock("react", () => ({
  cache: <Value>(make: () => Value) => {
    let kept: Value | undefined;
    return () => {
      if (!next.rendering) return make();
      kept ??= make();
      return kept;
    };
  },
}));

type Client = BoundaClient<typeof registry>;

const bounda = (actor?: ActorFunction): Client => createBounda<typeof registry>({ actor });

const actorOf = async (counterId: string): Promise<string | undefined> => {
  const events = await createBounda<typeof registry>().events.read();
  return events.find((event) => event.aggregateId === counterId)?.metadata.actor;
};

beforeEach(() => {
  next.connection = async () => undefined;
  next.headers = { host: "localhost" };
  next.rendering = false;
  rejections.length = 0;
});

describe("createBounda", () => {
  it("acts as who actor names, or as nobody", async () => {
    await bounda(async () => "user-1").commands.increment({ counterId: "a" });
    await bounda(() => undefined).commands.increment({ counterId: "b" });
    await createBounda<typeof registry>().commands.increment({ counterId: "c" });
    expect(await Promise.all(["a", "b", "c"].map(actorOf))).toEqual([
      "user-1",
      undefined,
      undefined,
    ]);
  });

  it("acts as who as is given without asking actor, which may refuse a caller with no session", async () => {
    const actor = vi.fn(() => {
      throw new Error("nobody signed in");
    });
    await bounda(actor).as("partner").commands.increment({ counterId: "d" });
    expect(await actorOf("d")).toBe("partner");
    expect(actor).not.toHaveBeenCalled();
  });

  it("asks who acts once per page rendered, and on every call elsewhere", async () => {
    const actor = vi.fn(() => "user-1");
    const client = bounda(actor);
    await client.getLag();
    await client.getLag();
    expect(actor).toHaveBeenCalledTimes(2);
    next.rendering = true;
    await Promise.all([client.getLag(), client.status()]);
    await client.getLag();
    expect(actor).toHaveBeenCalledTimes(3);
  });

  it("records once in the host log the page whose actor cannot be named, and rejects with why", async () => {
    next.rendering = true;
    const signIn = new Error("NEXT_REDIRECT");
    const client = bounda(() => {
      throw signIn;
    });
    await expect(client.getLag()).rejects.toBe(signIn);
    await expect(client.status()).rejects.toBe(signIn);
    await expect(bounda(() => "").commands.increment({ counterId: "e" })).rejects.toThrow(
      ValidationError,
    );
    expect(rejections).toEqual([
      {
        at: expect.any(String),
        tenant: "default",
        reason: "actor-unresolved",
        target: "getLag",
        actor: null,
      },
      {
        at: expect.any(String),
        tenant: "default",
        reason: "actor-invalid",
        target: "commands.increment",
        actor: null,
      },
    ]);
  });

  it("answers nothing on a route forced static, whose page Next.js would store", async () => {
    next.headers = {};
    const actor = vi.fn(() => "user-1");
    await expect(bounda(actor).getLag()).rejects.toThrow('remove dynamic = "force-static"');
    expect(actor).not.toHaveBeenCalled();
  });

  it("waits for a request before it asks anything", async () => {
    const outside = new Error("outside a request");
    next.connection = async () => {
      throw outside;
    };
    const actor = vi.fn(() => "user-1");
    await expect(bounda(actor).getLag()).rejects.toBe(outside);
    await expect(bounda(actor).as("partner").getLag()).rejects.toBe(outside);
    expect(actor).not.toHaveBeenCalled();
  });
});
