import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import { deployment, type Shape } from "../personal-data/moves.test-support.ts";

type Does = "deploy" | "step" | "forgotten as it steps" | "forget" | "accept" | "wait";

const ADAPTERS = [
  ["memory", () => memory()],
  ["SQLite", () => createNodeSqliteAdapter().adapter],
] as const;

// What a process holds of an address whose move from a category kept by law waits for the operator.
// `step` has it copy the address; what its next step is then handed is what it reads on no basis.
describe.each(ADAPTERS)("a process that copied a field whose move waits, on %s", (_, adapterOf) => {
  const handed = async (before: Partial<Shape>, steps: readonly Does[]): Promise<string | null> => {
    const adapter = adapterOf();
    const deploy = deployment();
    const told: (string | null)[] = [];
    let meanwhile = async (): Promise<unknown> => undefined;
    const following = {
      holding: async (held: string | null) => {
        told.push(held);
        await meanwhile();
      },
      notingFor: "900d",
    } as const;
    let now = await deploy(adapter, {
      fields: { address: "invoices", other: "contact" },
      ...following,
      ...before,
    });
    await now.order();
    for (const step of steps) {
      if (step === "step") await now.app.runUntilIdle();
      if (step === "forgotten as it steps") {
        meanwhile = () => {
          meanwhile = async () => undefined;
          return now.forget("c-1", "invoices");
        };
        await now.app.runUntilIdle();
      }
      if (step === "forget") await now.forget("c-1", "invoices");
      if (step === "wait") await now.pass(45);
      if (step === "accept") {
        await now.app.acceptPersonalDataChanges();
        await now.app.runUntilIdle();
      }
      if (step === "deploy") {
        await now.app.stop();
        now = await deploy(adapter, {
          fields: { address: "contact", other: "contact" },
          noting: "contact",
          ...following,
        });
      }
    }
    await now.order();
    await now.app.runUntilIdle();
    return told.at(-1) ?? null;
  };

  // Its own field moves with the event's, or is marked for the first time.
  const fields = [
    { field: "moves too", before: { noting: "invoices" } },
    { field: "is new", before: { notingOf: { fields: { kept: "contact" } } } },
  ] as const;

  it.each(fields)(
    "is handed none of it once forgotten where it waits, its field $field",
    async ({ before }) => {
      expect(await handed(before, ["deploy", "step", "forget"])).toBeNull();
      expect(await handed(before, ["deploy", "forget", "step"])).toBeNull();
      expect(await handed(before, ["deploy", "forgotten as it steps"])).toBeNull();
    },
  );

  it.each(fields)(
    "is handed it while nobody is forgotten, its field $field",
    async ({ before }) => {
      expect(await handed(before, ["deploy", "step"])).toBe("the address");
      expect(await handed(before, ["deploy", "step", "accept"])).toBe("the address");
    },
  );

  it.each([
    { steps: ["forget"], held: null },
    { steps: ["wait"], held: "the address" },
    { steps: ["accept", "forget"], held: "the address" },
    { steps: ["forget", "accept"], held: null },
  ] as const)("holds it as one copied before the deploy, after $steps", async ({ steps, held }) => {
    const moving = { noting: "invoices" } as const;
    expect(await handed(moving, ["step", "deploy", ...steps])).toBe(held);
    expect(await handed(moving, ["deploy", "step", ...steps])).toBe(held);
  });
});
