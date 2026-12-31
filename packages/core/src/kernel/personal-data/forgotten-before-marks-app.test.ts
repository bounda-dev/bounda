import { describe, expect, it } from "vitest";
import { type Category, type Held, ordersOf, type Shape, setup } from "./moves.test-support.ts";

// A category forgotten by its name before any field of what the person did was marked in it, in the
// database and in a copy restored from before the forgetting.

interface Case {
  readonly name: string;
  readonly first?: Shape["fields"];
  readonly asked: Shape["fields"];
  readonly upcast?: Shape["upcast"];
  // How many days after it the forgetting is asked for.
  readonly after?: number;
  readonly forgets: readonly Category[];
  readonly objection?: true;
  readonly since: readonly Shape[];
  readonly ends: readonly (readonly string[])[];
  readonly asks?: readonly string[];
}

const renamed = ({ address, ...rest }: Held): Held => ({ ...rest, street: address });

const split = ({ address, ...rest }: Held): Held => ({ ...rest, address, city: address });

const CASES: readonly Case[] = [
  {
    name: "the one its field is marked in later",
    asked: { address: null },
    forgets: ["contact"],
    since: [{ fields: { address: "contact" } }],
    ends: [["gone"]],
  },
  {
    name: "several, one for each field",
    first: { address: null, name: null },
    asked: { address: null, name: null },
    forgets: ["contact", "offers"],
    since: [{ fields: { address: "contact", name: "offers" } }],
    ends: [["gone", "gone"]],
  },
  {
    name: "one of those its fields are marked in later",
    first: { address: null, name: null },
    asked: { address: null, name: null },
    forgets: ["contact"],
    since: [{ fields: { address: "contact", name: "offers" } }],
    ends: [["gone", "offers"]],
  },
  {
    name: "the one its field is marked in later, and renamed since",
    asked: { address: null },
    forgets: ["contact"],
    since: [{ fields: { address: "contact" } }, { fields: { street: "contact" }, upcast: renamed }],
    ends: [["gone"]],
  },
  {
    name: "one that a law keeps, whose field nobody had marked to be kept",
    asked: { address: null },
    forgets: ["invoices"],
    since: [{ fields: { address: "invoices" } }],
    ends: [["gone"]],
  },
  {
    name: "several, with what a law kept of one",
    first: { address: null, name: "invoices" },
    asked: { address: null, name: "invoices" },
    forgets: ["contact", "invoices"],
    since: [{ fields: { address: "contact", name: "invoices" } }],
    ends: [["gone", "invoices, kept"]],
  },
  {
    name: "several, one of them marked already",
    first: { address: null, name: "offers" },
    asked: { address: null, name: "offers" },
    forgets: ["contact", "offers"],
    since: [{ fields: { address: "contact", name: "offers" } }],
    ends: [["gone", "gone"]],
  },
  {
    name: "several, one of them marked since the backup",
    first: { address: null, name: null },
    asked: { address: null, name: "offers" },
    forgets: ["contact", "offers"],
    since: [{ fields: { address: "contact", name: "offers" } }],
    ends: [["gone", "gone"]],
  },
  {
    name: "one beside what is in force in another",
    first: { address: null, name: "offers" },
    asked: { address: null, name: "offers" },
    forgets: ["contact"],
    since: [{ fields: { address: "contact", name: "offers" } }],
    ends: [["gone", "offers"]],
  },
  {
    name: "one that a field split since takes, from where it was marked already",
    asked: { address: "contact" },
    forgets: ["archive"],
    objection: true,
    since: [{ fields: { address: "contact", city: "archive" }, upcast: split }],
    ends: [["contact", "archive"]],
  },
  {
    name: "one that a field split since takes, from where it was marked since",
    asked: { address: null },
    forgets: ["archive"],
    objection: true,
    since: [
      { fields: { address: "contact" } },
      { fields: { address: "contact", city: "archive" }, upcast: split },
    ],
    ends: [["contact", "archive"]],
  },
  {
    name: "one of a field split since, marked before the one it was split from",
    asked: { address: null },
    forgets: ["contact"],
    since: [
      { fields: { address: null, city: "contact" }, upcast: split },
      { fields: { address: "contact", city: "offers" }, upcast: split },
    ],
    ends: [["gone", "gone"]],
  },
  {
    name: "several, a field split by then marked in one of them",
    asked: { address: null, city: "contact" },
    upcast: split,
    forgets: ["contact", "offers"],
    since: [{ fields: { address: "contact", city: "offers" }, upcast: split }],
    ends: [["gone", "gone"]],
  },
  {
    name: "one its field came to once the days of where it was were over",
    first: { address: "contact", name: null },
    asked: { address: "contact", name: "offers" },
    after: 20,
    forgets: ["contact"],
    since: [{ fields: { address: "contact", name: "contact" } }],
    ends: [["gone", "gone"]],
  },
  {
    name: "one its field came to later, from where it was marked since the forgetting",
    asked: { address: null },
    forgets: ["archive"],
    objection: true,
    since: [{ fields: { address: "contact" } }, { fields: { address: "archive" } }],
    ends: [["archive"]],
  },
  {
    name: "one its field came to later, from where it was marked already",
    asked: { address: "contact" },
    forgets: ["archive"],
    objection: true,
    since: [{ fields: { address: "archive" } }],
    ends: [["archive"]],
  },
  {
    name: "one its field came to later, and waits to leave",
    asked: { address: "contact" },
    forgets: ["archive"],
    objection: true,
    since: [{ fields: { address: "archive" } }, { fields: { address: "invoices" } }],
    ends: [["archive"]],
    asks: ["archive->invoices"],
  },
];

