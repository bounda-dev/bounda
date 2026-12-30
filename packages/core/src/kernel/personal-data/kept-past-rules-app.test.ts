import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import { type Category, ordersOf, type Shape, setup, unread } from "./moves.test-support.ts";

type Step = Shape | { readonly pass: number } | "forget" | "accept";

const address = (category: Category, as: Shape["as"] = {}): Shape => ({
  fields: { address: category },
  as,
});

describe("what a forgetting kept by a rule the code has shortened since, on SQLite (node:sqlite)", () => {
  // The copy is from before the first step; both end in the last shape, `after` more days.
  const ended = async (first: Shape, steps: readonly Step[], last: Shape, after = 0) => {
    const { adapter, copy, deploy } = setup();
    let running = await deploy(adapter, first);
    await running.order();
    await running.pass(0.01);
    const before = copy();
    for (const step of steps) {
      if (step === "forget") await running.app.forget("c-1");
      else if (step === "accept") await running.app.acceptPersonalDataChanges();
      else if ("pass" in step) await running.pass(step.pass);
      else {
        await running.app.stop();
        running = await deploy(adapter, step);
      }
      await running.pass(0.01);
    }
    await running.app.stop();
    const live = await deploy(adapter, last);
    await live.pass(0.01);
    await live.pass(after);
    const held = [await live.held()];
    await live.app.stop();
    const restored = await deploy(before, last);
    await restored.pass(0.01);
    await restored.pass(0.01);
    return [...held, await restored.held()];
  };

  const longer = address("contact", { contact: "invoices" });

  it.each<[string, readonly Step[], Shape]>([
    [
      "moved to a category kept by law, its first one shortened again",
      [longer, address("census"), { pass: 370.3 }, "forget", "accept"],
      address("contact"),
    ],
    [
      "moved to a category kept by law, its move back unanswered",
      [address("census"), { pass: 370.3 }, "forget"],
      address("contact"),
    ],
    [
      "in the category the code declares now",
      [
        address("contact", { contact: "archive" }),
        address("census"),
        { pass: 370.3 },
        "forget",
        "accept",
      ],
      address("census"),
    ],
  ])("is kept by a copy as by its database: %s", async (_, steps, last) => {
    const [live, restored] = await ended(address("contact"), steps, last);
    expect(live).toEqual({ address: "census" });
    expect(restored).toEqual(live);
  });

  it("stays ended in a copy once the retention ended it where another copy took over", async () => {
    const { adapter, copy, deploy } = setup();
    const moved = address("contact", { contact: "receipts" });
    const first = await deploy(adapter, { fields: { address: "receipts" } });
    await first.order();
    await first.pass(0.01);
    const [other, later] = [copy("other"), copy("later")];
    await first.app.forget("c-1");
    await first.pass(0.01);
    await first.app.stop();
    await (await deploy(adapter, moved)).app.stop();
    const live = await deploy(other, moved);
    await live.pass(0.01);
    expect(await live.held()).toEqual({ address: "contact" });
    await live.pass(370.3);
    expect(await live.held()).toEqual({ address: null });
    await live.app.stop();
    const restored = await deploy(later, address("census", { contact: "invoices" }));
    await restored.pass(0.01);
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ address: null });
  });

  it("is ended by a copy once its database has", async () => {
    const [live, restored] = await ended(
      address("contact"),
      [longer, address("census"), { pass: 370.3 }, "forget", "accept"],
      address("contact"),
      7 * 366,
    );
    expect(live).toEqual({ address: null });
    expect(restored).toEqual(live);
  });
});

