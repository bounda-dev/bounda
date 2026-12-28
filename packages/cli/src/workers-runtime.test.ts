import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveWorkersRuntime } from "./workers-runtime.ts";

const context = { conditions: [], importAttributes: {}, parentURL: undefined };

describe("resolveWorkersRuntime", () => {
  it("resolves the Workers runtime to a stand-in, and anything else as Node would", async () => {
    const passed: string[] = [];
    const next = (specifier: string) => {
      passed.push(specifier);
      return { url: `file:///${specifier}` };
    };
    const standIn = resolveWorkersRuntime("cloudflare:workers", context, next);
    expect(standIn).toMatchObject({ shortCircuit: true });
    expect(standIn.url).toMatch(/^data:text\/javascript,/);
    expect(passed).toEqual([]);
    expect(resolveWorkersRuntime("node:path", context, next)).toEqual({ url: "file:///node:path" });
    expect(passed).toEqual(["node:path"]);

    const runtime = (await import(/* @vite-ignore */ standIn.url)) as Record<string, unknown>;
    expect(Object.keys(runtime).sort()).toEqual([
      "DurableObject",
      "RpcStub",
      "RpcTarget",
      "WorkerEntrypoint",
      "WorkflowEntrypoint",
      "env",
      "waitUntil",
    ]);
    const { DurableObject } = runtime as {
      DurableObject: new (ctx: object, env: object) => object;
    };
    const ctx = {};
    const env = {};
    expect(new DurableObject(ctx, env)).toMatchObject({ ctx, env });
  });
});

describe("standInWorkersRuntime", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("node:module");
  });

  it("registers the hook once, however many commands of the process ask for it", async () => {
    const registerHooks = vi.fn();
    vi.doMock("node:module", () => ({ registerHooks }));
    const { resolveWorkersRuntime, standInWorkersRuntime } = await import("./workers-runtime.ts");
    standInWorkersRuntime();
    standInWorkersRuntime();
    expect(registerHooks.mock.calls).toEqual([[{ resolve: resolveWorkersRuntime }]]);
  });

  // On Bun its global cannot be replaced, nor need it be: the commands' own tests go through it.
  it.skipIf(process.versions.bun !== undefined)(
    "stands in through a plugin of Bun, which has no such hook",
    async () => {
      vi.doMock("node:module", () => ({ registerHooks: undefined }));
      const module = vi.fn();
      const plugin = vi.fn(({ setup }: { setup: (build: object) => void }) => setup({ module }));
      vi.stubGlobal("Bun", { plugin });
      const { standInWorkersRuntime } = await import("./workers-runtime.ts");
      standInWorkersRuntime();
      standInWorkersRuntime();
      expect(plugin).toHaveBeenCalledOnce();
      expect(module.mock.calls).toEqual([["cloudflare:workers", expect.any(Function)]]);
      const load = module.mock.calls[0]?.[1] as () => Promise<object>;
      expect(await load()).toMatchObject({
        loader: "object",
        exports: { DurableObject: expect.any(Function), env: {} },
      });
    },
  );
});
