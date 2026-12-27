import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { createNewKeys, NEW_KEYS_LIMIT } from "./new-keys.ts";
import type { PersonalKeyWrapping } from "./wrapped-keys.ts";

// A wrapping whose keys go by their person and category.
const wrapping = {
  over: () => ({
    create: async (person: string, category: string) => ({ fingerprint: `${person}/${category}` }),
  }),
} as unknown as PersonalKeyWrapping;

const sealed = (key: string) => ({
  $personal: { person: "c-1", key, iv: "i", data: "d" },
});

const event = (payload: unknown): StoredEvent => ({ payload }) as StoredEvent;

describe("the keys this instance made", () => {
  it("are told stored by the first event sealed under each, in a payload or a process's state", async () => {
    const newKeys = createNewKeys();
    const keys = newKeys.over(wrapping).over({} as never);
    expect(newKeys.storedIn([event({ address: sealed("c-1/orders") })])).toBe(false);
    await keys.create("c-1", "orders");
    await keys.create("c-1", "default");
    for (const payload of [null, "text", { address: "clear" }, { address: sealed("c-2/orders") }]) {
      expect(newKeys.storedIn([event(payload)])).toBe(false);
    }
    expect(newKeys.storedIn([event({ id: "o-1", address: sealed("c-1/orders") })])).toBe(true);
    expect(newKeys.storedIn([event({ id: "o-1", address: sealed("c-1/orders") })])).toBe(false);
    expect(newKeys.storedIn([event({ state: { name: sealed("c-1/default") } })])).toBe(true);
    expect(newKeys.storedIn([event({ state: { name: sealed("c-1/default") } })])).toBe(false);
  });

  it("take no reading of the events while there is none", () => {
    const unread = {
      get payload(): never {
        throw new Error("read");
      },
    } as unknown as StoredEvent;
    expect(createNewKeys().storedIn([unread])).toBe(false);
  });

  it("are forgotten, the oldest first, past a limit", async () => {
    const newKeys = createNewKeys();
    const keys = newKeys.over(wrapping).over({} as never);
    for (let made = 0; made <= NEW_KEYS_LIMIT; made += 1) await keys.create(`c-${made}`, "orders");
    expect(newKeys.storedIn([event({ address: sealed("c-0/orders") })])).toBe(false);
    expect(newKeys.storedIn([event({ address: sealed("c-1/orders") })])).toBe(true);
  });
});
