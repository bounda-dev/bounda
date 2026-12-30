import { describe, expect, it } from "vitest";
import { type deployment, type Held, ordersOf, type Shape, setup } from "./moves.test-support.ts";

// A copy from before the code marked a field, against the database it was taken from, which has
// sealed it, had someone forgotten and renamed or split it since.

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

interface Deploy {
  readonly shape: Shape;
  readonly does?: (deployed: Deployed) => Promise<unknown>;
}

interface Case {
  readonly name: string;
  readonly first: Shape["fields"];
  readonly since: readonly Deploy[];
  // The one both run once the copy is restored, the last since when it is left out.
  readonly restored?: Shape;
  readonly ends: readonly (readonly string[])[];
  readonly asks: readonly string[];
}

const renamed = ({ address, ...rest }: Held): Held => ({ ...rest, street: address });
const trimmed = ({ address }: Held): Held => ({ street: (address as string).trim() });
const besideOneInTheClear = ({ address }: Held): Held => ({ street: address, city: address });

const CASES: readonly Case[] = [
  {
    name: "a field that waits, made of what gives one that is not personal too",
    first: { address: null },
    since: [
      { shape: { fields: { street: "invoices", city: null }, upcast: besideOneInTheClear } },
      { shape: { fields: { street: "offers", city: null }, upcast: besideOneInTheClear } },
    ],
    ends: [["invoices", "in the clear"]],
    asks: ["invoices->offers"],
  },
  {
    name: "the same, kept by law of someone forgotten",
    first: { address: null },
    since: [
      {
        shape: { fields: { street: "invoices", city: null }, upcast: besideOneInTheClear },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { street: "offers", city: null }, upcast: besideOneInTheClear } },
    ],
    ends: [["invoices, kept", "in the clear"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field that waits, whose upcast throws on a value that is gone",
    first: { address: null },
    since: [
      {
        shape: { fields: { street: "invoices" }, upcast: trimmed },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { street: "offers" }, upcast: trimmed } },
    ],
    ends: [["invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a move nobody answered, which the code of the restore asks nothing about",
    first: { address: null },
    since: [
      { shape: { fields: { address: "invoices" } } },
      { shape: { fields: { address: "offers" } } },
      { shape: { fields: { street: "offers" }, upcast: renamed } },
    ],
    restored: { fields: { street: "offers" }, upcast: renamed, as: { offers: "invoices" } },
    ends: [["offers"]],
    asks: [],
  },
  {
    name: "a field renamed as it moved, in an event a redaction writes again before the walk",
    first: { name: null, address: null },
    since: [
      {
        shape: { fields: { name: "contact", address: "invoices" } },
        does: async ({ forget, redact }) => {
          await forget("c-1", "invoices");
          await redact("name");
        },
      },
      { shape: { fields: { name: "contact", street: "offers" }, upcast: renamed } },
    ],
    ends: [["gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
];

describe("a copy from before a field was marked, on SQLite (node:sqlite)", () => {
  it.each(CASES)("ends as its database: $name", async ({ first, since, restored, ends, asks }) => {
    const { adapter, copy, deploy } = setup();
    const before = await deploy(adapter, { fields: first });
    await before.order();
    await before.pass(0.01);
    await before.app.stop();
    const backup = copy("backup");
    for (const { shape, does } of since) {
      const deployed = await deploy(adapter, shape);
      await deployed.pass(0.01);
      await does?.(deployed);
      await deployed.pass(0.01);
      await deployed.app.stop();
    }
    const last = restored ?? (since.at(-1) as Deploy).shape;
    // The copy first: what the database accepts, it tells the ledger both have.
    for (const database of [backup, adapter]) {
      const running = await deploy(database, last);
      await running.pass(0.01);
      expect(await ordersOf(database)).toEqual(ends);
      expect(await running.asked()).toEqual(asks);
      await running.pass(40);
      expect(await ordersOf(database)).toEqual(ends);
      await running.app.stop();
    }
  });
});
