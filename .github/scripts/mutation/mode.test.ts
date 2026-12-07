import { describe, expect, it } from "vitest";
import { MODES, parseMode } from "./mode.ts";

describe("parseMode", () => {
  it("takes every mode by its name", () => {
    expect(MODES.map((mode) => parseMode(mode))).toEqual(MODES);
  });

  it("refuses anything else, naming the modes there are", () => {
    expect(() => parseMode("everything")).toThrow(
      'Unknown mode "everything": one of regressions, incremental, full',
    );
    expect(() => parseMode(undefined)).toThrow("Unknown mode");
  });
});
