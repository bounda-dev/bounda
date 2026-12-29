import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationFunction } from "./generation.ts";
import { createReload } from "./reload.ts";

// What the disk holds, by which an evaluation is compiled from it still or not.
let disk: string;

beforeEach(() => {
  disk = "a";
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("bounda.nextjs:evaluations"));
});

interface EvaluationOptions {
  readonly compiled?: string | undefined;
  readonly complete?: boolean;
  readonly environment?: string;
  readonly generation?: GenerationFunction;
}

// An evaluation of what the disk holds, unless it says otherwise.
const evaluate = (options: EvaluationOptions = {}) => {
  const { complete = true, environment = "e1", generation } = options;
  const compiled = "compiled" in options ? options.compiled : disk;
  const takeOver = vi.fn();
  const becomes = vi.fn();
  const reload = createReload({
    version: compiled === undefined ? undefined : { files: [["module.ts", compiled]], complete },
    environment,
    generation,
    isOnDisk: async ({ files }) => files[0]?.[1] === disk,
    takeOver: (replaces) => (replaces ? takeOver : becomes)(),
  });
  return { use: () => reload(async () => "app"), reload, takeOver, becomes };
};

describe("createReload", () => {
  it("keeps the running app while nothing it was booted from changes", async () => {
    const generation = vi.fn(async () => true);
    for (let route = 0; route < 3; route += 1) {
      const { use, takeOver, becomes } = evaluate({ generation });
      expect(await use()).toBe("app");
      expect(takeOver).not.toHaveBeenCalled();
      expect(becomes).toHaveBeenCalledTimes(route === 0 ? 1 : 0);
    }
    expect(generation).toHaveBeenCalledExactlyOnceWith(["module.ts"]);
  });

  it("takes over once per change", async () => {
    await evaluate().use();
    for (const change of ["b", "a"]) {
      disk = change;
      const { use, takeOver } = evaluate();
      await Promise.all([use(), use()]);
      await use();
      expect(takeOver).toHaveBeenCalledOnce();
    }
  });

  it("goes back to a change undone from an evaluation Next.js kept from before it", async () => {
    const page = evaluate();
    await page.use();
    disk = "b";
    await evaluate().use();
    await page.use();
    expect(page.takeOver).not.toHaveBeenCalled();
    disk = "a";
    await page.use();
    expect(page.takeOver).toHaveBeenCalledOnce();
  });

  it("takes over for another environment, which no evaluation from before it brings back", async () => {
    const page = evaluate();
    await page.use();
    const { use, takeOver } = evaluate({ environment: "e2" });
    await use();
    expect(takeOver).toHaveBeenCalledOnce();
    await page.use();
    expect(page.takeOver).not.toHaveBeenCalled();
  });

  it("leaves the running app until the project is generated, and the registry compiled", async () => {
    await evaluate().use();
    disk = "b";
    const generation = vi.fn<GenerationFunction>(async () => false);
    const { use, takeOver } = evaluate({ generation });
    expect(await use()).toBe("app");
    generation.mockImplementation(async () => {
      disk = "c";
      return true;
    });
    expect(await use()).toBe("app");
    expect(takeOver).not.toHaveBeenCalled();
    const next = evaluate();
    await next.use();
    expect(next.takeOver).toHaveBeenCalledOnce();
  });

  it("takes over once when two evaluations of one change wait for the generator", async () => {
    await evaluate().use();
    disk = "b";
    const generated = Promise.withResolvers<boolean>();
    const generation = () => generated.promise;
    const page = evaluate({ generation });
    const route = evaluate({ generation });
    const both = Promise.all([page.use(), route.use()]);
    generated.resolve(true);
    await both;
    expect(page.takeOver.mock.calls.length + route.takeOver.mock.calls.length).toBe(1);
  });

  it("boots nothing from an outdated evaluation when no app runs, as after a boot that failed", async () => {
    const down = new Error("database down");
    const first = evaluate();
    await expect(
      first.reload(async () => {
        throw down;
      }),
    ).rejects.toBe(down);
    const shared = vi.fn(async () => "app");
    disk = "b";
    await expect(first.reload(shared)).rejects.toThrow("The project changed while Next.js");
    expect(shared).not.toHaveBeenCalled();
    const second = evaluate();
    expect(await second.reload(shared)).toBe("app");
    // Undone, the change is one more.
    disk = "a";
    const third = evaluate();
    await third.use();
    expect(third.takeOver).toHaveBeenCalledOnce();
  });

  it("still takes over from the apps that run after another, as a second tenant's, failed", async () => {
    const first = evaluate();
    const slow = Promise.withResolvers<string>();
    const booting = first.reload(() => slow.promise);
    const down = () => Promise.reject(new Error("no database for globex"));
    await expect(first.reload(down)).rejects.toThrow("no database for globex");
    slow.resolve("acme");
    expect(await booting).toBe("acme");
    await expect(first.reload(down)).rejects.toThrow("no database for globex");
    // Asked first after the failure: nothing else has to notice that acme's still runs.
    disk = "b";
    const second = evaluate();
    await second.use();
    expect(first.takeOver).not.toHaveBeenCalled();
    expect(second.takeOver).toHaveBeenCalledOnce();
  });

  it("goes on with what took over while a boot from before it was failing", async () => {
    const first = evaluate();
    const slow = Promise.withResolvers<string>();
    const booting = first.reload(() => slow.promise);
    await vi.waitFor(() => expect(first.becomes).toHaveBeenCalledOnce());
    disk = "b";
    const second = evaluate();
    await second.use();
    slow.reject(new Error("wrong database"));
    await expect(booting).rejects.toThrow("wrong database");
    await second.use();
    expect(second.takeOver).toHaveBeenCalledOnce();
    expect(second.becomes).not.toHaveBeenCalled();
  });

  it("forgets a boot that failed though the environment has changed since", async () => {
    const first = evaluate();
    const booting = Promise.withResolvers<string>();
    const failed = first.reload(() => booting.promise);
    await vi.waitFor(() => expect(first.takeOver).not.toHaveBeenCalled());
    const outdated = evaluate({ environment: "e2" });
    disk = "b";
    booting.reject(new Error("wrong database"));
    await expect(failed).rejects.toThrow("wrong database");
    await expect(outdated.use()).rejects.toThrow("The project changed while Next.js");
  });

  it("boots from an evaluation of an earlier environment only when no app runs", async () => {
    const first = evaluate();
    const second = evaluate({ environment: "e2" });
    expect(await first.use()).toBe("app");
    await second.use();
    expect(second.takeOver).toHaveBeenCalledOnce();
    await first.use();
    expect(first.takeOver).not.toHaveBeenCalled();
  });

  it.each([
    ["the bundler gives no version", { compiled: undefined }],
    ["the version may lack a file", { complete: false }],
  ])("counts every evaluation as a change when %s, and never goes back", async (_when, options) => {
    const first = evaluate(options);
    await first.use();
    const second = evaluate(options);
    await second.use();
    await second.use();
    expect(second.takeOver).toHaveBeenCalledOnce();
    await first.use();
    expect(first.takeOver).not.toHaveBeenCalled();
  });
});
