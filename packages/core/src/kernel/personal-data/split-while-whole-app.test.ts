import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import {
  type Category,
  cleanups,
  deployment,
  type Held,
  ordersOf,
  type Shape,
  setup,
} from "./moves.test-support.ts";

// An upcast gives a field of its own what another held. Until the walk rewrites an event, both read
// the one value stored, which a retention or a forgetting may reach before.

const TICK = 0.01;

const ADAPTERS: readonly (readonly [string, () => Adapter])[] = [
  ["memory", memory],
  [
    "SQLite (node:sqlite)",
    () => {
      const { adapter, db } = createNodeSqliteAdapter();
      cleanups.push(() => db.close());
      return adapter;
    },
  ],
];

const repeated = (payload: Held): Held => ({ ...payload, billing: payload.address });

const split = (fields: Shape["fields"], more: Omit<Shape, "fields" | "upcast"> = {}): Shape => ({
  fields,
  upcast: repeated,
  ...more,
});

// The same of a command too, which waits as its event does.
const both = (fields: Shape["fields"]): Shape =>
  split(fields, { remindingOf: { fields, upcast: repeated } });

describe.each(ADAPTERS)("a field split in two, on %s", (_name, open) => {
  const opened = async (
    first: Shape["fields"],
    more: Omit<Shape, "fields"> = {},
    remindsIn?: "1s" | "10d" | "900d",
  ) => {
    const adapter = open();
    const deploy = deployment();
    const before = await deploy(adapter, {
      fields: first,
      ...(remindsIn !== undefined && { remindingOf: { fields: first } }),
      ...more,
    });
    await before.order();
    if (remindsIn !== undefined) {
      const { remindOf } = before.app.commands as unknown as Readonly<
        Record<string, (payload: object, options: object) => Promise<unknown>>
      >;
      const held = Object.keys(first).map((field) => [field, `the ${field}`]);
      await remindOf?.({ customerId: "c-1", ...Object.fromEntries(held) }, { delay: remindsIn });
    }
    await before.pass(TICK);
    await before.app.stop();
    return { adapter, deploy: (shape: Shape) => deploy(adapter, shape) };
  };
  const reads = async ({ app }: Awaited<ReturnType<ReturnType<typeof deployment>>>) => {
    const { events } = await app.exportPersonalData("c-1");
    return events.find(({ type }) => type === "Ordered")?.data;
  };

  it("outlives the days of the first while another move of its event waits", async () => {
    const { adapter, deploy } = await opened({ address: "contact", email: "invoices" });
    const live = await deploy(split({ address: "contact", email: "contact", billing: "invoices" }));
    await live.pass(TICK);
    await live.pass(31);
    expect(await reads(live)).toMatchObject({ billing: "the address" });
    expect(await live.asked()).toEqual(["invoices->contact"]);
    await live.app.acceptPersonalDataChanges();
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone", "gone", "invoices"]]);
    expect(await reads(live)).toEqual({ address: null, email: null, billing: "the address" });
  });

  it("ends as any other once no field keeps it", async () => {
    const { adapter, deploy } = await opened({ address: "offers", email: "invoices" });
    const live = await deploy(split({ address: "offers", email: "contact", billing: "contact" }));
    await live.pass(TICK);
    await live.pass(8);
    expect(await ordersOf(adapter)).toEqual([["contact", "invoices"]]);
    await live.pass(31);
    expect(await ordersOf(adapter)).toEqual([["gone", "invoices"]]);
  });

  it("outlives a forgetting of the first asked before the worker got to its event", async () => {
    const { adapter, deploy } = await opened({ address: "contact" });
    const live = await deploy(split({ address: "contact", billing: "invoices" }));
    await live.forget("c-1", "contact");
    expect(await reads(live)).toMatchObject({ billing: "the address" });
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([["gone", "invoices"]]);
    expect(await reads(live)).toEqual({ address: null, billing: "the address" });
  });

  it("goes on kept in the first past a forgetting, once the days of the other end", async () => {
    const { adapter, deploy } = await opened(
      { address: "invoices", email: "archive" },
      { exempt: "invoices" },
    );
    const live = await deploy(
      split({ address: "invoices", email: "contact", billing: "offers" }, { exempt: "invoices" }),
    );
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.pass(8);
    expect(await ordersOf(adapter)).toEqual([["invoices, kept", "archive"]]);
  });

  it("goes on kept in the first past a forgetting, its move accepted once the days of the other ended with no process running", async () => {
    const { adapter, deploy, stopped } = setup();
    const before = await deploy(adapter, { fields: { address: "archive" } });
    await before.order();
    await before.pass(TICK);
    await before.app.stop();
    const shape = split({ address: "invoices", billing: "offers" });
    const live = await deploy(adapter, shape);
    await live.pass(TICK);
    await live.forget("c-1", "archive");
    await live.app.stop();
    stopped(9);
    const next = await deploy(adapter, shape);
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    expect(await reads(next)).toEqual({ address: "the address", billing: null });
    expect(await ordersOf(adapter)).toEqual([["invoices, kept", "gone"]]);
  });

  it.each(["before", "after"] as const)(
    "goes on kept in the first past a forgetting and a rotation of the tenant's key, %s the days of the other end",
    async (when) => {
      const { adapter, deploy } = await opened({ address: "invoices" });
      const live = await deploy(split({ address: "contact", billing: "contact" }));
      await live.pass(TICK);
      await live.forget("c-1", "invoices");
      if (when === "before") await live.app.rotateTenantKey({ reseal: true });
      await live.pass(when === "before" ? 8 : 31);
      if (when === "after") await live.app.rotateTenantKey({ reseal: true });
      await live.pass(60);
      expect(await ordersOf(adapter)).toEqual([["invoices, kept"]]);
    },
  );

  it.each([
    ["", false],
    [", the tenant's key rotated meanwhile", true],
  ] as const)(
    "goes on in the other alone once its days ended, wherever a later deploy moves the first%s",
    async (_how, rotated) => {
      const { deploy } = await opened({ address: "receipts" });
      const live = await deploy(split({ address: "offers", billing: "invoices" }));
      await live.pass(TICK);
      await live.forget("c-1");
      if (rotated) await live.app.rotateTenantKey({ reseal: true });
      await live.pass(400);
      await live.pass(TICK);
      await live.app.stop();
      const next = await deploy(split({ address: "census", billing: "invoices" }));
      await next.app.acceptPersonalDataChanges();
      await next.pass(TICK);
      expect(await reads(next)).toEqual({ address: null, billing: "the address" });
    },
  );

  it("goes on in the one the law keeps for longer, once the days of the other end where both went", async () => {
    const { deploy } = await opened({ address: "receipts" });
    const live = await deploy(split({ address: "census", billing: "invoices" }));
    await live.pass(TICK);
    await live.forget("c-1", "receipts");
    await live.pass(400);
    await live.app.stop();
    const next = await deploy(split({ address: "books", billing: "contact" }));
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    await next.pass(60);
    expect(await reads(next)).toEqual({ address: "the address", billing: null });
  });

  it("goes on in both for an order whose own days have yet to end", async () => {
    const { deploy } = await opened({ address: "receipts" });
    const live = await deploy(split({ address: "offers", billing: "invoices" }));
    await live.pass(TICK);
    await live.forget("c-1");
    await live.pass(30);
    // Left whole by an instance of the code before, which has yet to stop.
    await live.app.stop();
    const former = await deploy({ fields: { address: "receipts" } });
    await former.order();
    await former.pass(TICK);
    await former.app.stop();
    const again = await deploy(split({ address: "offers", billing: "invoices" }));
    await again.pass(TICK);
    await again.forget("c-1");
    await again.pass(340);
    await again.pass(TICK);
    await again.app.stop();
    const next = await deploy(split({ address: "census", billing: "invoices" }));
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    const { events } = await next.app.exportPersonalData("c-1");
    expect(events.filter(({ type }) => type === "Ordered").map(({ data }) => data)).toEqual([
      { address: null, billing: "the address" },
      { address: "the address", billing: "the address" },
    ]);
  });

  it("goes on in one no forgetting kept, once the days of what an earlier one did end", async () => {
    const { deploy } = await opened({ address: "invoices", email: "receipts" });
    const live = await deploy({ fields: { address: "invoices", email: "receipts" } });
    await live.forget("c-1");
    await live.pass(300);
    await live.order();
    await live.pass(TICK);
    await live.app.stop();
    const next = await deploy(
      split({ address: "invoices", email: "contact", billing: "receipts" }),
    );
    await next.pass(70);
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    const { events } = await next.app.exportPersonalData("c-1");
    expect(events.filter(({ type }) => type === "Ordered").at(-1)?.data).toMatchObject({
      address: "the address",
      billing: "the address",
    });
  });

  it.each([
    ["goes on kept where a move took the first in time", 180, "the address"],
    ["ends in the first where its days were over before a move took it", 400, null],
  ] as const)("%s, wherever a later one does", async (_how, days, address) => {
    const { adapter, deploy, stopped } = setup();
    const before = await deploy(adapter, { fields: { address: "receipts", email: "invoices" } });
    await before.order();
    await before.pass(TICK);
    await before.app.stop();
    const others = { email: "contact", billing: "invoices" } as const;
    const live = await deploy(adapter, split({ address: "receipts", ...others }));
    await live.pass(TICK);
    await live.forget("c-1");
    await live.app.stop();
    stopped(days);
    const moved = await deploy(adapter, split({ address: "books", ...others }));
    await moved.pass(TICK);
    await moved.pass(215);
    await moved.app.stop();
    const next = await deploy(adapter, split({ address: "census", ...others }));
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    expect(await reads(next)).toMatchObject({ address, billing: "the address" });
  });

  it("ends once the days of both fields are over, kept past a forgetting", async () => {
    const { adapter, deploy } = await opened({ address: "invoices" });
    const live = await deploy(split({ address: "receipts", billing: "census" }));
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.pass(6 * 366 + 1);
    expect(await ordersOf(adapter)).toEqual([["gone"]]);
    expect(await live.app.nextDueAt()).toBeNull();
  });

  it("goes back to where the law keeps it for the first, whose move waits, once the other ends", async () => {
    const { adapter, deploy } = await opened({ address: "invoices" });
    const live = await deploy(split({ address: "offers", billing: "offers" }));
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.pass(8);
    expect(await ordersOf(adapter)).toEqual([["invoices, kept"]]);
    expect(await reads(live)).toMatchObject({ address: "the address" });
  });

  it("stays there though another field of the event is redacted meanwhile", async () => {
    const { adapter, deploy } = await opened({ address: "invoices", email: "contact" });
    const live = await deploy(split({ address: "offers", email: "contact", billing: "offers" }));
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.redact("email");
    await live.pass(TICK);
    await live.pass(8);
    expect(await ordersOf(adapter)).toEqual([["invoices, kept", "gone"]]);
    expect(await reads(live)).toMatchObject({ address: "the address" });
  });

  it("goes back there in the state of a process too", async () => {
    const { deploy } = await opened(
      { email: "contact" },
      { notingOf: { fields: { address: "invoices" } } },
    );
    const live = await deploy({
      fields: { email: "contact" },
      notingOf: { fields: { address: "offers", billing: "offers" }, upcast: repeated },
    });
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.pass(TICK);
    await live.pass(8);
    expect(await live.exports("the addr")).toBe(true);
    expect(await live.asked()).toEqual(["invoices->offers"]);
  });

  it("goes on in the default category while a restriction holds the app's retention", async () => {
    const { deploy } = await opened(
      { address: "receipts", email: "archive" },
      { appRetention: "30d" },
    );
    const live = await deploy(
      split({ address: "receipts", email: "contact", billing: "default" }, { appRetention: "30d" }),
    );
    await live.pass(TICK);
    await live.app.restrict("c-1", { ground: "legal-claims", categories: ["offers"] as never });
    await live.pass(367);
    expect(await reads(live)).toMatchObject({ billing: "the address" });
  });

  it("goes back there from where a third field waits to go", async () => {
    const { adapter, deploy } = await opened({ address: "invoices", email: "archive" });
    const live = await deploy(split({ address: "offers", email: "offers", billing: "contact" }));
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.pass(32);
    expect(await ordersOf(adapter)).toEqual([["invoices, kept", "archive"]]);
  });

  it("stays whole while the law keeps it for the first, though newer code walks again", async () => {
    const { deploy } = await opened({ address: "invoices", email: "contact" });
    const live = await deploy(split({ address: "offers", email: "contact", billing: "offers" }));
    await live.pass(TICK);
    await live.forget("c-1", "invoices");
    await live.app.stop();
    const next = await deploy(split({ address: "offers", email: "books", billing: "offers" }));
    await next.pass(TICK);
    expect(await reads(next)).toMatchObject({ address: "the address", billing: "the address" });
    await next.pass(8);
    expect(await reads(next)).toMatchObject({ address: "the address" });
  });

  it("is kept by the law of the second once the first ended before the forgetting", async () => {
    const { adapter, deploy } = await opened({ address: "receipts" });
    const live = await deploy(split({ address: "offers", billing: "archive" }));
    await live.pass(TICK);
    await live.pass(366);
    await live.app.forget("c-1");
    await live.pass(1);
    expect(await ordersOf(adapter)).toEqual([["archive, kept"]]);
    expect(await reads(live)).toMatchObject({ billing: "the address" });
  });

  it("stays past the days of one key in a category that has none of the person's", async () => {
    const { adapter, deploy } = await opened({ address: "receipts", email: "invoices" });
    const live = await deploy(
      split({ address: "receipts", email: "contact", billing: "archive" }, { exempt: "receipts" }),
    );
    await live.pass(TICK);
    await live.pass(366);
    expect(await ordersOf(adapter)).toEqual([["archive", "invoices"]]);
  });

  it.each([
    ["before the worker got to its event", { address: "census", billing: "receipts" }, false],
    ["while the first waits", { address: "contact", billing: "receipts" }, true],
  ] as const)(
    "outlives an objection that ends the public task of the first, %s",
    async (_when, fields, waits) => {
      const { adapter, deploy } = await opened({ address: "census" }, {}, "900d");
      const live = await deploy(both(fields));
      if (waits) await live.pass(TICK);
      await live.app.forget("c-1", { objection: true });
      await live.pass(TICK);
      if (waits) await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      expect(await reads(live)).toEqual({ address: null, billing: "the address" });
      expect(await ordersOf(adapter)).toEqual([["gone", "receipts, kept"]]);
      await live.pass(400);
      expect(await ordersOf(adapter)).toEqual([["gone", "gone"]]);
    },
  );

  it.each([
    ["of the category the first waits in", ["receipts"], "invoices"],
    ["of the whole person", [], "invoices, kept"],
  ] as const)(
    "outlives a forgetting %s, asked once the days of that one ended with no process running",
    async (_what, asked, after) => {
      const { adapter, deploy, stopped } = setup();
      const before = await deploy(adapter, { fields: { address: "receipts" } });
      await before.order();
      await before.pass(TICK);
      await before.app.stop();
      const live = await deploy(adapter, split({ address: "offers", billing: "invoices" }));
      await live.pass(TICK);
      stopped(366);
      await live.forget("c-1", ...asked);
      await live.pass(TICK);
      await live.app.acceptPersonalDataChanges();
      await live.pass(TICK);
      // One whose key is gone is sealed anew as nothing, which no category tells.
      expect(await reads(live)).toEqual({ address: null, billing: "the address" });
      expect(await ordersOf(adapter)).toEqual([["gone", after]]);
    },
  );

  it.each<
    readonly [
      how: string,
      first: Shape["fields"][string],
      meanwhile: readonly Category[],
      forgotten: readonly Category[] | null,
    ]
  >([
    ["", "contact", [], null],
    [", through another", "contact", ["offers"], null],
    [", through another, and a forgetting of that one's", "contact", ["offers"], ["contact"]],
    [" and a forgetting of its own", "contact", [], ["invoices"]],
    [" and a forgetting of the person", "contact", [], []],
    [" and a forgetting of the person, idle for as long", "default", [], []],
  ])(
    "outlives the days of the first, which a later deploy moves to its own category once they are over%s",
    async (_how, first, meanwhile, forgotten) => {
      const { adapter, deploy, stopped } = setup();
      // Idle for as long, the app forgets all of the person it keeps in no category.
      const more = first === "default" ? ({ appRetention: "30d" } as const) : {};
      const before = await deploy(adapter, {
        fields: { address: first, email: "archive" },
        ...more,
      });
      // Its code runs on beside what is deployed since, so no event is rewritten meanwhile. It would
      // forget one idle for as long by itself, knowing nothing of the other field.
      const beside = first !== "default";
      if (beside) before.app.start();
      await before.order();
      await before.pass(TICK);
      if (!beside) await before.app.stop();
      let live = await deploy(
        adapter,
        split({ address: first as Category, email: "contact", billing: "invoices" }, more),
      );
      await live.pass(TICK);
      for (const address of meanwhile) {
        live = await deploy(
          adapter,
          split({ address, email: "contact", billing: "invoices" }, more),
        );
        await live.pass(TICK);
      }
      if (!beside) await live.app.stop();
      stopped(32);
      const next = await deploy(
        adapter,
        split({ address: "invoices", email: "contact", billing: "invoices" }, more),
      );
      await next.app.acceptPersonalDataChanges();
      if (forgotten !== null) await next.forget("c-1", ...forgotten);
      await next.pass(TICK);
      await before.app.stop();
      await next.pass(TICK);
      expect(await reads(next)).toMatchObject({ address: null, billing: "the address" });
    },
  );

  it("ends for that one alone in each of the person's events, and takes no other value of them along", async () => {
    const { adapter, deploy, stopped } = setup();
    const before = await deploy(adapter, { fields: { address: "contact", email: "invoices" } });
    before.app.start();
    await before.order();
    await before.order();
    await before.pass(TICK);
    const live = await deploy(
      adapter,
      split({ address: "contact", email: "contact", billing: "invoices" }),
    );
    await live.pass(TICK);
    stopped(32);
    const next = await deploy(adapter, {
      fields: { address: "invoices", email: "contact", billing: "invoices", home: "archive" },
      upcast: [repeated, (payload) => ({ ...payload, home: payload.email })],
    });
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    await before.app.stop();
    await next.pass(TICK);
    const { events } = await next.app.exportPersonalData("c-1");
    const orders = events.filter(({ type }) => type === "Ordered").map(({ data }) => data);
    const left = { address: null, billing: "the address", home: "the email" };
    expect(orders).toEqual([expect.objectContaining(left), expect.objectContaining(left)]);
  });

  it("outlives where the first went with it, once a forgetting ended that one and the next reaches it", async () => {
    const { deploy } = await opened({ address: "contact", email: "archive" });
    const live = await deploy(split({ address: "contact", email: "contact", billing: "offers" }));
    await live.pass(TICK);
    await live.forget("c-1", "contact");
    await live.app.stop();
    const next = await deploy(split({ address: "archive", email: "contact", billing: "archive" }));
    await next.forget("c-1", "offers");
    await next.pass(TICK);
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    expect(await reads(next)).toMatchObject({ address: null, billing: "the address" });
  });

  it("outlives a forgetting of a category the first moved to before the split", async () => {
    const { adapter, deploy } = await opened({ address: "offers" });
    const moved = await deploy({ fields: { address: "contact" } });
    await moved.pass(TICK);
    // Written since, under the key the move sealed the first in.
    await moved.order();
    await moved.forget("c-1", "offers");
    await moved.app.stop();
    const live = await deploy(split({ address: "contact", billing: "offers" }));
    await live.forget("c-1", "contact");
    expect(await reads(live)).toMatchObject({ billing: "the address" });
    await live.pass(TICK);
    expect(await ordersOf(adapter)).toEqual([
      ["gone", "offers"],
      ["gone", "offers"],
    ]);
  });

  it.each([
    ["ended", "offers", "archive", ["gone", "archive", "gone"]],
    ["kept", "receipts", "offers", ["gone", "offers", "receipts, kept"]],
  ] as const)(
    "outlives a forgetting of the first after one that %s a third field of the same value",
    async (_did, third, own, after) => {
      const { adapter, deploy } = await opened({ address: "books" });
      const moved = await deploy({ fields: { address: "contact" } });
      await moved.app.acceptPersonalDataChanges();
      await moved.pass(TICK);
      await moved.order();
      await moved.app.stop();
      const live = await deploy({
        fields: { address: "contact", home: own, billing: third },
        upcast: ({ address }) => ({ address, home: address, billing: address }),
      });
      await live.forget("c-1", third);
      await live.forget("c-1", "contact");
      await live.pass(TICK);
      expect(await ordersOf(adapter)).toEqual([after, after]);
    },
  );

  it.each([
    ["the first", "contact", { address: "offers" }, { address: null, billing: "the address" }],
    [
      "the first, to where the second is,",
      "contact",
      { address: "invoices" },
      { address: null, billing: "the address" },
    ],
    ["the second", "offers", { billing: "archive" }, { address: "the address", billing: null }],
    [
      "the second, to where the first is,",
      "offers",
      { billing: "contact" },
      { address: "the address", billing: null },
    ],
  ] as const)(
    "stays forgotten in %s once that one moves, in an event and a command that waited",
    async (_which, forgotten, moves, left) => {
      const { deploy } = await opened({ address: "contact", email: "books" }, {}, "900d");
      const billing = forgotten === "offers" ? "offers" : "invoices";
      const fields = { address: "contact", email: "contact", billing } as const;
      const live = await deploy(both(fields));
      await live.pass(TICK);
      await live.forget("c-1", forgotten);
      await live.app.stop();
      const next = await deploy(both({ ...fields, ...moves }));
      await next.app.acceptPersonalDataChanges();
      await next.pass(TICK);
      expect(await reads(next)).toMatchObject(left);
      const { scheduledCommands } = await next.app.exportPersonalData("c-1");
      expect(scheduledCommands[0]?.data).toMatchObject(left);
    },
  );

  it("stays forgotten in a command that failed after the forgetting", async () => {
    const { deploy } = await opened({ address: "contact", email: "books" }, {}, "10d");
    const fields = { address: "contact", email: "contact", billing: "offers" } as const;
    const live = await deploy(both(fields));
    await live.pass(TICK);
    await live.forget("c-1", "offers");
    await live.pass(11);
    for (let retried = 0; retried < 5; retried += 1) await live.pass(1);
    await live.app.stop();
    const next = await deploy(both({ ...fields, billing: "archive" }));
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    const { deadLetters } = await next.app.exportPersonalData("c-1");
    expect(deadLetters[0]?.data).toMatchObject({ address: "the address", billing: null });
  });

  it("stays forgotten though it went by a name nobody deployed", async () => {
    const { deploy } = await opened({ address: "contact", email: "books" });
    const through = (fields: Shape["fields"]): Shape => ({
      fields,
      upcast: [
        (payload) => ({ ...payload, home: payload.address }),
        ({ home, ...payload }) => ({ ...payload, billing: home }),
      ],
    });
    const fields = { address: "contact", email: "contact", billing: "offers" } as const;
    const live = await deploy(through(fields));
    await live.pass(TICK);
    await live.forget("c-1", "offers");
    await live.app.stop();
    const next = await deploy(through({ ...fields, billing: "archive" }));
    await next.app.acceptPersonalDataChanges();
    await next.pass(TICK);
    expect(await reads(next)).toMatchObject({ address: "the address", billing: null });
  });

  it.each([
    ["scheduled", "900d", "scheduledCommands"],
    ["in a dead letter", "1s", "deadLetters"],
  ] as const)("outlives them in a command %s too", async (_where, delay, held) => {
    const { deploy } = await opened({ address: "contact", email: "invoices" }, {}, delay);
    const live = await deploy(both({ address: "contact", email: "contact", billing: "invoices" }));
    await live.pass(TICK);
    await live.pass(31);
    const [command] = (await live.app.exportPersonalData("c-1"))[held];
    expect(command?.data).toMatchObject({ billing: "the address" });
  });
});

describe("a field split in three in a restored copy", () => {
  it.each(["before", "after"] as const)(
    "outlives a forgetting of the first after one of another, taken %s the split",
    async (taken) => {
      const { adapter, copy, deploy } = setup();
      const before = await deploy(adapter, {
        fields: { address: "contact", email: "invoices" },
      });
      await before.order();
      await before.pass(TICK);
      await before.app.stop();
      const shape: Shape = {
        fields: { address: "contact", email: "contact", home: "offers", billing: "census" },
        upcast: (payload) => ({ ...payload, home: payload.address, billing: payload.address }),
      };
      let restored = copy();
      const live = await deploy(adapter, shape);
      await live.pass(TICK);
      await live.app.stop();
      if (taken === "after") restored = copy("after");
      const back = await deploy(restored, shape);
      await back.pass(TICK);
      await back.app.forget("c-1", { categories: ["census" as never], objection: true });
      await back.forget("c-1", "contact");
      await back.app.acceptPersonalDataChanges();
      await back.pass(TICK);
      const { events } = await back.app.exportPersonalData("c-1");
      expect(events.find(({ type }) => type === "Ordered")?.data).toMatchObject({
        address: null,
        home: "the address",
        billing: null,
      });
    },
  );
});
