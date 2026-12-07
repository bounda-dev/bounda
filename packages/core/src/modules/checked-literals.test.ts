import { describe, expect, it } from "vitest";
import { checkedLiterals } from "./checked-literals.ts";
import { lineageOf } from "./lineage.ts";
import { projectionTriggers } from "./projection.ts";
import type { Registry } from "./registry.ts";

const handler = () => undefined;
const project = () => undefined;

const registryOf = (on: string[], formerly: string[], merged: string[], projected: string[]) =>
  ({
    aggregates: {
      counter: {
        events: { incremented: { evolve: () => ({}) } },
        upcasts: { incremented: { formerly, merged } },
        commands: {},
        policies: {
          logOnIncremented: { module: { on, handler } },
          logOnce: { module: { on: "Incremented", handler } },
        },
        processes: {},
        literals: {},
      },
    },
    readModels: {
      tally: {
        view: { fields: () => ({}) },
        projections: { counter: { tallied: { on: projected, project }, incremented: { project } } },
        queries: {},
        literals: {},
      },
    },
  }) satisfies Registry;

describe("checkedLiterals", () => {
  it("builds from a frozen copy of each on, formerly and merged, whatever the modules hold later", () => {
    const on = ["Incremented"];
    const formerly = ["Bumped"];
    const merged = ["Raised"];
    const projected = ["Incremented"];
    const checked = checkedLiterals<Registry>(registryOf(on, formerly, merged, projected));
    for (const changed of [on, formerly, merged, projected]) changed.push("Reset");
    const counter = checked.aggregates.counter;
    expect(counter?.policies.logOnIncremented?.module.on).toEqual(["Incremented"]);
    expect(counter?.upcasts?.incremented).toEqual({ formerly: ["Bumped"], merged: ["Raised"] });
    const lineage = lineageOf(checked.aggregates, "counter");
    expect([...lineage.keys()].toSorted()).toEqual(["Bumped", "Incremented", "Raised"]);
    const tallied = checked.readModels.tally?.projections.counter?.tallied;
    expect(projectionTriggers("tallied", tallied ?? { project })).toEqual(["Incremented"]);
    for (const copy of [
      counter?.policies.logOnIncremented?.module.on,
      counter?.upcasts?.incremented?.formerly,
      counter?.upcasts?.incremented?.merged,
      tallied?.on,
    ]) {
      expect(Object.isFrozen(copy)).toBe(true);
    }
  });

  it("keeps a module that exports no array as it is", () => {
    const registry = registryOf([], [], [], []);
    const checked = checkedLiterals(registry);
    expect(checked.aggregates.counter.policies.logOnce.module).toBe(
      registry.aggregates.counter.policies.logOnce.module,
    );
    expect(checked.readModels.tally.projections.counter.incremented).toBe(
      registry.readModels.tally.projections.counter.incremented,
    );
    expect(checkedLiterals({ aggregates: {}, readModels: {} })).toEqual({
      aggregates: {},
      readModels: {},
    });
  });
});
