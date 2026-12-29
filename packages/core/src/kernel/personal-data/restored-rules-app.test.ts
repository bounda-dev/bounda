import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { createTestKeys } from "../../testing/index.ts";
import {
  type Category,
  DAY,
  deployment,
  files,
  ordersOf,
  runningClock,
  type Shape,
  setup,
} from "./moves.test-support.ts";

// A copy taken once the person ordered, restored after the rest of the history under the last
// declaration, holds and asks what the database does: what was destroyed was by the rules of then.

type Deployed = Awaited<ReturnType<ReturnType<typeof setup>["deploy"]>>;

interface Step {
  readonly deploy?: Shape;
  readonly run?: (live: Deployed) => Promise<unknown>;
  // Days that pass with the app running, a moment when left out, or with none.
  readonly days?: number;
  readonly stopped?: number;
}

interface History {
  readonly name: string;
  readonly first: Shape;
  readonly steps: readonly Step[];
  readonly last: Shape;
  readonly left: string;
}

const inCategory = (category: Category, more: Partial<Shape> = {}): Shape => ({
  fields: { address: category },
  ...more,
});
// `category` declared as `other`, which an obligation of law keeps through a request.
const kept = (category: Category, other: Category = category): Partial<Shape> => ({
  as: { [category]: other },
  exempt: category,
});
const idle = (appRetention?: "30d" | "10y"): Shape => ({
  fields: { address: "default" },
  ...(appRetention === undefined ? {} : { appRetention }),
});

const forget: Step = { run: (live) => live.app.forget("c-1") };
const objected: Step = { run: (live) => live.app.forget("c-1", { objection: true }) };
const accept: Step = { run: (live) => live.app.acceptPersonalDataChanges() };

const HISTORIES: readonly History[] = [
  {
    name: "a forgetting destroyed, though the law keeps its category since",
    first: inCategory("contact"),
    steps: [forget],
    last: inCategory("contact", kept("contact", "invoices")),
    left: "gone",
  },
  {
    name: "a retention ended, though it is longer since",
    first: inCategory("contact"),
    steps: [{ days: 31 }],
    last: inCategory("contact", { as: { contact: "archive" } }),
    left: "gone",
  },
  {
    name: "the app's retention ended, though it is longer since",
    first: idle("30d"),
    steps: [{ days: 31 }],
    last: idle("10y"),
    left: "gone",
  },
  {
    name: "the app's retention ended, though it has none since",
    first: idle("30d"),
    steps: [{ days: 31 }],
    last: idle(),
    left: "gone",
  },
  {
    name: "a forgetting kept until a change was accepted, though the law keeps it again",
    first: inCategory("contact", kept("contact", "invoices")),
    steps: [forget, { deploy: inCategory("contact") }, accept, { days: 1 }],
    last: inCategory("contact", kept("contact", "invoices")),
    left: "gone",
  },
  {
    name: "a forgetting kept until its days were over, though they are more since",
    first: inCategory("receipts", kept("receipts")),
    steps: [forget, { days: 400 }],
    last: inCategory("receipts", kept("receipts", "archive")),
    left: "gone",
  },
  {
    name: "a forgetting destroyed past its days with nobody there to end it, though they are more since",
    first: inCategory("receipts", kept("receipts")),
    steps: [{ stopped: 400 }, forget],
    last: inCategory("receipts", kept("receipts", "archive")),
    left: "gone",
  },
  {
    name: "the app's retention destroyed past the days its law kept it, though they are more since",
    first: inCategory("receipts", { ...kept("receipts"), appRetention: "30d" }),
    steps: [
      { stopped: 400 },
      { deploy: inCategory("receipts", { ...kept("receipts"), appRetention: "30d" }) },
    ],
    last: inCategory("receipts", { ...kept("receipts", "archive"), appRetention: "30d" }),
    left: "gone",
  },
  {
    name: "its days ended before it moved, though they are more since",
    first: inCategory("receipts"),
    steps: [{ days: 400 }, { deploy: inCategory("books") }],
    last: inCategory("books", { as: { receipts: "archive" } }),
    left: "gone",
  },
  {
    name: "its move ended past its days, though they are more since",
    first: inCategory("receipts"),
    steps: [{ stopped: 400 }, { deploy: inCategory("books") }],
    last: inCategory("books", { as: { receipts: "archive" } }),
    left: "gone",
  },
  {
    name: "its move ended of what a forgetting kept, though its days are more since",
    first: inCategory("receipts", kept("receipts")),
    steps: [forget, { stopped: 400 }, { deploy: inCategory("books") }],
    last: inCategory("books", kept("receipts", "archive")),
    left: "gone",
  },
  {
    name: "an objection destroyed, though its basis keeps it through one since",
    first: inCategory("census", kept("census")),
    steps: [objected],
    last: inCategory("census", kept("census", "invoices")),
    left: "gone",
  },
  {
    name: "an objection destroyed of what a forgetting kept, though its basis keeps it through one since",
    first: inCategory("census", kept("census")),
    steps: [forget, { days: 1 }, objected],
    last: inCategory("census", kept("census", "invoices")),
    left: "gone",
  },
  {
    name: "a forgetting destroyed two rules ago",
    first: inCategory("contact"),
    steps: [
      forget,
      { deploy: inCategory("contact", kept("contact", "invoices")) },
      { deploy: inCategory("contact") },
      accept,
      { days: 1 },
    ],
    last: inCategory("contact", kept("contact", "archive")),
    left: "gone",
  },
  {
    name: "a forgetting kept by a rule the copy never had",
    first: inCategory("contact"),
    steps: [{ deploy: inCategory("contact", kept("contact", "receipts")) }, forget, { days: 5 }],
    last: inCategory("contact", kept("contact", "archive")),
    left: "contact, kept",
  },
  {
    name: "a forgetting kept, though the law no longer does and nobody accepted that yet",
    first: inCategory("invoices", kept("invoices")),
    steps: [forget],
    last: inCategory("invoices"),
    left: "invoices, kept",
  },
  ...[1, 10, 366].flatMap((gap) =>
    [true, false].map(
      (forgotten): History => ({
        // Vitest cuts a long title short, so what tells them apart goes first.
        name: forgotten
          ? `(${gap}d) the move back destroyed of what was kept`
          : `(${gap}d) its days or an objection ended, the field back`,
        first: inCategory("contact"),
        steps: [
          { days: 6 },
          { deploy: inCategory("census") },
          ...(forgotten ? [forget] : []),
          { days: gap },
          { deploy: inCategory("contact") },
          accept,
          objected,
          { days: 1 },
        ],
        last: inCategory("census"),
        left: "gone",
      }),
    ),
  ),
  {
    name: "a retention left to someone active",
    first: inCategory("contact"),
    steps: [{ days: 20 }, { run: (live) => live.order() }, { days: 20 }],
    last: inCategory("contact", { as: { contact: "archive" } }),
    left: "contact",
  },
];