describe("what a copy took elsewhere for a forgetting, on SQLite (node:sqlite)", () => {
  type Deploy = ReturnType<typeof setup>["deploy"];
  type Running = Awaited<ReturnType<Deploy>>;

  // What both hold in the shape given, the copy once its two passes are over.
  const bothIn = async (
    { adapter, deploy }: Pick<ReturnType<typeof setup>, "adapter" | "deploy">,
    before: Parameters<typeof ordersOf>[0],
    last: Shape,
  ) => {
    const live = await deploy(adapter, last);
    await live.pass(0.01);
    await live.pass(0.01);
    const held = await ordersOf(adapter);
    await live.app.stop();
    const restored = await deploy(before, last);
    await restored.pass(0.01);
    await restored.pass(0.01);
    return [held, await ordersOf(before)];
  };

  const next = async (running: Running, deploy: () => Promise<Running>): Promise<Running> => {
    await running.app.stop();
    return deploy();
  };

  it("stays where its database had it kept, the key it left ended since", async () => {
    const made = setup();
    const { adapter, copy, deploy } = made;
    let running = await deploy(adapter, address("receipts"));
    await running.order();
    const before = copy();
    running = await next(running, () => deploy(adapter, address("archive")));
    await running.app.forget("c-1");
    running = await next(running, () => deploy(adapter, address("census", { census: "archive" })));
    await running.pass(1500);
    await running.app.stop();
    const [live, restored] = await bothIn(
      made,
      before,
      address("receipts", { census: "receipts" }),
    );
    expect(live).toEqual([["census, kept"]]);
    // Where it was as the forgetting kept it: the move since still waits in its database.
    expect(restored).toEqual([["archive, kept"]]);
  });

  it("is ended by a copy once a move back ended it in its database", async () => {
    const made = setup();
    const { adapter, copy, deploy } = made;
    let running = await deploy(adapter, address("contact"));
    await running.order();
    running = await next(running, () => deploy(adapter, address("census")));
    const before = copy();
    await running.pass(31);
    await running.forget("c-1", "census", "archive");
    running = await next(running, () => deploy(adapter, address("contact")));
    await running.app.acceptPersonalDataChanges();
    await running.pass(0.01);
    await running.app.stop();
    const [live, restored] = await bothIn(made, before, address("archive", { census: "contact" }));
    expect(live).toEqual([["gone"]]);
    expect(restored).toEqual(live);
  });

  it.each([
    ["read from its start", false],
    ["read once it had started", true],
  ])("is ended by a copy once its database has, the ledger %s", async (_, late) => {
    const ledger = memory();
    const made = setup(ledger);
    const { adapter, copy, deploy } = made;
    let running = await deploy(adapter, address("contact", { contact: "archive" }));
    await running.order();
    await running.pass(0.01);
    running = await next(running, () => deploy(adapter, address("census", { census: "receipts" })));
    await running.pass(0.01);
    const before = copy();
    await running.app.forget("c-1");
    await running.app.acceptPersonalDataChanges();
    await running.pass(1500);
    await running.pass(0.01);
    await running.app.stop();
    if (late) {
      const first = await deploy(before, address("census"), unread(ledger));
      await first.pass(0.01);
      await first.app.stop();
    }
    const [live, restored] = await bothIn(made, before, address("census"));
    expect(live).toEqual([["gone"]]);
    expect(restored).toEqual(live);
  });

  it("ends one of two a person was forgotten of, as its database did", async () => {
    const made = setup();
    const { adapter, copy, deploy } = made;
    let running = await deploy(adapter, address("contact"));
    await running.order();
    await running.pass(0.01);
    running = await next(running, () => deploy(adapter, address("census")));
    await running.pass(0.01);
    await running.app.forget("c-1");
    await running.pass(300);
    await running.order();
    await running.app.forget("c-1");
    await running.pass(0.01);
    const before = copy();
    await running.pass(1992);
    await running.pass(0.01);
    await running.app.stop();
    const [live, restored] = await bothIn(made, before, address("census", { census: "archive" }));
    expect(live).toEqual([["gone"], ["census, kept"]]);
    expect(restored).toEqual(live);
  });

  it("keeps what a copy kept of its own past an objection made before it", async () => {
    const ledger = memory();
    const { adapter, copy, deploy } = setup(ledger);
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.pass(0.01);
    const live = await next(first, () => deploy(adapter, address("census")));
    await live.pass(0.01);
    await live.app.forget("c-1");
    await live.pass(0.01);
    const before = copy();
    await live.app.forget("c-1", { objection: true });
    const used = await deploy(before, address("census"), unread(ledger));
    await used.order();
    await used.app.forget("c-1");
    await used.pass(0.01);
    expect(await ordersOf(before)).toEqual([["census, kept"], ["census, kept"]]);
    const again = await next(used, () => deploy(before, address("census")));
    await again.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone"], ["census, kept"]]);
  });

  it.each([
    ["the ledger down as it first started", true],
    ["both on one ledger", false],
  ])("keeps what only it has past a move back the other database made, %s", async (_, late) => {
    const ledger = memory();
    const { adapter, copy, deploy } = setup(ledger);
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.pass(0.01);
    const before = copy();
    const live = await next(first, () => deploy(adapter, address("archive")));
    await live.pass(20);
    const forgets = async () => {
      await live.app.forget("c-1");
      await live.pass(0.01);
    };
    if (late) await forgets();
    const used = await deploy(before, address("archive"), late ? unread(ledger) : ledger);
    await used.pass(0.01);
    await used.order();
    await used.app.forget("c-1");
    await used.pass(0.01);
    await used.app.stop();
    if (!late) await forgets();
    const back = await next(live, () => deploy(adapter, address("contact")));
    await back.app.acceptPersonalDataChanges();
    await back.pass(0.01);
    expect(await ordersOf(adapter)).toEqual([["gone"]]);
    const again = await deploy(before, address("archive"));
    await again.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone"], ["archive, kept"]]);
  });

  it.each([
    ["kept", "still keeps it", null],
    ["gone", "ended it by an objection", "objection"],
    ["gone", "ended it by a shorter retention", "shorter"],
  ])("is %s in a copy whose database %s, the field renamed since", async (ends, _, by) => {
    const { adapter, copy, deploy } = setup();
    const renamed: Shape = {
      fields: { street: "census" },
      as: { census: "archive" },
      upcast: ({ address: street }) => ({ street }),
    };
    let running = await deploy(adapter, address("contact"));
    await running.order();
    await running.pass(0.01);
    const before = copy();
    running = await next(running, () => deploy(adapter, address("census")));
    await running.app.forget("c-1");
    await running.pass(0.01);
    if (by === "objection") await running.app.forget("c-1", { objection: true });
    if (by === "shorter") {
      running = await next(running, () =>
        deploy(adapter, address("census", { census: "contact" })),
      );
      await running.app.acceptPersonalDataChanges();
      await running.pass(31);
      await running.pass(0.01);
    }
    await running.pass(0.01);
    const held = [[ends === "gone" ? ends : `census, ${ends}`]];
    expect(await ordersOf(adapter)).toEqual(held);
    await running.app.stop();
    const restored = await deploy(before, renamed);
    await restored.pass(0.01);
    await restored.pass(0.01);
    expect(await ordersOf(before)).toEqual(held);
    const { personalKeys } = await before.createStorage();
    expect(await personalKeys.list("c-1")).toHaveLength(ends === "gone" ? 0 : 1);
  });

  it("leaves no key of what the database ended once it had it elsewhere", async () => {
    const { adapter, copy, deploy } = setup();
    let running = await deploy(adapter, address("contact"));
    await running.order();
    await running.pass(0.01);
    const before = copy();
    running = await next(running, () => deploy(adapter, address("census")));
    await running.app.forget("c-1");
    await running.pass(0.01);
    await running.app.forget("c-1", { objection: true });
    await running.app.stop();
    const restored = await deploy(before, address("census"));
    await restored.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone"]]);
    const { personalKeys } = await before.createStorage();
    expect(await personalKeys.list("c-1")).toEqual([]);
  });

  it("ends what it kept beside what the person gave it since, once its database has", async () => {
    const ledger = memory();
    const { adapter, copy, deploy } = setup(ledger);
    const both = (category: Category): Shape => ({
      fields: { address: category, email: "census" },
    });
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.pass(0.01);
    const before = copy();
    const live = await next(first, () => deploy(adapter, address("census")));
    await live.app.forget("c-1");
    await live.pass(0.01);
    const used = await deploy(before, both("contact"), unread(ledger));
    await used.pass(0.01);
    await used.order();
    const kept = await next(used, () => deploy(before, both("contact")));
    await kept.pass(0.01);
    expect(await ordersOf(before)).toEqual([["census, kept"], ["gone", "census"]]);
    await live.app.forget("c-1", { objection: true });
    await live.pass(0.01);
    const again = await next(kept, () => deploy(before, both("contact")));
    await again.pass(0.01);
    expect(await ordersOf(before)).toEqual([["gone"], ["gone", "census"]]);
  });
});
