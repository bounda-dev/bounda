import { afterEach, describe, expect, it, vi } from "vitest";
import type { NeededRegistryFunction } from "./needed-registry.ts";
import { createReload } from "./reload.ts";

afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("bounda.nextjs:evaluations"));
});

interface EvaluationOptions {
  readonly registry?: string;
  readonly environment?: string;
  readonly neededRegistry?: NeededRegistryFunction;
}

const evaluate = (
  modules: string | undefined,
  { registry = "r1", environment = "e1", neededRegistry }: EvaluationOptions = {},
) => {
  const takeOver = vi.fn();
  const reload = createReload({
    version: modules === undefined ? undefined : { registry, modules },
    environment,
    neededRegistry,
    takeOver,
  });
  return { reload, takeOver };
};

describe("createReload", () => {
  it("keeps the running app while nothing it was booted from changes", async () => {
    const neededRegistry = vi.fn(async () => "r1");
    for (let route = 0; route < 3; route += 1) {
      const { reload, takeOver } = evaluate("a", { neededRegistry });
      await reload();
      expect(takeOver).not.toHaveBeenCalled();
    }
    expect(neededRegistry).not.toHaveBeenCalled();
  });

  it("takes over once per version, going back to an earlier one included", async () => {
    await evaluate("a").reload();
    for (const modules of ["b", "a"]) {
      const { reload, takeOver } = evaluate(modules);
      await Promise.all([reload(), reload()]);
      await reload();
      expect(takeOver).toHaveBeenCalledOnce();
    }
  });

  it("takes over for another environment", async () => {
    await evaluate("a").reload();
    const { reload, takeOver } = evaluate("a", { environment: "e2" });
    await reload();
    expect(takeOver).toHaveBeenCalledOnce();
  });

  it("does not hand the app back to an evaluation older than the one it runs", async () => {
    const old = evaluate("a");
    await old.reload();
    await evaluate("b").reload();
    await old.reload();
    expect(old.takeOver).not.toHaveBeenCalled();
    // One of the same version keeps those before it from taking over too.
    const between = evaluate("c");
    await evaluate("b").reload();
    await between.reload();
    expect(between.takeOver).not.toHaveBeenCalled();
  });

  it("leaves the running app while the project needs another registry, or cannot be generated", async () => {
    await evaluate("a").reload();
    const needed = vi.fn<NeededRegistryFunction>(async () => "r2");
    const { reload, takeOver } = evaluate("b", { neededRegistry: needed });
    await reload();
    needed.mockResolvedValue(undefined);
    await reload();
    expect(takeOver).not.toHaveBeenCalled();
    needed.mockResolvedValue("r1");
    await reload();
    expect(takeOver).toHaveBeenCalledOnce();
  });

  it("takes over once when two evaluations of the same change wait for the generator", async () => {
    await evaluate("a").reload();
    const generated = Promise.withResolvers<string>();
    const neededRegistry = () => generated.promise;
    const page = evaluate("b", { neededRegistry });
    const route = evaluate("b", { neededRegistry });
    const both = Promise.all([page.reload(), route.reload()]);
    generated.resolve("r1");
    await both;
    expect(page.takeOver.mock.calls.length + route.takeOver.mock.calls.length).toBe(1);
  });

  it("counts every evaluation as a change when the bundler gives no version", async () => {
    const neededRegistry = vi.fn(async () => "r1");
    await evaluate(undefined, { neededRegistry }).reload();
    const { reload, takeOver } = evaluate(undefined, { neededRegistry });
    await reload();
    await reload();
    expect(takeOver).toHaveBeenCalledOnce();
    expect(neededRegistry).not.toHaveBeenCalled();
  });
});
