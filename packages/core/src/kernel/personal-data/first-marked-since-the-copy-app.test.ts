import { describe, expect, it } from "vitest";
import { type deployment, type Held, ordersOf, type Shape, setup } from "./moves.test-support.ts";

// A copy from before the code marked a field, against the database it was taken from, which has
// sealed it, had someone forgotten and renamed or split it since.

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

interface Deploy {
  readonly shape: Shape;
  readonly does?: (deployed: Deployed) => Promise<unknown>;
  // Whether it is replaced before its worker does anything.
  readonly replaced?: boolean | undefined;
}

interface Case {
  readonly name: string;
  readonly first: Shape["fields"];
  // The upcast the first code has already.
  readonly shaped?: (held: Held) => Held;
  readonly since: readonly Deploy[];
  // What the copy starts first with, each in turn.
  readonly before?: readonly Shape[];
  // How many of those, the first ones, are replaced before their worker does anything.
  readonly replaced?: number;
  // The one both run once the copy is restored, the last since when it is left out.
  readonly restored?: Shape;
  readonly ends: readonly (readonly string[])[];
  // The same of the copy, when it differs.
  readonly copied?: readonly (readonly string[])[];
  readonly asks: readonly string[];
  readonly copyAsks?: readonly string[];
}

const renamed = ({ address, ...rest }: Held): Held => ({ ...rest, street: address });
const same = (held: Held): Held => held;
const moved = ({ street, ...rest }: Held): Held => ({ ...rest, road: street });
const together = ({ name, address, ...rest }: Held): Held => ({
  ...rest,
  fullName: name,
  street: address,
});
const named = ({ name, ...rest }: Held): Held => ({ ...rest, fullName: name });
const trimmed = ({ address }: Held): Held => ({ street: (address as string).trim() });
const besideOneInTheClear = ({ address }: Held): Held => ({ street: address, city: address });

