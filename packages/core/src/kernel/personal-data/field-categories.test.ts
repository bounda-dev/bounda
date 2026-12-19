import { describe, expect, it } from "vitest";
import type { AggregatesRuntime, CommandOf } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processAggregateType } from "../process/lifecycle.ts";
import { commandOwner, eventOwner } from "./field-categories.ts";

const aggregates = {
  byName: {
    customer: {
      identity: "client",
      lineage: new Map([["OrderPlaced", { identity: "Ordered" }]]),
    },
  },
} as unknown as Pick<AggregatesRuntime, "byName">;
const processes = {
  byName: { "customer.signup": { identity: "client.onboarding" } },
} as unknown as Pick<ProcessesRuntime, "byName">;

describe("what the ids of fields start with", () => {
  it("names an event by the identities of its aggregate and type, whatever they are called now", () => {
    const owner = (aggregateType: string, type: string) =>
      eventOwner({ aggregates, processes }, { aggregateType, type });
    expect(owner("customer", "OrderPlaced")).toBe("event:client.Ordered");
    expect(owner("customer", "Moved")).toBe("event:client.Moved");
    expect(owner("gone", "OrderPlaced")).toBeNull();
  });

  it("names a lifecycle event by its process, whose state its fields are", () => {
    const owner = (process: string) =>
      eventOwner(
        { aggregates, processes },
        { aggregateType: processAggregateType(process), type: "ProcessStarted" },
      );
    expect(owner("customer.signup")).toBe("process:client.onboarding");
    expect(owner("customer.gone")).toBeNull();
  });

  it("names a command by the identities of its aggregate and its own", () => {
    const of = { aggregate: { identity: "client" }, command: { identity: "remind" } };
    expect(commandOwner(of as unknown as CommandOf)).toBe("command:client.remind");
  });
});
