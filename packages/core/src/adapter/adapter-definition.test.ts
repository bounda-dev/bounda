import { describe, expect, it } from "vitest";
import { memory } from "../memory/index.ts";
import { isAdapterDefinition } from "./adapter-definition.ts";

describe("isAdapterDefinition", () => {
  it("tells an adapter's definition from anything else a configuration may hold", () => {
    expect(isAdapterDefinition(memory())).toBe(true);
    for (const value of [
      undefined,
      null,
      "bounda-adapter",
      Object.assign(function called() {}, { kind: "bounda-adapter" }),
      { name: "of no kind" },
      { kind: "bounda-adapter" },
      { kind: "another", name: "named" },
    ]) {
      expect(isAdapterDefinition(value)).toBe(false);
    }
  });
});