const joined = ({ name, address, ...rest }: Held): Held => ({
  ...rest,
  fullName: `${name} ${address}`,
});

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
  {
    name: "a move that waits behind another the copy holds nothing of",
    first: { address: null },
    since: [
      { shape: { fields: { address: "invoices" } } },
      { shape: { fields: { address: "receipts" } }, does: ({ order }) => order() },
      { shape: { fields: { street: "offers" }, upcast: renamed } },
    ],
    ends: [["invoices"], ["receipts"]],
    copied: [["invoices"]],
    asks: ["invoices->offers", "receipts->offers"],
    copyAsks: ["invoices->offers"],
  },
  {
    name: "a field marked as another beside it stopped being so",
    first: { mail: null, street: null },
    since: [
      {
        shape: { fields: { mail: "invoices", street: null } },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { mail: null, street: "offers" } } },
    ],
    ends: [["invoices, kept", "gone"]],
    // What the code marks no longer, a copy that held it in the clear leaves there.
    copied: [["in the clear", "gone"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field marked once another beside it was renamed",
    first: { address: null, phone: null },
    since: [
      {
        shape: { fields: { address: "invoices", phone: null } },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { street: "invoices", phone: null }, upcast: renamed } },
      { shape: { fields: { street: "invoices", phone: "offers" }, upcast: renamed } },
    ],
    before: [
      { fields: { address: null, phone: null } },
      { fields: { street: "invoices", phone: null }, upcast: renamed },
    ],
    ends: [["gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field replaced twice before any walk, the copy started on code from before the marks",
    first: { address: null },
    since: [
      { shape: { fields: { address: "invoices" } } },
      { shape: { fields: { address: "books" } }, replaced: true },
      { shape: { fields: { street: "offers" }, upcast: renamed } },
    ],
    before: [{ fields: { address: null } }],
    ends: [["invoices"]],
    asks: ["invoices->offers"],
  },
  {
    name: "two fields marked together and renamed one after the other, on such a copy",
    first: { name: null, address: null },
    since: [
      {
        shape: { fields: { name: "invoices", address: "invoices" } },
        does: ({ forget }) => forget("c-1", "invoices"),
      },
      { shape: { fields: { fullName: "invoices", address: "invoices" }, upcast: named } },
      { shape: { fields: { fullName: "invoices", street: "offers" }, upcast: [named, renamed] } },
    ],
    before: [{ fields: { name: null, address: null } }],
    ends: [["invoices, kept", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "the same, in an event a redaction writes again before the walk",
    first: { name: null, address: null, zip: null },
    since: [
      {
        shape: { fields: { name: "invoices", address: "invoices", zip: "contact" } },
        does: async ({ forget, redact }) => {
          await forget("c-1", "invoices");
          await redact("zip");
        },
      },
      {
        shape: {
          fields: { fullName: "invoices", address: "invoices", zip: "contact" },
          upcast: named,
        },
      },
      {
        shape: {
          fields: { fullName: "invoices", street: "offers", zip: "contact" },
          upcast: [named, renamed],
        },
      },
    ],
    ends: [["invoices, kept", "gone", "invoices, kept"]],
    // Written again in its current shape there, where the database left it in its older one.
    copied: [["gone", "invoices, kept", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field renamed in such an event, its old name given to what is not personal",
    first: { name: null, address: null },
    since: [
      {
        shape: { fields: { name: "contact", address: "invoices" } },
        does: async ({ forget, redact }) => {
          await forget("c-1", "invoices");
          await redact("name");
        },
      },
      {
        shape: {
          fields: { name: "contact", address: null, street: "offers" },
          upcast: ({ address, ...rest }) => ({ ...rest, address: "a town", street: address }),
        },
      },
    ],
    ends: [["gone", "invoices, kept"]],
    copied: [["gone", "in the clear", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field marked once the copy brought two others renamed one after the other",
    first: { name: null, address: null, city: null },
    since: [
      {
        shape: { fields: { name: "invoices", address: "invoices", city: null } },
        does: ({ forget }) => forget("c-1", "invoices"),
      },
      {
        shape: { fields: { fullName: "invoices", address: "invoices", city: null }, upcast: named },
      },
      {
        shape: {
          fields: { fullName: "invoices", street: "offers", city: null },
          upcast: [named, renamed],
        },
      },
      {
        shape: {
          fields: { fullName: "invoices", street: "offers", city: "books" },
          upcast: [named, renamed],
        },
      },
    ],
    before: [
      { fields: { name: null, address: null, city: null } },
      {
        fields: { fullName: "invoices", street: "offers", city: null },
        upcast: [named, renamed],
      },
    ],
    ends: [["invoices, kept", "books", "invoices, kept"]],
    copied: [["books", "invoices, kept", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a renamed field in an event a redaction wrote again before another upcast came",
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
      {
        shape: { fields: { name: "contact", street: "offers" }, upcast: [renamed, same] },
      },
    ],
    before: [{ fields: { name: "contact", street: "offers" }, upcast: renamed }],
    replaced: 1,
    ends: [["gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  ...(["started first on code from before the marks", "started on the code of today"] as const).map(
    (start): Case => ({
      name: `a field marked once another was renamed, in events that had a new shape, ${start}`,
      first: { address: null, phone: null },
      shaped: same,
      since: [
        {
          shape: { fields: { address: "invoices", phone: null }, upcast: same },
          does: ({ forget }) => forget("c-1"),
        },
        { shape: { fields: { street: "invoices", phone: null }, upcast: [same, renamed] } },
        { shape: { fields: { street: "invoices", phone: "offers" }, upcast: [same, renamed] } },
      ],
      before: start.startsWith("started first")
        ? [{ fields: { address: null, phone: null }, upcast: same }]
        : [],
      ends: [["gone", "invoices, kept"]],
      asks: ["invoices->offers"],
    }),
  ),
  {
    name: "a field marked once the copy brought another renamed twice",
    first: { address: null, city: null },
    since: [
      {
        shape: { fields: { address: "invoices", city: null } },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { street: "invoices", city: null }, upcast: renamed } },
      { shape: { fields: { road: "invoices", city: null }, upcast: [renamed, moved] } },
      { shape: { fields: { road: "invoices", city: "offers" }, upcast: [renamed, moved] } },
    ],
    before: [{ fields: { road: "invoices", city: null }, upcast: [renamed, moved] }],
    ends: [["gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field marked once the copy brought two others renamed at once",
    first: { name: null, address: null, city: null },
    since: [
      {
        shape: { fields: { name: "invoices", address: "contact", city: null } },
        does: ({ forget }) => forget("c-1"),
      },
      {
        shape: {
          fields: { fullName: "invoices", street: "contact", city: null },
          upcast: together,
        },
      },
      {
        shape: {
          fields: { fullName: "invoices", street: "contact", city: "offers" },
          upcast: together,
        },
      },
    ],
    before: [{ fields: { fullName: "invoices", street: "contact", city: null }, upcast: together }],
    ends: [["invoices, kept", "gone", "gone"]],
    copied: [["gone", "invoices, kept", "gone"]],
    asks: ["invoices->contact", "invoices->offers"],
  },
  {
    name: "a field marked once another was renamed twice, in events that had a new shape",
    first: { address: null, phone: null },
    shaped: same,
    since: [
      {
        shape: { fields: { address: "invoices", phone: null }, upcast: same },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { street: "invoices", phone: null }, upcast: [same, renamed] } },
      { shape: { fields: { road: "invoices", phone: null }, upcast: [same, renamed, moved] } },
      { shape: { fields: { road: "invoices", phone: "offers" }, upcast: [same, renamed, moved] } },
    ],
    before: [{ fields: { address: null, phone: null }, upcast: same }],
    ends: [["gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a renamed field in such an event beside one marked with it and renamed later",
    first: { name: null, address: null, zip: null },
    since: [
      {
        shape: { fields: { name: "invoices", address: "invoices", zip: "contact" } },
        does: async ({ forget, redact }) => {
          await forget("c-1", "invoices");
          await redact("zip");
        },
      },
      {
        shape: {
          fields: { fullName: "offers", address: "invoices", zip: "contact" },
          upcast: named,
        },
      },
      {
        shape: {
          fields: { fullName: "offers", street: "invoices", zip: "contact" },
          upcast: [named, renamed],
        },
      },
    ],
    before: [
      { fields: { fullName: "offers", address: "invoices", zip: "contact" }, upcast: named },
    ],
    replaced: 1,
    ends: [["invoices, kept", "invoices, kept", "gone"]],
    copied: [["invoices, kept", "gone", "invoices, kept"]],
    asks: ["invoices->offers"],
  },
  {
    name: "a field that waits, once the copy went back to the code that did not mark it",
    first: { name: null, address: null },
    since: [
      { shape: { fields: { name: "archive", address: null } } },
      { shape: { fields: { name: "archive", address: "invoices" } } },
      { shape: { fields: { name: "archive", address: "offers" } } },
    ],
    before: [
      { fields: { name: "archive", address: "offers" } },
      { fields: { name: "archive", address: null } },
    ],
    replaced: 1,
    ends: [["archive", "invoices"]],
    asks: ["invoices->offers"],
  },
  {
    name: "one value made of two that wait, in the one of their categories kept longer, archive first",
    first: { name: null, address: null },
    since: [
      { shape: { fields: { name: "archive", address: "receipts" } } },
      { shape: { fields: { fullName: "offers" }, upcast: joined } },
    ],
    ends: [["archive", "receipts"]],
    copied: [["archive"]],
    asks: ["archive->offers", "receipts->offers"],
  },
  {
    name: "one value made of two that wait, in the one of their categories kept longer, receipts first",
    first: { name: null, address: null },
    since: [
      { shape: { fields: { name: "receipts", address: "archive" } } },
      { shape: { fields: { fullName: "offers" }, upcast: joined } },
    ],
    ends: [["receipts", "archive"]],
    copied: [["archive"]],
    asks: ["archive->offers", "receipts->offers"],
  },
  {
    name: "the same, kept by law of someone forgotten, whichever comes first, archive first",
    first: { name: null, address: null },
    since: [
      {
        shape: { fields: { name: "archive", address: "receipts" } },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { fullName: "offers" }, upcast: joined } },
    ],
    ends: [["archive, kept", "receipts, kept"]],
    copied: [["archive, kept"]],
    asks: ["archive->offers", "receipts->offers"],
  },
  {
    name: "the same, kept by law of someone forgotten, whichever comes first, receipts first",
    first: { name: null, address: null },
    since: [
      {
        shape: { fields: { name: "receipts", address: "archive" } },
        does: ({ forget }) => forget("c-1"),
      },
      { shape: { fields: { fullName: "offers" }, upcast: joined } },
    ],
    ends: [["receipts, kept", "archive, kept"]],
    copied: [["archive, kept"]],
    asks: ["archive->offers", "receipts->offers"],
  },
];

describe("a copy from before a field was marked, on SQLite (node:sqlite)", () => {
  it.each(CASES)("ends as its database: $name", async (tried) => {
    const {
      first,
      shaped,
      since,
      before = [],
      replaced = 0,
      restored,
      ends,
      copied,
      asks,
      copyAsks,
    } = tried;
    const { adapter, copy, deploy } = setup();
    const ordering = await deploy(adapter, {
      fields: first,
      ...(shaped === undefined ? {} : { upcast: shaped }),
    });
    await ordering.order();
    await ordering.pass(0.01);
    await ordering.app.stop();
    const backup = copy("backup");
    const run = async (
      database: Parameters<typeof deploy>[0],
      { shape, does, replaced: isReplaced = false }: Deploy,
    ): Promise<void> => {
      const deployed = await deploy(database, shape);
      if (!isReplaced) {
        await deployed.pass(0.01);
        await does?.(deployed);
        await deployed.pass(0.01);
      }
      await deployed.app.stop();
    };
    for (const each of since) await run(adapter, each);
    for (const [at, shape] of before.entries()) {
      await run(backup, { shape, replaced: at < replaced });
    }
    // The copy first: what the database accepts, it tells the ledger both have.
    for (const [database, holds, waits] of [
      [backup, copied ?? ends, copyAsks ?? asks],
      [adapter, ends, asks],
    ] as const) {
      const running = await deploy(database, restored ?? (since.at(-1) as Deploy).shape);
      await running.pass(0.01);
      expect(await ordersOf(database)).toEqual(holds);
      expect(await running.asked()).toEqual(waits);
      await running.pass(40);
      expect(await ordersOf(database)).toEqual(holds);
      await running.app.stop();
    }
  });

  it.each([
    { name: "everything", field: "contact", only: [], ends: "gone" },
    { name: "the category", field: "contact", only: ["contact"], ends: "gone" },
    { name: "all but what the law keeps", field: "invoices", only: [], ends: "invoices, kept" },
  ] as const)("forgets $name in a second copy as in the first", async (tried) => {
    const { field, only, ends } = tried;
    const { adapter, copy, deploy } = setup();
    const ordering = await deploy(adapter, { fields: { address: null } });
    await ordering.order();
    await ordering.pass(0.01);
    await ordering.app.stop();
    const [first, second] = [copy("first"), copy("second")];
    for (const database of [adapter, first, second]) {
      const running = await deploy(database, { fields: { address: field } });
      await running.pass(0.01);
      if (database === first) await running.forget("c-1", ...only);
      await running.pass(0.01);
      if (database !== adapter) expect(await ordersOf(database)).toEqual([[ends]]);
      await running.app.stop();
    }
  });

  it("keeps where the law kept it a value whose move the copy never asked about", async () => {
    const { adapter, copy, deploy } = setup();
    const ordering = await deploy(adapter, { fields: { address: null } });
    await ordering.order();
    await ordering.pass(0.01);
    await ordering.app.stop();
    const marking = await deploy(adapter, { fields: { address: "invoices" } });
    await marking.app.stop();
    const backup = copy("backup");
    const forgetting = await deploy(adapter, { fields: { address: "invoices" } });
    await forgetting.pass(0.01);
    await forgetting.forget("c-1");
    await forgetting.app.stop();
    for (const database of [adapter, backup]) {
      const running = await deploy(database, { fields: { address: "offers" } });
      await running.pass(0.01);
      expect(await ordersOf(database)).toEqual([["invoices, kept"]]);
      await running.app.stop();
    }
  });
});