describe("a category forgotten before its fields were marked, on SQLite (node:sqlite)", () => {
  it.each(CASES)("ends in a copy as in its database: $name", async (tried) => {
    const { asked, upcast, after = 0, forgets, objection, since, ends } = tried;
    const { first = { address: null }, asks = [] } = tried;
    const { adapter, copy, deploy } = setup();
    const run = async (
      database: typeof adapter,
      shape: Shape,
      does?: (deployed: Awaited<ReturnType<typeof deploy>>) => Promise<unknown>,
    ): Promise<readonly string[]> => {
      const deployed = await deploy(database, shape);
      await deployed.pass(0.01);
      await does?.(deployed);
      await deployed.pass(0.01);
      const waiting = await deployed.asked();
      await deployed.app.stop();
      return waiting;
    };
    await run(adapter, { fields: first }, ({ order }) => order());
    const backup = copy("backup");
    await run(adapter, { fields: asked, ...(upcast && { upcast }) }, async ({ app, pass }) => {
      await pass(after);
      await app.forget("c-1", {
        categories: forgets as never,
        ...(objection ? { objection: true } : {}),
      });
    });
    for (const shape of since) await run(adapter, shape);
    expect(await ordersOf(adapter)).toEqual(ends);
    expect(await run(backup, since.at(-1) as Shape)).toEqual(asks);
    expect(await ordersOf(backup)).toEqual(ends);
  });

  it("keeps in a copy what a field split since takes of a command that waits", async () => {
    const { adapter, copy, deploy } = setup();
    const first = { address: null };
    const parted = { address: "contact", city: "archive" } as const;
    const reminding = async (
      database: typeof adapter,
      shape: Pick<Shape, "fields" | "upcast">,
      does?: (deployed: Awaited<ReturnType<typeof deploy>>) => Promise<unknown>,
    ) => {
      const deployed = await deploy(database, { ...shape, remindingOf: shape });
      await deployed.pass(0.01);
      await does?.(deployed);
      await deployed.pass(0.01);
      const { scheduledCommands } = await deployed.app.exportPersonalData("c-1");
      await deployed.app.stop();
      return scheduledCommands.map(({ data }) => data);
    };
    await reminding(adapter, { fields: first }, async ({ app, order }) => {
      await order();
      const { remindOf } = app.commands as unknown as Readonly<
        Record<string, (payload: object, options: object) => Promise<unknown>>
      >;
      await remindOf?.({ customerId: "c-1", address: "the address" }, { delay: "900d" });
    });
    const backup = copy("backup");
    await reminding(adapter, { fields: { address: "contact" } }, ({ app }) =>
      app.forget("c-1", { categories: ["archive"] as never, objection: true }),
    );
    for (const database of [adapter, backup]) {
      expect(await reminding(database, { fields: parted, upcast: split })).toEqual([
        { address: "the address", city: "the address" },
      ]);
    }
  });
});
