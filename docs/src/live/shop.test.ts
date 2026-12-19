import { describe, expect, it } from "vitest";
import { openShop, type Shop } from "./shop.ts";
import { type ActionName, type LiveView, lagText, SCENES } from "./view.ts";

const after = async (shop: Shop, action: ActionName): Promise<LiveView> => {
  await shop.act(action);
  await shop.settle();
  return shop.view();
};

describe("the live shop", () => {
  it.each(Object.entries(SCENES))("opens the %s scene caught up", async (_name, { opening }) => {
    const view = await (await openShop(opening)).view();
    expect(view.behind).toBe(0);
    expect(view.rows.length).toBe(opening.filter((action) => action === "place").length);
  });

  it("stores an event before the read model has it", async () => {
    const shop = await openShop(["place"]);
    expect(await shop.act("pay")).toMatchObject({ answer: "OrderPaid", refused: false });
    const stored = await shop.view();
    expect(lagText(stored)).toBe("1 event behind");
    expect(stored.rows[0]?.status).toBe("placed");
    await shop.settle();
    const settled = await shop.view();
    expect(lagText(settled)).toBe("caught up");
    expect(settled.rows[0]?.status).toBe("paid");
  });

  it("refuses to pay twice, and stores nothing", async () => {
    const shop = await openShop(["place", "pay"]);
    const before = await shop.view();
    expect(await shop.act("pay")).toMatchObject({ refused: true });
    expect((await shop.view()).events).toEqual(before.events);
  });

  it("cancels what nobody paid once two days pass, and leaves what was paid", async () => {
    const shop = await openShop(["place", "pay", "place"]);
    const { rows } = await after(shop, "wait");
    expect(rows.map(({ status }) => status)).toEqual(["paid", "cancelled"]);
  });

  it("forgets Ada without touching an event, and nobody else", async () => {
    const shop = await openShop(["place", "place"]);
    const before = await shop.view();
    const { events, rows } = await after(shop, "forget");
    expect(rows.map(({ note }) => note)).toEqual([null, before.rows[1]?.note]);
    const text = (view: LiveView) =>
      view.events.map(({ type, fields }) => [type, fields.map((field) => field.text)]);
    expect(text({ ...before, events }).slice(0, before.events.length)).toEqual(text(before));
    expect(
      events.flatMap(({ fields }) => fields.filter(({ sealed }) => sealed).map(({ lost }) => lost)),
    ).toEqual([true, false]);
  });

  it("rebuilds the read model to what it was", async () => {
    const shop = await openShop(["place", "pay", "place"]);
    const before = await shop.view();
    expect((await after(shop, "rebuild")).rows).toEqual(before.rows);
  });
});
