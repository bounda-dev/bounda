import { describe, expect, it } from "vitest";
import { gatedPort } from "./gated-port.ts";

const gate = () => {
  const passed: true[] = [];
  return { passed, open: async () => void passed.push(true) };
};

const refuse = async (): Promise<void> => {
  throw new Error("refused");
};

describe("gatedPort", () => {
  it("lets every call through the gate first, however deep in the port the method is", async () => {
    const log: string[] = [];
    const send = async (to: string) => {
      log.push(`sent ${to}`);
      return to.length;
    };
    const port = {
      send,
      mail: { send, bulk: { send } },
      channels: [{ send }, { send }],
      each: Object.assign(send, { render: async () => "rendered" }),
    };
    const gated = gatedPort(port, async () => void log.push("gate")) as typeof port;

    expect(await gated.send("a")).toBe(1);
    expect(await gated.mail.send("bb")).toBe(2);
    expect(await gated.mail.bulk.send("c")).toBe(1);
    expect(await gated.channels[1]?.send("d")).toBe(1);
    await Promise.all(gated.channels.map((channel) => channel.send("e")));
    expect(await gated.each("f")).toBe(1);
    expect(await gated.each.render()).toBe("rendered");

    expect(log).toEqual([
      ...["a", "bb", "c", "d"].flatMap((to) => ["gate", `sent ${to}`]),
      ...["gate", "gate", "sent e", "sent e"],
      ...["gate", "sent f", "gate"],
    ]);
  });

  it("reaches the port by no call the gate refuses, nor by a copy or a descriptor of it", async () => {
    let calls = 0;
    const send = async () => {
      calls += 1;
    };
    const port = { mail: { send }, channels: [{ send }] };
    const gated = gatedPort(port, refuse) as typeof port;

    await expect(gated.mail.send()).rejects.toThrow("refused");
    await expect({ ...gated.mail }.send()).rejects.toThrow("refused");
    await expect(gated.mail.send.call(undefined)).rejects.toThrow("refused");
    await expect(gated.mail.send.bind(undefined)()).rejects.toThrow("refused");
    await expect(
      Object.getOwnPropertyDescriptor(gated.mail, "send")?.value.call(undefined),
    ).rejects.toThrow("refused");
    for (const channel of gated.channels) await expect(channel.send()).rejects.toThrow("refused");
    expect(calls).toBe(0);
  });

  it("calls each method on the object that holds it, private fields included", async () => {
    class Mail {
      readonly #from: string;
      constructor(from: string) {
        this.#from = from;
      }
      get from(): string {
        return this.#from;
      }
      async send(): Promise<string> {
        return this.#from;
      }
    }
    const { passed, open } = gate();
    const port = { mail: new Mail("hello@example.com") };
    const gated = gatedPort(port, open) as typeof port;

    expect(await gated.mail.send()).toBe("hello@example.com");
    const { send } = gated.mail;
    expect(await send()).toBe("hello@example.com");
    expect(gated.mail.from).toBe("hello@example.com");
    expect(gated.mail).toBeInstanceOf(Mail);
    expect(passed).toHaveLength(2);
  });

  it("calls a port that is a function on what it was called on", async () => {
    const port = async function (this: unknown) {
      return this;
    };
    const gated = gatedPort(port, gate().open) as typeof port;
    const holder = {};
    expect(await gated.call(holder)).toBe(holder);
  });

  it("gates a frozen port as any other", async () => {
    const { passed, open } = gate();
    const port = Object.freeze({
      send: async () => "sent",
      config: Object.freeze({ live: true, tags: Object.freeze(["a", "b"]) }),
    });
    const gated = gatedPort(port, open) as typeof port;
    expect(await gated.send()).toBe("sent");
    expect(gated.config).toEqual({ live: true, tags: ["a", "b"] });
    expect(passed).toHaveLength(1);
  });

  it("reads what is no method as the port has it", () => {
    const { passed, open } = gate();
    const port = {
      from: "hello@example.com",
      nothing: null,
      config: { tags: ["a", "b"], retries: 3 },
      caller: undefined,
    };
    const gated = gatedPort(port, open) as typeof port;
    expect(gated.from).toBe(port.from);
    expect(gated.nothing).toBeNull();
    expect(JSON.stringify(gated.config)).toBe('{"tags":["a","b"],"retries":3}');
    expect(Object.getOwnPropertyDescriptor(gated, "missing")).toBeUndefined();
    expect(Object.keys(gated)).toEqual(Object.keys(port));
    expect("from" in gated).toBe(true);
    expect("missing" in gated).toBe(false);
    expect(String(gated)).toBe("[object Object]");
    expect(passed).toEqual([]);
    for (const value of [undefined, null, 7]) expect(gatedPort(value, open)).toBe(value);
  });

  it("hands on as an array one of objects with methods", () => {
    const port = { channels: [{ send: async () => undefined }, { send: async () => undefined }] };
    const { channels } = gatedPort(port, gate().open) as typeof port;
    expect(channels).not.toBe(port.channels);
    expect(Array.isArray(channels)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(channels, "length")?.value).toBe(2);
    expect([...channels]).toHaveLength(2);
  });

  it("gates a client nothing is seen of until it is called, a built-in and a class, by what they hold too", async () => {
    let calls = 0;
    const send = async () => {
      calls += 1;
    };
    class Clients extends Map<string, string> {
      readonly send = send;
    }
    class Mail extends Set<string> {
      get client() {
        return { send };
      }
    }
    class Refused extends Error {
      static readonly mail = { send };
    }
    const port = {
      dynamic: new Proxy({} as { send(): Promise<void> }, { get: () => send }),
      clients: new Clients(),
      mail: new Mail(),
      Refused,
      ready: Object.assign(Promise.resolve(), { send }),
    };
    const gated = gatedPort(port, refuse) as typeof port;
    for (const sender of [
      gated.dynamic,
      gated.clients,
      gated.mail.client,
      gated.Refused.mail,
      gated.ready,
    ]) {
      await expect(sender.send()).rejects.toThrow("refused");
    }
    expect(calls).toBe(0);
  });

  it("keeps the gate of one run out of the port every run shares: nothing is written to it", () => {
    const channel = (rank: number) => ({ rank, send: async () => rank });
    const port = { channels: [channel(2), channel(1)], count: 0 };
    const gated = gatedPort(port, gate().open) as typeof port;
    expect(() => gated.channels.sort((a, b) => a.rank - b.rank)).toThrow(TypeError);
    expect(() => {
      gated.count = 1;
    }).toThrow(TypeError);
    expect(Reflect.deleteProperty(gated, "count")).toBe(false);
    expect(Reflect.defineProperty(gated, "count", { value: 1 })).toBe(false);
    expect(port.count).toBe(0);
    expect(port.channels.map(({ rank }) => rank)).toEqual([2, 1]);
    expect([...gated.channels].sort((a, b) => a.rank - b.rank)[0]?.rank).toBe(1);
  });

  it("hides from a copy what the port does not enumerate", () => {
    const port = Object.defineProperty({ from: "a" }, "hidden", { value: 1 });
    expect({ ...(gatedPort(port, gate().open) as object) }).toEqual({ from: "a" });
  });

  it("gates a method named as one of the language's", async () => {
    const { passed, open } = gate();
    const port = { bind: async () => "bound", caller: async () => "called" };
    const gated = gatedPort(port, open) as typeof port;
    expect(await gated.bind()).toBe("bound");
    expect(await gated.caller()).toBe("called");
    expect(passed).toHaveLength(2);
  });

  it("is the same object each time it is read, until the port changes it", async () => {
    const port = { mail: { send: async () => "old" } };
    const gated = gatedPort(port, gate().open) as typeof port;
    expect(gated.mail).toBe(gated.mail);
    expect(gated.mail.send).toBe(gated.mail.send);
    port.mail = { send: async () => "new" };
    expect(await gated.mail.send()).toBe("new");
  });
});
