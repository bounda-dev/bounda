import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import {
  type Category,
  deployment,
  dyingOnceSealed,
  type Held,
  type Shape,
} from "./moves.test-support.ts";

const upcast = (payload: Held): Held => ({ ...payload });
// Two fields of one stored value: until both may move, the event stays in the shape it has.
const parts = ({ full, ...rest }: Held): Held => ({
  ...rest,
  street: `${full}, street`,
  city: `${full}, city`,
});

describe.each([
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
] as const)("what an event held in the clear beside a value whose move waits, on %s", (_, open) => {
  const deployed = async (from: Shape, to: Shape, adapter: Adapter = open()) => {
    const deploy = deployment();
    const first = await deploy(adapter, from);
    await first.order();
    await first.app.stop();
    return deploy(adapter, to);
  };

  const both = (email: Category): Shape => ({ fields: { email, address: "contact" }, upcast });

  it.each(["before", "after"] as const)("is forgotten, asked %s the walk", async (when) => {
    const live = await deployed({ fields: { email: "books", address: null } }, both("contact"));
    if (when === "after") await live.pass();
    await live.app.forget("c-1");
    await live.pass();
    expect(await live.asked()).toEqual(["books->contact"]);
    expect(await live.held()).toEqual({ email: "books", address: null });
    expect(await live.exports("the address")).toBe(false);
    expect(await live.exports("the email")).toBe(true);
  });

  it("is kept while nobody forgets it, and so is the one that waits once accepted", async () => {
    const live = await deployed({ fields: { email: "books", address: null } }, both("contact"));
    await live.pass();
    expect(await live.held()).toEqual({ email: "books", address: "contact" });
    await live.app.acceptPersonalDataChanges();
    await live.pass();
    expect(await live.held()).toEqual({ email: "contact", address: "contact" });
    expect(await live.exports("the address")).toBe(true);
    expect(await live.exports("the email")).toBe(true);
  });

  it("is forgotten when the process that sealed it died before it noted what waits", async () => {
    const adapter = open();
    const deploy = deployment();
    const first = await deploy(adapter, { fields: { email: "books", address: null } });
    await first.order();
    await first.app.stop();
    const dying = await deploy(dyingOnceSealed(adapter), both("contact"));
    await dying.app.runUntilIdle().catch(() => {});
    await dying.app.stop();
    const live = await deploy(adapter, both("contact"));
    await live.app.forget("c-1");
    await live.pass();
    expect(await live.held()).toEqual({ email: "books", address: null });
    await live.app.acceptPersonalDataChanges();
    await live.pass();
    expect(await live.exports("the address")).toBe(false);
    expect(await live.held()).toEqual({ email: null, address: null });
  });

  it("goes back whole when the move is never made", async () => {
    const adapter = open();
    const deploy = deployment();
    const first = await deploy(adapter, { fields: { email: "books", address: null } });
    await first.order();
    await first.app.stop();
    const second = await deploy(adapter, both("contact"));
    await second.pass();
    await second.app.stop();
    const back = await deploy(adapter, both("books"));
    await back.app.forget("c-1");
    await back.pass();
    expect(await back.asked()).toEqual([]);
    expect(await back.held()).toEqual({ email: "books", address: null });
    expect(await back.exports("the email")).toBe(true);
  });

  it.each([
    ["under the name it has", { phone: "contact" }, parts],
    [
      "under another",
      { mobile: "contact" },
      ({ phone, ...rest }: Held) => ({
        ...parts(rest),
        mobile: phone,
      }),
    ],
  ] as const)(
    "is forgotten in an event that stays in its older shape, %s",
    async (_name, added, up) => {
      const live = await deployed(
        { fields: { full: "books", phone: null } },
        { fields: { street: "books", city: "contact", ...added }, upcast: up },
      );
      await live.pass();
      expect(await live.held()).toEqual({ full: "books", phone: "contact" });
      await live.app.forget("c-1");
      await live.pass();
      expect(await live.exports("the phone")).toBe(false);
      expect(await live.exports("the full, street")).toBe(true);
      await live.app.acceptPersonalDataChanges();
      await live.pass();
      expect(await live.exports("the phone")).toBe(false);
      expect(await live.exports("the full, street")).toBe(true);
      expect(await live.exports("the full, city")).toBe(false);
    },
  );

  describe("one that gives two fields itself, in an event that stays in its older shape", () => {
    const addressed = async (street: Category, city: Category) =>
      deployed(
        { fields: { email: "books", addr: null } },
        {
          fields: { email: "contact", street, city },
          upcast: ({ addr, ...rest }) => ({
            ...rest,
            street: `${addr}, street`,
            city: `${addr}, city`,
          }),
        },
      );
    const read = (live: Awaited<ReturnType<typeof deployed>>) =>
      Promise.all([live.exports("the addr, street"), live.exports("the addr, city")]);

    it("is forgotten when both are", async () => {
      const live = await addressed("offers", "contact");
      await live.pass(0.01);
      expect(await read(live)).toEqual([true, true]);
      await live.app.forget("c-1");
      await live.pass(0.01);
      expect(await read(live)).toEqual([false, false]);
      expect(await live.exports("the email")).toBe(true);
    });

    it.each(["before", "after"] as const)(
      "is kept for the one a forgetting asked %s the walk does not reach",
      async (when) => {
        const live = await addressed("invoices", "contact");
        if (when === "after") await live.pass(0.01);
        await live.forget("c-1", "contact");
        await live.pass(0.01);
        await live.app.acceptPersonalDataChanges();
        await live.pass(0.01);
        expect(await read(live)).toEqual([true, false]);
      },
    );
  });

  describe("one joined to a value whose move waits", () => {
    const joined = async () => {
      const live = await deployed(
        { fields: { email: "contact", phone: null } },
        {
          fields: { reach: "offers" },
          upcast: ({ email, phone, ...rest }) => ({
            ...rest,
            reach: email === null || phone === null ? null : `${email}, ${phone}`,
          }),
        },
      );
      await live.pass(0.01);
      return live;
    };

    it("stays with it, through a forgetting of the category it would go to", async () => {
      const live = await joined();
      expect(await live.held()).toEqual({ email: "contact", phone: "contact" });
      await live.forget("c-1", "offers");
      await live.pass(0.01);
      expect(await live.exports("the email, the phone")).toBe(true);
    });

    it("is forgotten with it", async () => {
      const live = await joined();
      await live.forget("c-1", "contact");
      await live.pass(0.01);
      expect(await live.held()).toEqual({ email: null, phone: null });
      expect(await live.exports("the phone")).toBe(false);
    });
  });
});
