import { type BoundaClient, type Registry, ValidationError } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { lazyClient } from "./lazy-client.ts";

const FACADES = ["commands", "queries", "subscriberFailures", "events", "deadLetters"] as const;

const setUp = () => {
  const asked: (readonly [string, string | undefined])[] = [];
  const answering =
    (path: string) =>
    async (...args: readonly unknown[]) => [path, ...args];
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
      return methods as unknown as BoundaClient<Registry>;
    },
  });
  return { client: client as unknown as Readonly<Record<string, unknown>>, asked, bounda: client };
};

type Call = (...args: readonly unknown[]) => Promise<unknown>;

describe("lazyClient", () => {
  it("sends every call to the client it finds for it, under its own name and with its arguments", async () => {
    const { client, asked } = setUp();
    const names = Object.keys(client).filter((name) => name !== "as");
    expect(names.length).toBeGreaterThan(FACADES.length);
    for (const name of names) {
      asked.length = 0;
      const isFacade = (FACADES as readonly string[]).includes(name);
      const target = isFacade ? `${name}.known` : name;
      const call = (isFacade ? (client[name] as Record<string, Call>).known : client[name]) as Call;
      expect(await call("one", { two: 2 })).toEqual([target, "one", { two: 2 }]);
      expect(asked).toEqual([[target, undefined]]);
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
