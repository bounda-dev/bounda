import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { watch } from "./generate/generate-on-change.ts";
import { EXIT_OK, runCli } from "./run.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    watch: async function* (
      _path: string,
      options: { readonly signal?: AbortSignal },
    ): AsyncGenerator<never> {
      await new Promise<void>((resolve) =>
        options.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  };
});

const temporary: string[] = [];

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

const capture = () => {
  const chunks: string[] = [];
  return {
    text: () => chunks.join(""),
    write: (text: string) => {
      chunks.push(text);
    },
  };
};

it("warns when the file system reports no change, and still generates and watches", async () => {
  const root = await mkdtemp(join(tmpdir(), "bounda-cli-"));
  temporary.push(root);
  await mkdir(join(root, "app/domain"), { recursive: true });
  const controller = new AbortController();
  const stdout = capture();
  const stderr = capture();
  const running = runCli({
    argv: ["generate", "--no-infer", "--watch"],
    cwd: root,
    stdout,
    stderr,
    signal: controller.signal,
  });
  await vi.waitFor(
    () =>
      expect(stderr.text()).toContain(
        "watching app/, bounda.personal-data.ts and bounda.audit.ts for changes",
      ),
    {
      timeout: 5_000,
    },
  );
  expect(stderr.text()).toBe(
    "warning: the file system has not reported a change under app/ or at the project root; watching may miss changes\nwatching app/, bounda.personal-data.ts and bounda.audit.ts for changes\n",
  );
  expect(stdout.text()).toContain("3 files (3 written");
  await stat(join(root, ".bounda/registry.ts"));
  controller.abort();
  expect(await running).toBe(EXIT_OK);
});

it("tells the host that calls watch, and still generates", async () => {
  const root = await mkdtemp(join(tmpdir(), "bounda-cli-"));
  temporary.push(root);
  await mkdir(join(root, "domain"));
  const controller = new AbortController();
  const called: string[] = [];
  const watching = watch({
    root,
    appDir: ".",
    inferState: false,
    onReport: () => called.push("report"),
    onError: () => called.push("error"),
    onUnconfirmed: () => called.push("unconfirmed"),
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(called).toEqual(["unconfirmed", "report"]), { timeout: 5_000 });
  controller.abort();
  await expect(watching).resolves.toBeUndefined();
});
