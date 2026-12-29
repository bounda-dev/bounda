import { describe, expect, it } from "vitest";
import { address, setup } from "./moves.test-support.ts";

const TICK = 0.01;

describe("a copy of a database whose field moved after its days were over, on SQLite (node:sqlite)", () => {
  it("ends what the copy restored before it had ended on the same ledger", async () => {
    const on = async (database: "first" | "second") => {
      const { adapter, copy, deploy, stopped } = setup();
      let live = await deploy(adapter, address("contact"));
      await live.order();
      // Taken before the retention noted when the customer was last active.
      const first = copy("first");
      await live.app.stop();
      live = await deploy(adapter, address("offers"));
      const second = copy("second");
      await live.app.stop();
      stopped(31);
      const restored = await deploy(first, address("census"));
      await restored.pass(TICK);
      await restored.app.stop();
      const last = await deploy({ first, second }[database], address("contact"));
      await last.pass(TICK);
      return { held: await last.held(), read: await last.exports("the address") };
    };
    const first = await on("first");
    expect(first).toEqual({ held: { address: null }, read: false });
    expect(await on("second")).toEqual(first);
  });
});
