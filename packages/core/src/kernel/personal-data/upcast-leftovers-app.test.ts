import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { type Category, ordersOf, type Shape, setup } from "./moves.test-support.ts";

// An upcast that gives a value a new name and leaves the old one, which no schema declares, behind
// it.
const leaving = (street: Category | null, more: Shape["fields"] = {}): Shape => ({
  fields: { street, ...more },
  upcast: (was) => ({ ...was, street: was.address }) as never,
});

const storedOf = async (adapter: Adapter): Promise<string> => {
  const { eventStore } = await adapter.createStorage();
  return JSON.stringify(await eventStore.readAll({ afterPosition: 0, limit: 100 }));
};

describe("a personal value an upcast leaves under its old name too, on SQLite (node:sqlite)", () => {
  const forgotten = async (
    shapes: readonly [Shape, ...(Shape | "accept")[]],
    ...categories: readonly Category[]
  ) => {
    const { adapter, deploy } = setup();
    const [first, ...rest] = shapes;
    let live = await deploy(adapter, first);
    await live.order();
    await live.pass(0.01);
    for (const shape of rest) {
      if (shape === "accept") {
        await live.app.acceptPersonalDataChanges();
        await live.pass(1);
        continue;
      }
      await live.app.stop();
      live = await deploy(adapter, shape);
      await live.pass(1);
    }
    const walked = await ordersOf(adapter);
    await live.app.forget(
      "c-1",
      categories.length === 0 ? {} : { categories: categories as never },
    );
    await live.pass(1);
    return { walked, orders: await ordersOf(adapter), stored: await storedOf(adapter) };
  };

  it.each<[string, readonly [Shape, ...Shape[]]]>([
    ["marked as it is renamed", [{ fields: { address: null } }, leaving("contact")]],
    ["marked once renamed", [{ fields: { address: null } }, leaving(null), leaving("contact")]],
    [
      "marked once another field had its event written again",
      [
        { fields: { address: null, email: "contact" } },
        leaving(null, { email: "contact" }),
        leaving("contact", { email: "contact" }),
      ],
    ],
    [
      "marked behind one more upcast",
      [
        { fields: { address: null, email: "contact" } },
        leaving(null, { email: "contact" }),
        {
          fields: { street: "contact", email: "contact" },
          upcast: [(was) => ({ ...was, street: was.address }) as never, (was) => ({ ...was })],
        },
      ],
    ],
  ])(
    "keeps it under its name of today alone, and ends it with the person: %s",
    async (_, shapes) => {
      for (const categories of [[], ["contact"]] as const) {
        const { walked, orders, stored } = await forgotten(shapes, ...categories);
        const { street: _street, address: _address, ...more } = { ...shapes.at(-1)?.fields };
        const held = ["street", ...Object.keys(more)];
        expect(walked).toEqual([held.map(() => "contact")]);
        expect(orders).toEqual([held.map(() => "gone")]);
        expect(stored).not.toContain("the address");
      }
    },
  );

  it("follows it to another category", async () => {
    const { orders, stored } = await forgotten(
      [{ fields: { address: null } }, leaving("contact"), leaving("offers"), "accept"],
      "offers",
    );
    expect(orders).toEqual([["gone"]]);
    expect(stored).not.toContain('"address"');
  });

  it("keeps nothing of what a marked field is made of, nor of anything else no schema declares", async () => {
    const { walked, stored } = await forgotten([
      { fields: { address: null, country: null } },
      {
        fields: { street: "contact" },
        upcast: (was) => ({ ...was, street: `at ${was.address}` }) as never,
      },
    ]);
    expect(walked).toEqual([["contact"]]);
    expect(stored).not.toContain("the address");
    expect(stored).not.toContain("the country");
  });
});
