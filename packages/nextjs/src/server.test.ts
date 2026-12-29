import {
  type BoundaClient,
  CreationOrderError,
  IdempotencyKeyConflictError,
  ValidationError,
} from "@bounda-dev/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runningApp } from "./host.ts";
import { type ActorFunction, createBounda } from "./server.ts";
import { boots } from "./test-support/config.ts";
import { type registry, rejections } from "./test-support/registry.ts";

const next = vi.hoisted(() => ({
  connection: async (): Promise<void> => undefined,
  headers: new Headers(),
  // React's `cache` keeps a value only while it renders a page, which a test is not.
  rendering: false,
}));
vi.mock("next/server.js", () => ({ connection: () => next.connection() }));
vi.mock("next/headers.js", () => ({ headers: async () => next.headers }));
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

const writtenTo = async (counterId: string): Promise<number> => {
  const events = await createBounda<typeof registry>().events.read();
  return events.filter((event) => event.aggregateId === counterId).length;
};

beforeEach(() => {
  next.connection = async () => undefined;
  next.headers = new Headers();
  next.rendering = false;
  rejections.length = 0;
});

afterEach(() => {
  boots.failing = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

  it("runs a command once for the requests that send one Idempotency-Key, whoever as names", async () => {
    next.headers = new Headers({ "Idempotency-Key": "req-1" });
    const client = bounda(() => "user-1");
    const first = await client.commands.increment({ counterId: "f" });
    expect(await client.commands.increment({ counterId: "f" })).toEqual(first);
    await expect(client.commands.increment({ counterId: "g" })).rejects.toThrow(
      IdempotencyKeyConflictError,
    );

    next.headers = new Headers({ "Idempotency-Key": "req-2" });
    const partner = client.as("partner");
    await partner.commands.increment({ counterId: "h" });
    await partner.commands.increment({ counterId: "h" });
    expect(await writtenTo("f")).toBe(1);
    expect(await writtenTo("h")).toBe(1);
    expect(await actorOf("h")).toBe("partner");
  });

  it("takes the key a call passes over the header's, and none from a request without it", async () => {
    next.headers = new Headers({ "Idempotency-Key": "req-3" });
    await bounda().commands.increment({ counterId: "i" });
    // Under the header's key, another counter would be a conflict.
    await bounda().commands.increment({ counterId: "j" }, { idempotencyKey: "mine" });
    expect(await writtenTo("j")).toBe(1);

    next.headers = new Headers();
    await bounda().commands.increment({ counterId: "k" });
    // It runs again, and a counter begins once.
    await expect(bounda().commands.increment({ counterId: "k" })).rejects.toThrow(
      CreationOrderError,
    );
  });

  it("throws without its text what the app failed on, and whole under next dev", async () => {
    const reading = () => bounda().events.read({ limit: "ada@example.com" as never });
    const quoted = new RangeError("no page ada@example.com");
    const app = await runningApp();
    vi.spyOn(app.events, "read").mockRejectedValue(quoted);
    await expect(reading()).rejects.toThrow(/BOUNDA_ERROR_TEXT=include/);
    vi.stubEnv("NODE_ENV", "development");
    await expect(reading()).rejects.toBe(quoted);
  });

  it("throws without its text why a refused request could not be recorded", async () => {
    vi.spyOn(rejections, "push").mockImplementation(() => {
      throw new Error("no audit row for ada@example.com");
    });
    const client = bounda(() => {
      throw new Error("NEXT_REDIRECT");
    });
    await expect(client.getLag()).rejects.toThrow(/BOUNDA_ERROR_TEXT=include/);
  });

  it("throws why the app did not boot without its text, unless the environment asks for it", async () => {
    await (await runningApp()).stop();
    Object.assign(Reflect.get(globalThis, Symbol.for("bounda.app")) as object, { app: undefined });
    boots.failing = true;
    await expect(bounda().getLag()).rejects.toThrow(/BOUNDA_ERROR_TEXT=include/);
    vi.stubEnv("BOUNDA_ERROR_TEXT", "include");
    await expect(bounda().getLag()).rejects.toThrow("no database for ada@example.com");
    boots.failing = false;
    await bounda().getLag();
  });
});