it.each(HISTORIES)("holds in a copy restored what $name", async ({ first, steps, last, left }) => {
  const { adapter, copy, deploy, stopped } = setup();
  let live = await deploy(adapter, first);
  await live.order();
  await live.pass(0.01);
  const before = copy();
  for (const { deploy: shape, run, days = 0.01, stopped: still } of steps) {
    if (shape !== undefined) {
      await live.app.stop();
      live = await deploy(adapter, shape);
    }
    await run?.(live);
    if (still === undefined) await live.pass(days);
    else stopped(still);
  }
  await live.app.stop();
  const seen = async (database: Adapter) => {
    const deployed = await deploy(database, last);
    await deployed.pass(0.01);
    const [ordered] = await ordersOf(database);
    const held = { ordered, asks: await deployed.asked() };
    await deployed.app.stop();
    return held;
  };
  const there = await seen(adapter);
  expect(there.ordered).toEqual([left]);
  expect(await seen(before)).toEqual(there);
});

// The second order is in the copy before any pass recorded it, and the retention ends the address
// of both before its field moves.
it("ends in a copy restored what its retention had ended before the field moved, to keep more", async () => {
  const { adapter, copy, deploy, stopped } = setup();
  const fields = (total: Category, address: Category): Shape => ({ fields: { total, address } });
  let live = await deploy(adapter, fields("receipts", "offers"));
  await live.order();
  await live.pass(0.01);
  await live.order();
  const before = copy();
  await live.app.stop();
  stopped(9);
  live = await deploy(adapter, fields("receipts", "offers"));
  await live.pass(0.01);
  await live.app.stop();
  stopped(400);
  const last = fields("census", "census");
  const seen = async (database: Adapter) => {
    const deployed = await deploy(database, last);
    await deployed.app.acceptPersonalDataChanges();
    await deployed.pass(0.01);
    const orders = await ordersOf(database);
    await deployed.app.stop();
    return orders;
  };
  const there = await seen(adapter);
  expect(there).toEqual([
    ["census", "gone"],
    ["census", "gone"],
  ]);
  expect(await seen(before)).toEqual(there);
});

// The code that keeps the field longer is one the database had not run when the copy was taken back,
// so each is started with it on a ledger of its own.
it.each([8, 40])(
  "keeps in a copy restored what its database moved in time, %i days stopped before the next code",
  async (days) => {
    const seen = async (on: "the database" | "the copy") => {
      const { adapter, copy, deploy, stopped } = setup();
      let live = await deploy(adapter, inCategory("offers"));
      await live.order();
      await live.pass(0.01);
      const before = copy();
      await live.app.stop();
      live = await deploy(adapter, inCategory("census"));
      await live.pass(0.01);
      await live.app.stop();
      stopped(days);
      const database = on === "the copy" ? before : adapter;
      const deployed = await deploy(database, inCategory("archive"));
      await deployed.pass(0.01);
      const held = { orders: await ordersOf(database), asks: await deployed.asked() };
      await deployed.pass(40);
      return { ...held, later: await ordersOf(database) };
    };
    const there = await seen("the database");
    expect(there).toEqual({ orders: [["archive"]], asks: [], later: [["archive"]] });
    expect(await seen("the copy")).toEqual(there);
  },
);

