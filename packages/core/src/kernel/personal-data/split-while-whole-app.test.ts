import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import { cleanups, deployment, type Held, ordersOf, type Shape } from "./moves.test-support.ts";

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

describe.each(ADAPTERS)("a field split in two, on %s", (_name, open) => {
  const opened = async (first: Shape["fields"], more: Omit<Shape, "fields"> = {}) => {
    const adapter = open();
    const deploy = deployment();
    const before = await deploy(adapter, { fields: first, ...more });
    await before.order();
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
    ["scheduled", "900d", "scheduledCommands"],
    ["in a dead letter", "1s", "deadLetters"],
  ] as const)("outlives them in a command %s too", async (_where, delay, held) => {
    const adapter = open();
    const deploy = deployment();
    const reminding = (remindingOf: Pick<Shape, "fields" | "upcast">): Shape => ({
      fields: { note: "archive" },
      remindingOf,
    });
    const before = await deploy(
      adapter,
      reminding({ fields: { address: "contact", email: "invoices" } }),
    );
    await before.order();
    const { remindOf } = before.app.commands as unknown as Readonly<
      Record<string, (payload: object, options: object) => Promise<unknown>>
    >;
    await remindOf?.({ customerId: "c-1", address: "the address", email: "the email" }, { delay });
    await before.pass(TICK);
    await before.app.stop();
    const live = await deploy(
      adapter,
      reminding({
        fields: { address: "contact", email: "contact", billing: "invoices" },
        upcast: repeated,
      }),
    );
    await live.pass(TICK);
    await live.pass(31);
    const [command] = (await live.app.exportPersonalData("c-1"))[held];
    expect(command?.data).toMatchObject({ billing: "the address" });
  });
});
