import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { GenerateReport } from "./generate.ts";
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

  it("follows the modules outside domain/ and read/ that shape a state, through types too", async () => {
    const root = await project();
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib/money.ts"), 'export type { Cents } from "./cents.ts";\n');
    await writeFile(join(root, "lib/cents.ts"), "export type Cents = number;\n");
    await writeFile(
      join(root, "domain/order/order-paid.ts"),
      `import type { Cents } from "../../lib/money.ts";\n${EVENT}`,
    );
    const { reports, controller, watching } = begin(root);
    // The first run, and the one once the watch of lib/ listens.
    await vi.waitFor(() => expect(reports.length).toBeGreaterThanOrEqual(2), onDisk);
    const before = reports.length;
    await writeFile(join(root, "lib/cents.ts"), "export type Cents = bigint;\n");
    await vi.waitFor(() => expect(reports.length).toBeGreaterThan(before), onDisk);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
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