describe("what a forgetting did, though the rules of then cannot tell it", () => {
  const short = inCategory("contact");
  const long = inCategory("contact", kept("contact", "invoices"));
  // A ledger whose calls a test holds, or fails.
  const ledgerOf = (over: (ledger: ForgetLedger) => Partial<ForgetLedger>): Adapter => {
    const adapter = memory();
    return {
      ...adapter,
      createForgetLedger: async (args) => {
        const ledger = await adapter.createForgetLedger(args);
        return { ...ledger, ...over(ledger) };
      },
    };
  };
  const ordered = async (ledger: Adapter = memory(), first: Shape = short) => {
    const { adapter, copy } = files();
    const clock = runningClock();
    const keys = createTestKeys();
    const deploy = deployment(ledger, clock, keys);
    const live = await deploy(adapter, first);
    await live.order();
    await live.pass(0.01);
    return { adapter, before: copy(), clock, keys, deploy, live };
  };
  const left = async (deploy: ReturnType<typeof deployment>, database: Adapter, last: Shape) => {
    const deployed = await deploy(database, last);
    await deployed.pass(0.01);
    const held = await ordersOf(database);
    await deployed.app.stop();
    return held;
  };

  it("keeps what one instance kept by the rule another took a moment ahead of its clock", async () => {
    const ledger = memory();
    const { adapter, before, clock, keys, deploy, live } = await ordered(ledger);
    await live.app.stop();
    const ahead = runningClock();
    ahead.set(new Date(clock.now().getTime() + 5000));
    const other = await deployment(ledger, ahead, keys)(adapter, long);
    const one = await deploy(adapter, long);
    await one.app.forget("c-1");
    await other.app.stop();
    await one.app.stop();
    clock.set(new Date(clock.now().getTime() + DAY));
    expect(await left(deploy, adapter, long)).toEqual([["contact, kept"]]);
    expect(await left(deploy, before, long)).toEqual([["contact, kept"]]);
  });

  it("keeps what a forgetting kept by a rule taken once it was written", async () => {
    let meanwhile: (() => Promise<unknown>) | undefined;
    const ledger = ledgerOf(({ append }) => ({
      append: async (...args) => {
        await append(...args);
        const happens = meanwhile;
        meanwhile = undefined;
        await happens?.();
      },
    }));
    const { adapter, before, deploy, live } = await ordered(ledger);
    meanwhile = async () => (await deploy(adapter, long)).app.stop();
    await live.app.forget("c-1");
    await live.app.stop();
    expect(await left(deploy, adapter, long)).toEqual([["contact, kept"]]);
    expect(await left(deploy, before, long)).toEqual([["contact, kept"]]);
  });

  it.each(["a request", "the app's retention"])(
    "keeps what %s kept by a rule the ledger did not take",
    async (by) => {
      let down = false;
      const ledger = ledgerOf(({ raiseMark }) => ({
        raiseMark: (name, mark) =>
          down && name.startsWith("personal-data:declaration")
            ? Promise.reject(new Error("the ledger is down"))
            : raiseMark(name, mark),
      }));
      const more: Partial<Shape> = by === "a request" ? {} : { appRetention: "30d" };
      const { adapter, before, deploy, live } = await ordered(ledger, { ...short, ...more });
      await live.app.stop();
      down = true;
      const last: Shape = { ...long, ...more };
      const later = await deploy(adapter, last);
      await later.pass(5);
      if (by === "a request") await later.app.forget("c-1");
      else await later.pass(31);
      await later.app.stop();
      down = false;
      // The database is lost before its next start.
      expect(await ordersOf(adapter)).toEqual([["contact, kept"]]);
      expect(await left(deploy, before, last)).toEqual([["contact, kept"]]);
    },
  );

  it("does again what a forgetting applied by hand did, and says so in the ledger that records it", async () => {
    const ledger = memory();
    const { before, deploy, live } = await ordered(ledger);
    await live.app.forget("c-1");
    await live.app.stop();
    const read = async (from: Adapter) =>
      (await from.createForgetLedger({ tenant: "default" })).read({ limit: 10 });
    const other = memory();
    const restored = await deploy(before, long, other);
    await restored.app.forgetAgain(await read(ledger));
    expect(await ordersOf(before)).toEqual([["gone"]]);
    await restored.app.stop();
    const entries = await read(other);
    expect(entries.length).toBeGreaterThan(0);
    for (const { outcome } of entries) expect(outcome?.forgotten).toContain("contact");
  });

  it("keeps by the rule of now what a forgetting that never committed did not destroy", async () => {
    let down = false;
    const { adapter, deploy, live } = await ordered();
    await live.app.stop();
    const failing: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            down ? Promise.reject(new Error("the process stopped")) : opened.transact(work),
        };
      },
    };
    const stopping = await deploy(failing, short);
    down = true;
    await expect(stopping.app.forget("c-1")).rejects.toThrow("the process stopped");
    await stopping.app.stop();
    expect(await left(deploy, adapter, long)).toEqual([["contact, kept"]]);
  });
});
