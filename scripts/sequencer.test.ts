import { describe, expect, it } from "vitest";
import type { TestSpecification, Vitest } from "vitest/node";
import { CheapestFirst } from "../vitest.sequencer.ts";

interface File {
  readonly name: string;
  // What the last whole run took.
  readonly duration: number;
  // Its tests, undefined in a process that has not run the file yet.
  readonly tests?: number;
  readonly failed?: boolean;
}

const orderOf = async (files: readonly File[]): Promise<readonly string[]> => {
  const project = { name: "core", config: { isolate: true, sequence: { groupOrder: 0 } } };
  const results = new Map<unknown, unknown>();
  const specifications = files.map(({ name, duration, tests, failed = false }) => {
    const specification = {
      moduleId: name,
      project,
      testModule:
        tests === undefined
          ? undefined
          : { children: { allTests: () => Array.from({ length: tests }) } },
    };
    results.set(specification, { duration, failed });
    return specification as unknown as TestSpecification;
  });
  const ctx = {
    config: { bail: 1, sequence: {} },
    cache: { getTestSpecificationResult: (file: unknown) => results.get(file) },
  };
  const sorted = await new CheapestFirst(ctx as unknown as Vitest).sort(specifications);
  return sorted.map(({ moduleId }) => moduleId);
};

describe("CheapestFirst", () => {
  it("runs first what failed last, then the file whose tests cost least", async () => {
    expect(
      await orderOf([
        { name: "app", duration: 3_000, tests: 10 },
        { name: "unit", duration: 4_000, tests: 400 },
        { name: "failed", duration: 9_000, tests: 9, failed: true },
      ]),
    ).toEqual(["failed", "unit", "app"]);
  });

  it("leaves for last, not for first, the long files the process has yet to run", async () => {
    expect(
      await orderOf([
        { name: "app, not run here", duration: 30_000 },
        { name: "unit, not run here", duration: 5 },
        { name: "app", duration: 3_000, tests: 10 },
      ]),
    ).toEqual(["unit, not run here", "app", "app, not run here"]);
  });
});
