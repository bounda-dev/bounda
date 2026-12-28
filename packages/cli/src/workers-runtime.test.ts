import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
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

  // On Bun its global cannot be replaced, nor need it be: the test below goes through it.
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
      const load = module.mock.calls[0]?.[1] as () => object;
      expect(load()).toEqual({
        loader: "js",
        contents: expect.stringContaining("export class DurableObject"),
      });
    },
  );

  // Out of Vitest, which resolves the import itself, in whichever runtime runs the tests.
  it("lets a module that imports the Workers runtime load", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-workers-runtime-"));
    try {
      const imports = join(directory, "object.mjs");
      await writeFile(
        imports,
        'import { DurableObject, env } from "cloudflare:workers";\nclass Mine extends DurableObject {}\nconsole.log(JSON.stringify([new Mine(1, 2), env]));\n',
      );
      const main = join(directory, "main.mjs");
      const standIn = pathToFileURL(join(import.meta.dirname, "workers-runtime.ts")).href;
      await writeFile(
        main,
        `import { standInWorkersRuntime } from ${JSON.stringify(standIn)};\nstandInWorkersRuntime();\nawait import(${JSON.stringify(pathToFileURL(imports).href)});\n`,
      );
      const { stdout } = await promisify(execFile)(process.execPath, [main]);
      expect(JSON.parse(stdout)).toEqual([{ ctx: 1, env: 2 }, {}]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
