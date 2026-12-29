import { inspect } from "node:util";
import { type BoundaClient, type Registry, ValidationError } from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import { describe, expect, it, vi } from "vitest";
import { lazyClient } from "./lazy-client.ts";

const FACADES = ["commands", "queries", "subscriberFailures", "events", "deadLetters"] as const;

const setUp = () => {
  const asked: (readonly [string, string | undefined])[] = [];
  const release = vi.fn();
  const answering =
    (path: string) =>
    async (...args: readonly unknown[]) =>
      path === "streamPersonalData" || path === "exportTenant"
        ? (async function* () {
            yield* [path, ...args];
          })()
        : [path, ...args];
  const facade = (name: string) => ({ known: answering(`${name}.known`) });
  const methods = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) =>
      typeof name !== "string" || name === "then"
        ? undefined
        : (FACADES as readonly string[]).includes(name)
          ? facade(name)
          : answering(name),
  });
  const client = lazyClient<Registry>({
    clientFor: async (target, actor) => {
      asked.push([target, actor]);
      const app = methods as unknown as BoundaClient<Registry>;
      return { client: app, errorText: "omit", release };
    },
  });
  return {
    client: client as unknown as Readonly<Record<string, unknown>>,
    asked,
    release,
    bounda: client,
  };
};

type Call = (...args: readonly unknown[]) => Promise<unknown>;

const partsOf = async (parts: unknown): Promise<unknown[]> => {
  const read: unknown[] = [];
  for await (const part of parts as AsyncIterable<unknown>) read.push(part);
  return read;
};

const quoting = () => new RangeError("no row for ada@example.com");

const failing = (errorText: ErrorText, release: () => void = () => {}) =>
  lazyClient<Registry>({
    clientFor: async () => ({
      client: {
        commands: { fail: () => Promise.reject(quoting()) },
        getLag: () => Promise.reject(quoting()),
        streamPersonalData: async () =>
          (async function* () {
            yield "header";
            throw quoting();
          })(),
        exportTenant: () => Promise.reject(quoting()),
      } as unknown as BoundaClient<Registry>,
      errorText,
      release,
    }),
  });

const thrownBy = async (work: () => Promise<unknown>): Promise<Error> => {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("it did not throw");
};

describe("lazyClient", () => {
  it.each<[string, (client: BoundaClient<Registry>) => Promise<unknown>]>([
    [
      "a command",
      (client) => (client.commands as Record<string, Call>).fail?.() as Promise<unknown>,
    ],
    ["a method", (client) => client.getLag()],
    ["an export", (client) => client.exportTenant("acme")],
    ["an export half read", async (client) => partsOf(await client.streamPersonalData("ada"))],
  ])("throws what %s throws without its text, or whole with include", async (_what, call) => {
    const release = vi.fn();
    const hidden = await thrownBy(() => call(failing("omit", release)));
    expect(release).toHaveBeenCalledOnce();
    expect(hidden).toBeInstanceOf(RangeError);
    expect(inspect(hidden)).not.toContain("ada@example.com");
    expect(await thrownBy(() => call(failing("include")))).toEqual(quoting());
  });

  it("says of a call that failed that it did, when it lets the app go", async () => {
    const release = vi.fn();
    await thrownBy(() => failing("omit", release).getLag());
    expect(release).toHaveBeenCalledWith(true);
    const { bounda, release: released } = setUp();
    await bounda.getLag();
    expect(released).not.toHaveBeenCalledWith(true);
  });

  it("leaves as it is what keeps it from finding a client, such as a redirect to sign in", async () => {
    const signIn = new Error("NEXT_REDIRECT");
    const client = lazyClient<Registry>({ clientFor: () => Promise.reject(signIn) });
    expect(await thrownBy(() => client.getLag())).toBe(signIn);
  });

  it("sends every call to the client it finds for it, under its own name and with its arguments", async () => {
    const { client, asked, release } = setUp();
    const names = Object.keys(client).filter((name) => name !== "as");
    expect(names.length).toBeGreaterThan(FACADES.length);
    for (const name of names) {
      asked.length = 0;
      release.mockClear();
      const isFacade = (FACADES as readonly string[]).includes(name);
      const target = isFacade ? `${name}.known` : name;
      const call = (isFacade ? (client[name] as Record<string, Call>).known : client[name]) as Call;
      const answer = await call("one", { two: 2 });
      // What those two resolve to is read a part at a time.
      const isRead = name === "streamPersonalData" || name === "exportTenant";
      expect(release).toHaveBeenCalledTimes(isRead ? 0 : 1);
      expect(isRead ? await partsOf(answer) : answer).toEqual([target, "one", { two: 2 }]);
      expect(asked).toEqual([[target, undefined]]);
      expect(release).toHaveBeenCalledOnce();
    }
  });

  it("names who as was given, the last one, and refuses at once what is no actor", async () => {
    const { bounda, asked } = setUp();
    await bounda.as("user-1").as("user-2").getLag();
    await bounda.getLag();
    expect(asked).toEqual([
      ["getLag", "user-2"],
      ["getLag", undefined],
    ]);
    expect(() => bounda.as("")).toThrow(ValidationError);
  });

  it("is no promise, nor are its facades, and rejects a call the app does not have", async () => {
    const { client, bounda } = setUp();
    expect(await bounda).toBe(bounda);
    expect(await bounda.commands).toBe(client.commands);
    expect(Reflect.get(bounda.commands, Symbol.iterator)).toBeUndefined();
    await expect((client.commands as Record<string, Call>).unknown?.()).rejects.toThrow(
      new TypeError("commands.unknown is not a function"),
    );
  });
});
