import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { type Copy, deployment } from "../personal-data/moves.test-support.ts";

// A row copies, into the category of one of them, the field an upcast makes of two.
describe.each([
  { steps: ["forget", "deploy", "rebuild"] },
  { steps: ["deploy", "forget", "rebuild"] },
  { steps: ["deploy", "rebuild", "forget"] },
  { steps: ["deploy", "forget"] },
  { steps: ["deploy", "rebuild"] },
] as const)("a row that copies two values joined, once $steps", ({ steps }) => {
  const isKept = (steps as readonly string[]).includes("forget");

  it(`${isKept ? "restricts" : "shows"} both while the one kept by law waits to move`, async () => {
    const { adapter } = createNodeSqliteAdapter();
    const deploy = deployment();
    const before = await deploy(adapter, {
      fields: { address: "invoices", other: "contact" },
      copied: true,
    });
    await before.order();
    let now = before;
    for (const step of steps) {
      if (step === "forget") await now.forget("c-1", "invoices");
      if (step === "rebuild") await now.app.rebuildReadModel("copies");
      if (step === "deploy") {
        await now.app.stop();
        now = await deploy(adapter, {
          fields: { address: "contact" },
          upcast: ({ address, other }) => ({ address: `${other} and ${address}` }),
          copied: true,
        });
      }
      await now.app.runUntilIdle();
    }
    const { copies } = now.app.queries as unknown as { copies(): Promise<readonly Copy[]> };
    expect((await copies()).map(({ address }) => address)).toEqual(
      isKept ? [] : ["the other and the address"],
    );
  });
});
