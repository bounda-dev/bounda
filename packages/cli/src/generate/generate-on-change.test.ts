import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type GenerateReport, generate } from "./generate.ts";
import { type WatchArgs, watch } from "./generate-on-change.ts";
import { ConventionError } from "./problems.ts";

const DISK_MS = 10_000;

const onDisk = { timeout: DISK_MS };

const EVENT = "export const evolve = () => ({});\n";

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

const project = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-on-change-"));
  temporary.push(root);
  await mkdir(join(root, "domain/order"), { recursive: true });
  await writeFile(join(root, "domain/order/order-placed.ts"), EVENT);
  return root;
};

const begin = (root: string, overrides: Partial<WatchArgs> = {}) => {
  const reports: GenerateReport[] = [];
  const errors: unknown[] = [];
  const controller = new AbortController();
  const watching = watch({
    root,
    appDir: ".",
    inferState: false,
    onReport: (report) => reports.push(report),
    onError: (error) => errors.push(error),
    signal: controller.signal,
    ...overrides,
  });
  return { reports, errors, controller, watching };
};

describe("watch", { timeout: 3 * DISK_MS }, () => {
  it("reports the first run and one after each change, until the signal aborts", async () => {
    const root = await project();
    const { reports, errors, controller, watching } = begin(root);
    await vi.waitFor(() => expect(reports).toHaveLength(1), onDisk);
    expect(reports[0]?.written).toContain(join(root, "domain/order/+types/order-placed.ts"));
    await writeFile(join(root, "domain/order/order-paid.ts"), EVENT);
    await vi.waitFor(
      () =>
        expect(reports.flatMap(({ written }) => written)).toContain(
          join(root, "domain/order/+types/order-paid.ts"),
        ),
      onDisk,
    );
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(errors).toEqual([]);
  });

  it("says when each run starts, before it reads the project", async () => {
    const root = await project();
    const calls: string[] = [];
    const { controller, watching } = begin(root, {
      onStart: () => calls.push("start"),
      onReport: () => calls.push("report"),
      onError: () => calls.push("error"),
    });
    await vi.waitFor(() => expect(calls).toEqual(["start", "report"]), onDisk);
    await writeFile(join(root, "domain/order/Order_Paid.ts"), EVENT);
    await vi.waitFor(() => expect(calls.slice(2, 4)).toEqual(["start", "error"]), onDisk);
    controller.abort();
    await watching;
  });

  it("does not keep the process of its host running", async () => {
    const root = await project();
    const module = new URL("./generate-on-change.ts", import.meta.url).href;
    const script = `
      const { watch } = await import(${JSON.stringify(module)});
      const onReport = () => console.log("reported");
      const signal = new AbortController().signal;
      void watch({ root: ${JSON.stringify(root)}, appDir: ".", inferState: false, onReport, onError: console.error, signal });
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: DISK_MS },
    );
    expect(stdout).toContain("reported");
  });

  it("goes on after a broken convention, in the first run and in a later one", async () => {
    const root = await project();
    const misnamed = join(root, "domain/order/Order_Paid.ts");
    await writeFile(misnamed, EVENT);
    const { reports, errors, controller, watching } = begin(root);
    await vi.waitFor(() => expect(errors).toEqual([expect.any(ConventionError)]), onDisk);
    expect(reports).toEqual([]);
    await rm(misnamed);
    await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0), onDisk);
    await writeFile(misnamed, EVENT);
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(1), onDisk);
    expect(errors.at(-1)).toBeInstanceOf(ConventionError);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("rejects when the first run fails outright, without calling onError", async () => {
    const root = await project();
    await writeFile(join(root, ".bounda"), "not a directory\n");
    const { errors, watching } = begin(root);
    await expect(watching).rejects.toThrow(/\.bounda/);
    expect(errors).toEqual([]);
  });

  it("looks in app/ by default, and rejects when it is missing", async () => {
    const root = await project();
    const { appDir: _, ...args }: WatchArgs = {
      root,
      appDir: ".",
      onReport: () => undefined,
      onError: vi.fn(),
      signal: new AbortController().signal,
    };
    await expect(watch(args)).rejects.toMatchObject({ code: "ENOENT" });
    expect(args.onError).toHaveBeenCalledExactlyOnceWith(expect.any(ConventionError));
    expect(await stat(join(root, ".bounda")).catch(() => null)).toBeNull();
  });
});

describe("generate", () => {
  it("takes turns with the other runs on the project, so none meets the files of another half gone", async () => {
    const root = await project();
    const modules = ["a", "b", "c", "d"].map((name) => join(root, `domain/order/order-${name}.ts`));
    for (const path of modules) await writeFile(path, EVENT);
    const run = () => generate({ root, appDir: ".", inferState: false });
    await run();
    for (const path of modules) await rm(path);
    const reports = await Promise.all([run(), run(), run()]);
    expect(reports.map(({ removed }) => removed.length)).toEqual([4, 0, 0]);
  });

  it("goes on after a run that failed", async () => {
    const root = await project();
    const misnamed = join(root, "domain/order/Order_Paid.ts");
    await writeFile(misnamed, EVENT);
    const run = () => generate({ root, appDir: ".", inferState: false });
    await expect(run()).rejects.toThrow(ConventionError);
    await rm(misnamed);
    await expect(run()).resolves.toMatchObject({ warnings: expect.any(Array) });
  });
});
