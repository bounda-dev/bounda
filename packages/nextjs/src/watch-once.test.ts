import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WatchArgs } from "@bounda-dev/cli";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedGeneration } from "./generation.ts";
import { watchOnce } from "./watch-once.ts";

const cli = vi.hoisted(() => ({
  watch: undefined as undefined | ((args: WatchArgs) => Promise<void>),
  watching: [] as Promise<void>[],
  testEnded: new AbortController(),
}));
vi.mock("@bounda-dev/cli", async (original) => {
  const actual = await original<typeof import("@bounda-dev/cli")>();
  // Each watch on disk ends with its test: a run still to come would write in the next one's terminal.
  const onDisk = (args: WatchArgs): Promise<void> => {
    const signal = AbortSignal.any([args.signal, cli.testEnded.signal]);
    const watching = actual.watch({ ...args, signal });
    cli.watching.push(watching);
    return watching;
  };
  return { ...actual, watch: vi.fn((args: WatchArgs) => (cli.watch ?? onDisk)(args)) };
});

const { watch } = await import("@bounda-dev/cli");
const EVENT = "export const evolve = () => ({ paid: true });\n";
const onDisk = { timeout: 10_000 };
const directories: string[] = [];
let written: string[];

beforeEach(() => {
  written = [];
  vi.mocked(watch).mockClear();
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
});

afterEach(async () => {
  cli.watch = undefined;
  cli.testEnded.abort();
  await Promise.allSettled(cli.watching.splice(0));
  cli.testEnded = new AbortController();
});

afterAll(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

const project = async (files: Readonly<Record<string, string>> = {}) => {
  const root = await mkdtemp(join(tmpdir(), "bounda-watch-once-"));
  directories.push(root);
  const write = async (path: string, content = EVENT) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await write("tsconfig.json", "{}");
  await write("domain/order/order-placed.ts");
  for (const [path, content] of Object.entries(files)) await write(path, content);
  const registry = () => readFile(join(root, ".bounda/registry.ts"), "utf8");
  return { root, write, registry };
};

describe("watchOnce", { timeout: 30_000 }, () => {
  it("generates, and again on each change, from one watch", async () => {
    const { root, write, registry } = await project();
    await Promise.all([watchOnce(root), watchOnce(root)]);
    expect(watch).toHaveBeenCalledOnce();
    expect(await registry()).toContain("order-placed.ts");
    await write("domain/order/order-paid.ts");
    await vi.waitFor(async () => expect(await registry()).toContain("order-paid.ts"), onDisk);
    expect(written.join("")).toBe("");
  });

  it("rejects with the convention the first run finds broken, and says a later one", async () => {
    const broken = await project({ "domain/order/Order_Paid.ts": EVENT });
    await expect(watchOnce(broken.root)).rejects.toThrow(
      /^\[bounda\] error: 1 problem in the project layout\n {2}domain\/order\/Order_Paid\.ts: /,
    );
    const { root, write } = await project();
    await watchOnce(root);
    await write("domain/order/Order_Paid.ts");
    await vi.waitFor(
      () =>
        expect(written.join("")).toMatch(
          /^\[bounda\] error: 1 problem [\s\S]*Order_Paid[\s\S]*\n$/,
        ),
      onDisk,
    );
  });

  it("rejects when the first run fails outright", async () => {
    const { root } = await project({ ".bounda": "not a directory" });
    await expect(watchOnce(root)).rejects.toThrow(".bounda");
    expect(written).toEqual([]);
  });
});

// A watch the test speaks for.
const spoken = async (root: string) => {
  const stopped = Promise.withResolvers<void>();
  let args: WatchArgs | undefined;
  cli.watch = (given) => {
    args = given;
    given.onStart?.();
    given.onReport({ written: [], unchanged: [], removed: [], warnings: [] });
    return stopped.promise;
  };
  await watchOnce(root);
  return { watching: args as unknown as WatchArgs, stopped };
};

describe("watchOnce, what the terminal reads", () => {
  it("says a warning when it appears, not on every run", async () => {
    const { watching } = await spoken((await project()).root);
    const warned = {
      written: [],
      unchanged: [],
      removed: [],
      warnings: [{ module: "order", message: "untyped" }],
    };
    watching.onReport(warned);
    watching.onReport(warned);
    expect(written).toEqual([expect.stringMatching(/^\[bounda\] warning: [\s\S]*untyped/)]);
    watching.onReport({ ...warned, warnings: [] });
    watching.onReport(warned);
    expect(written.filter((text) => text.includes("untyped"))).toHaveLength(2);
  });

  it("says why a run failed, that changes may be missed and that the watch ended", async () => {
    const { watching, stopped } = await spoken((await project()).root);
    watching.onError(new Error("disk full"));
    watching.onError("odd");
    watching.onUnconfirmed?.();
    stopped.reject(new Error("too many files"));
    await vi.waitFor(() => expect(written).toHaveLength(4));
    expect(written).toEqual([
      "[bounda] disk full\n",
      "[bounda] odd\n",
      expect.stringContaining("may need next dev restarted"),
      "[bounda] stopped watching the project, restart next dev: too many files\n",
    ]);
  });
});

describe("the generation an evaluation waits for", () => {
  const upToDate = (reached: readonly string[] = []) => sharedGeneration()?.(reached);

  it("is the watch's last run while that read what there is", async () => {
    const { root, write, registry } = await project();
    await write(".bounda/registry.ts", "as the watch wrote it");
    await spoken(root);
    expect(await upToDate([join(root, ".bounda/registry.ts")])).toBe(true);
    expect(await registry()).toBe("as the watch wrote it");
  });

  it("is a run of its own for a change the watch has yet to hear of, once", async () => {
    const { root, write, registry } = await project();
    await spoken(root);
    await write("domain/order/order-paid.ts");
    expect(await Promise.all([upToDate(), upToDate()])).toEqual([true, true]);
    expect(await registry()).toContain("order-paid.ts");
    await write(".bounda/registry.ts", "kept");
    expect(await upToDate()).toBe(true);
    expect(await registry()).toBe("kept");
  });

  it("is one too for a module the watch does not look at", async () => {
    const { root, write, registry } = await project();
    await spoken(root);
    await write("lib/money.ts");
    expect(await upToDate([join(root, "lib/money.ts")])).toBe(true);
    expect(await registry()).toContain("order-placed.ts");
  });

  it("waits for a run in progress, and is false after one that failed", async () => {
    const { root, write } = await project();
    const { watching } = await spoken(root);
    watching.onStart?.();
    const settled = vi.fn();
    const waiting = upToDate()?.then(settled);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).not.toHaveBeenCalled();
    watching.onReport({ written: [], unchanged: [], removed: [], warnings: [] });
    await waiting;
    expect(settled).toHaveBeenCalledWith(true);
    watching.onStart?.();
    watching.onError(new Error("broken"));
    expect(await upToDate()).toBe(false);
    await write("domain/order/Order_Paid.ts");
    expect(await upToDate()).toBe(false);
  });
});
