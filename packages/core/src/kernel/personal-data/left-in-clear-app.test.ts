import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { clearSealedIn } from "../read-model/clear-seals.ts";
import {
  type Category,
  type Copy,
  deployment,
  dyingOnceSealed,
  type Held,
  type Shape,
  setup,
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

  it("is forgotten in the row of someone else it was copied to", async () => {
    const copied = { copied: true, copiedTo: "c-2" } as const;
    const adapter = open();
    const deploy = deployment();
    const first = await deploy(adapter, { fields: { email: "books", address: "contact" } });
    await first.order("c-2");
    await first.app.stop();
    const former = await deploy(adapter, { fields: { email: "books", address: null }, ...copied });
    await former.order();
    await former.pass();
    await former.app.stop();
    const live = await deploy(adapter, { ...both("contact"), ...copied });
    const addresses = async () =>
      (await (live.app.queries.copies as (payload: object) => Promise<readonly Copy[]>)({})).map(
        (copy) => copy.address ?? null,
      );
    await live.pass();
    await live.pass();
    expect(await live.asked()).toEqual(["books->contact"]);
    expect(await addresses()).toEqual(["the address", "the address"]);
    await live.app.forget("c-1");
    await live.pass();
    expect(await addresses()).toEqual(expect.arrayContaining([null, "the address"]));
  });

  it.each([
    ["tells the read models that copied it when a forgetting before kept it", true],
    ["tells them of none kept when no forgetting came before", false],
  ])("%s", async (_, forgotten) => {
    const adapter = open();
    const deploy = deployment();
    const exempt = "books" as const;
    const former = await deploy(adapter, { fields: { email: "books", address: null }, exempt });
    await former.order();
    if (forgotten) await former.app.forget("c-1");
    await former.app.stop();
    const live = await deploy(adapter, {
      fields: { email: "contact", address: "books" },
      upcast,
      exempt,
    });
    await live.pass();
    expect(await live.held()).toEqual({ email: "books", address: "books" });
    const { kept, marks } = clearSealedIn(
      await (await adapter.createStorage()).checkpointStore.list(),
    );
    expect([...marks.keys()]).toEqual(["customer.Ordered"]);
    expect([...kept.keys()]).toEqual(forgotten ? ["customer.Ordered"] : []);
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

describe("the same, beside others that change name or are read together, on SQLite (node:sqlite)", () => {
  const apart = (value: unknown): Held => ({
    street: value === null ? null : `${value}, street`,
    city: value === null ? null : `${value}, city`,
  });
  const started = async (from: Shape, to: Shape, logger?: Logger) => {
    const { adapter, copy, deploy } = setup(undefined, logger);
    const first = await deploy(adapter, from);
    await first.order();
    await first.app.stop();
    const before = copy("before");
    const live = await deploy(adapter, to);
    return { adapter, copy, deploy, before, live };
  };

  it.each(["forget", "retention"])(
    "still reads after a %s an event its upcasts would throw on",
    async (how) => {
      const { live } = await started(
        { fields: { email: "books", addr: null } },
        {
          fields: { email: "contact", street: "contact" },
          upcast: ({ addr, ...rest }) => ({ ...rest, street: `${(addr as string).toUpperCase()}` }),
        },
      );
      await live.pass();
      if (how === "forget") await live.app.forget("c-1");
      await live.pass(how === "forget" ? 1 : 31);
      expect(await live.exports("the email")).toBe(true);
      await live.order();
    },
  );

  it.each([
    ["before", { email: "contact", street: "offers", city: "contact" }, "email"],
    ["after", { email: "contact", street: "offers", city: "contact" }, "email"],
    ["before", { mail: "contact", street: "invoices", city: "contact" }, "mail"],
    ["after", { mail: "contact", street: "invoices", city: "contact" }, "mail"],
  ] as const)(
    "keeps the half of one a forgetting asked %s the walk does not reach, beside %o",
    async (when, fields, name) => {
      const { live } = await started(
        { fields: { email: "books", addr: null } },
        { fields, upcast: ({ email, addr }) => ({ [name]: email, ...apart(addr) }) },
      );
      if (when === "after") await live.pass(0.01);
      await live.forget("c-1", "contact");
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
      expect(await live.exports("the addr, city")).toBe(false);
      expect(await live.exports("the addr, street")).toBe(true);
    },
  );

  it("leaves a copy from before the walk with what the law kept in the database", async () => {
    const to: Shape = {
      fields: { address: "invoices", mobile: "contact" },
      upcast: ({ addr, phone }) => ({ address: addr, mobile: phone }),
    };
    const { live, deploy, before } = await started(
      { fields: { addr: "receipts", phone: null } },
      to,
    );
    await live.pass(0.01);
    await live.app.forget("c-1");
    await live.pass(0.01);
    await live.app.stop();
    const restored = await deploy(before, to);
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ address: "invoices", mobile: null });
  });

  it("forgets one stored under a name another value has now, though that one moved since", async () => {
    const upcast = ({ b, c }: Held): Held => ({ b: c, c: b });
    const { live, adapter, deploy } = await started(
      { fields: { b: null, c: "default" } },
      { fields: { c: "contact", b: "invoices" }, upcast },
    );
    await live.pass(0.01);
    await live.app.stop();
    const next = await deploy(adapter, { fields: { c: "contact", b: "books" }, upcast });
    await next.pass(0.01);
    await next.forget("c-1", "contact");
    await next.app.acceptPersonalDataChanges();
    await next.pass(0.01);
    expect(await next.exports("the b")).toBe(false);
  });

  it.each<readonly [string, Shape, Shape]>([
    [
      "was renamed",
      { fields: { mail: "books", phone: null } },
      {
        fields: { email: "contact", phone: "contact" },
        upcast: ({ mail, ...rest }) => ({ ...rest, email: mail }),
      },
    ],
    [
      "joined two",
      { fields: { a: "contact", b: "invoices", phone: null } },
      {
        fields: { a: "books", phone: "contact" },
        upcast: ({ a, b, ...rest }) => ({ ...rest, a: `${a}, ${b}` }),
      },
    ],
  ])("is forgotten in a copy from after the walk, beside a field that %s", async (_, from, to) => {
    const { live, deploy, copy, adapter } = await started(from, to);
    await live.pass(0.01);
    await live.app.stop();
    const backup = copy("after");
    const again = await deploy(adapter, to);
    await again.forget("c-1", "contact");
    await again.pass(0.01);
    await again.app.stop();
    const restored = await deploy(backup, to);
    await restored.pass(0.01);
    expect(await restored.exports("the phone")).toBe(false);
  });

  it("forgets one that shows only once the value that waits is forgotten", async () => {
    const { live } = await started(
      { fields: { nick: "contact", name: null } },
      { fields: { shown: "offers" }, upcast: ({ nick, name }) => ({ shown: nick ?? name }) },
    );
    await live.pass(0.01);
    await live.app.forget("c-1");
    await live.pass(0.01);
    expect(await live.exports("the name")).toBe(false);
  });

  it("is forgotten where the upcast passes its old name along too", async () => {
    const { live } = await started(
      { fields: { email: "books", addr: null } },
      {
        fields: { email: "contact", address: "contact" },
        upcast: (payload) => ({ ...payload, address: payload.addr }),
      },
    );
    await live.pass(0.01);
    await live.app.forget("c-1");
    await live.pass(0.01);
    expect(await live.exports("the addr")).toBe(false);
  });

  it.each<readonly [string, Shape, Shape]>([
    [
      "only a command's field moves",
      { fields: { email: "books", addr: null }, reminding: "books" },
      {
        fields: { email: "books", street: "offers", city: "contact" },
        reminding: "contact",
        upcast: ({ email, addr }) => ({ email, ...apart(addr) }),
      },
    ],
    [
      "others of the event are joined",
      { fields: { a: "receipts", b: "invoices", addr: null } },
      {
        fields: { a: "contact", street: "offers", city: "contact" },
        upcast: ({ a, b, addr }) => ({ a: `${a}, ${b}`, ...apart(addr) }),
      },
    ],
  ])("keeps the half of one a forgetting does not reach when %s", async (_, from, to) => {
    const { live } = await started(from, to);
    await live.pass(0.01);
    await live.forget("c-1", "contact");
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    expect(await live.exports("the addr, city")).toBe(false);
    expect(await live.exports("the addr, street")).toBe(true);
  });

  it.each<readonly [string, Category, Category]>([
    ["first", "contact", "offers"],
    ["last", "offers", "contact"],
  ])(
    "is sealed where the one kept the most of those it gives is, named %s",
    async (_, street, city) => {
      const logged: unknown[] = [];
      const { live } = await started(
        { fields: { email: "books", addr: null } },
        {
          fields: { email: "contact", street, city },
          upcast: ({ email, addr }) => ({ email, ...apart(addr) }),
        },
        {
          ...silentLogger,
          warn: (_, context) => logged.push(context),
          info: (_, context) => logged.push(context),
        },
      );
      await live.pass(0.01);
      expect(await live.held()).toEqual({ email: "books", addr: "contact" });
      expect(logged).toContainEqual(expect.objectContaining({ events: 1, discarded: 0 }));
      expect(logged).not.toContainEqual(expect.objectContaining({ eventId: expect.any(String) }));
    },
  );

  it("is sealed where a forgetting asked before the walk did not reach what it gives", async () => {
    const { live } = await started(
      { fields: { email: "books", addr: null } },
      {
        fields: { email: "contact", street: "offers", city: "contact" },
        upcast: ({ email, addr }) => ({ email, ...apart(addr) }),
      },
    );
    await live.forget("c-1", "contact");
    await live.pass(0.01);
    expect(await live.held()).toEqual({ email: "books", addr: "offers" });
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    expect(await live.exports("the addr, street")).toBe(true);
    expect(await live.exports("the addr, city")).toBe(false);
  });

  it("is kept by a copy where the database could only leave it in the clear", async () => {
    const upcast = ({ addr, ...rest }: Held): Held => ({
      ...rest,
      street: `${(addr as string).trim()}`,
    });
    const to = (street: Category): Shape => ({
      fields: { email: "contact", street },
      upcast,
    });
    const { live, adapter, deploy, before } = await started(
      { fields: { email: "books", addr: null } },
      to("offers"),
    );
    await live.pass(0.01);
    await live.forget("c-1", "offers");
    await live.pass(0.01);
    await live.app.stop();
    const next = await deploy(adapter, to("invoices"));
    await next.app.acceptPersonalDataChanges();
    await next.pass(0.01);
    expect(await next.exports("the addr")).toBe(true);
    await next.app.stop();
    const restored = await deploy(before, to("invoices"));
    await restored.pass(0.01);
    expect(await restored.exports("the addr")).toBe(true);
  });

  it("keeps what a value split with another gave once that other's name is dropped", async () => {
    const copied = ({ a }: Held): Held => ({ a, c: a });
    const split = ({ c, ...rest }: Held): Held => ({ ...rest, b: `${c}, b`, c: `${c}, c` });
    const renamed = ({ c, ...rest }: Held): Held => ({ ...rest, x: c });
    const { adapter, deploy, stopped } = setup();
    const deploys: readonly Shape[] = [
      { fields: { a: "census" } },
      { fields: { a: "receipts", c: "receipts" }, upcast: [copied] },
      { fields: { a: "census", c: "receipts" }, upcast: [copied] },
      { fields: { a: "census", b: "receipts", c: "census" }, upcast: [copied, split] },
    ];
    for (const [index, shape] of deploys.entries()) {
      if (index === 3) stopped(366);
      const { app, order, forget, pass } = await deploy(adapter, shape);
      if (index === 0) await order();
      await pass(index === 1 ? 32 : 8);
      if (index === 3) await forget("c-1", "offers");
      await app.stop();
    }
    const live = await deploy(adapter, {
      fields: { a: "census", b: "census", x: "offers" },
      upcast: [copied, split, renamed],
    });
    await live.app.acceptPersonalDataChanges();
    await live.pass(0.01);
    expect(await live.held()).toMatchObject({ a: "census", b: "census" });
  });

  it("leaves in the clear those alone the event does not read without, nor what gives a field nothing marks", async () => {
    const warned: (readonly [string, unknown])[] = [];
    const { live } = await started(
      { fields: { email: "books", phone: null, addr: null, city: null, note: null } },
      {
        fields: {
          email: "contact",
          mobile: "contact",
          street: "contact",
          town: "contact",
          known: null,
          note: null,
        },
        upcast: ({ email, phone, addr, city, note }) => {
          if (email === null && addr === null) throw new Error("neither");
          return {
            email,
            mobile: phone,
            street: addr,
            town: city,
            known: city === null ? "no" : "yes",
            note,
          };
        },
      },
      { ...silentLogger, warn: (message, context) => warned.push([message, context]) },
    );
    await live.pass(0.01);
    expect(warned).toContainEqual([
      expect.stringContaining("keeps in the clear"),
      { eventId: expect.any(String), fields: ["addr", "city"] },
    ]);
    await live.app.forget("c-1");
    await live.pass(0.01);
    expect(await live.exports("the phone")).toBe(false);
    expect(await live.exports("the addr")).toBe(true);
    expect(await live.exports("the city")).toBe(true);
  });
});
