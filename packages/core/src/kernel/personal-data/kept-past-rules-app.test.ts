import { describe, expect, it } from "vitest";
import { type Shape, setup } from "./moves.test-support.ts";

type Step = Shape | { readonly pass: number } | "forget" | "accept";

const address = (category: "contact" | "census", as: Shape["as"] = {}): Shape => ({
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
