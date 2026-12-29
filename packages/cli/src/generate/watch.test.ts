import type { watch as watchDirectory } from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFixedClock } from "@bounda-dev/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { watchFromFirstRun, watchProject } from "./watch.ts";

const temporary: string[] = [];

const project = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-watch-"));
  temporary.push(root);
  await mkdir(join(root, "app/domain/order/+types"), { recursive: true });
  return root;
};

const drained = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// A write to disk can stall for seconds on a slow runner (Windows CI), so a wait that depends on
// one gets this long, and a test, which may make many, a multiple of it.
const DISK_MS = 10_000;

const onDisk = { timeout: DISK_MS };

const testOnDisk = { timeout: 3 * DISK_MS };

const unheard = async (clock: ReturnType<typeof createFixedClock>, writes: number) => {
  for (let write = 0; write < writes; write += 1) {
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    clock.advance(50);
  }
};

const cookies = async (directory: string): Promise<string[]> =>
  (await readdir(directory)).filter((name) => name.startsWith(".bounda-watch-"));

const cookieIn = (directory: string): Promise<string> =>
  vi.waitFor(async () => {
    const [cookie] = await cookies(directory);
    if (cookie === undefined) throw new Error(`no cookie in ${directory} yet`);
    return cookie;
  }, onDisk);

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

type WatchEvent = { readonly eventType: string; readonly filename: string | Buffer | null };

interface WatchOptions {
  readonly recursive?: boolean;
  readonly signal?: AbortSignal;
}

interface FakeWatcher {
  readonly watch: typeof watchDirectory;
  // To the watcher of the app directory, the first, unless another is named.
  readonly emit: (filename: string | null, at?: number, eventType?: string) => void;
  readonly end: (error?: Error, at?: number) => void;
  readonly hearCookie: () => Promise<string>;
  readonly calls: { path: string; options: WatchOptions }[];
}

const abortError = (): Error => {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
};

const fakeWatcher = (aborted: () => Error = abortError): FakeWatcher => {
  const calls: FakeWatcher["calls"] = [];
  const pushes: ((item: WatchEvent | { readonly error: Error | undefined }) => void)[] = [];
  const pushTo = (at: number) => {
    const push = pushes[at];
    if (push === undefined) throw new Error(`no watcher ${at}`);
    return push;
  };
  return {
    watch: ((path: string, options: WatchOptions) => {
      calls.push({ path, options });
      const queue: (WatchEvent | { readonly error: Error | undefined })[] = [];
      let wake: (() => void) | undefined;
      const push = (item: (typeof queue)[number]) => {
        queue.push(item);
        wake?.();
      };
      pushes.push(push);
      options.signal?.addEventListener("abort", () => push({ error: aborted() }), {
        once: true,
      });
      async function* events(): AsyncGenerator<WatchEvent> {
        for (;;) {
          const next = queue.shift();
          if (next === undefined) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            continue;
          }
          if ("error" in next) {
            if (next.error === undefined) return;
            throw next.error;
          }
          yield next;
        }
      }
      return events();
    }) as unknown as typeof watchDirectory,
    emit: (filename, at = 0, eventType = "rename") => pushTo(at)({ eventType, filename }),
    end: (error, at = 0) => pushTo(at)({ error }),
    hearCookie: async () => {
      const cookie = await cookieIn(calls[0]?.path ?? "");
      for (const push of pushes) push({ eventType: "rename", filename: cookie });
      return cookie;
    },
    calls,
  };
};

interface StartOverrides {
  readonly appDir?: string;
  readonly throwOn?: number;
  readonly throwUnconfirmed?: boolean;
}

const start = async (watcher: FakeWatcher, overrides: StartOverrides = {}) => {
  const root = await project();
  if (overrides.appDir === ".") await mkdir(join(root, "domain/order"), { recursive: true });
  let runs = 0;
  let listened = 0;
  let unconfirmed = 0;
  const errors: unknown[] = [];
  const controller = new AbortController();
  const clock = createFixedClock();
  const watching = watchProject({
    root,
    ...(overrides.appDir === undefined ? {} : { appDir: overrides.appDir }),
    signal: controller.signal,
    debounceMs: 10,
    clock,
    watch: watcher.watch,
    onChange: async () => {
      runs += 1;
      if (runs === overrides.throwOn) throw new Error("boom");
    },
    onError: (error) => errors.push(error),
    onListening: () => {
      listened += 1;
    },
    onUnconfirmed: () => {
      unconfirmed += 1;
      if (overrides.throwUnconfirmed === true) throw new Error("no warning");
    },
  });
  return {
    root,
    watching,
    controller,
    clock,
    runs: () => runs,
    listened: () => listened,
    unconfirmed: () => unconfirmed,
    errors,
  };
};

const harness = async (watcher: FakeWatcher, overrides: StartOverrides = {}) => {
  const started = await start(watcher, overrides);
  await watcher.hearCookie();
  await vi.waitFor(() => expect(started.listened()).toBe(1), onDisk);
  return started;
};

describe("watchProject", testOnDisk, () => {
  it("watches <root>/<appDir> recursively and the root itself alone until the signal aborts, app/ by default", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller } = await start(watcher);
    expect(watcher.calls.map(({ path, options }) => [path, options.recursive])).toEqual([
      [join(root, "app"), true],
      [root, false],
    ]);
    expect(watcher.calls.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(watcher.calls.map(({ options }) => options.signal?.aborted)).toEqual([true, true]);

    const custom = fakeWatcher();
    const other = await project();
    await mkdir(join(other, "src"));
    const watchingCustom = watchProject({
      root: other,
      appDir: "src",
      signal: new AbortController().signal,
      watch: custom.watch,
      onChange: async () => undefined,
    });
    expect(custom.calls.map(({ path }) => path)).toEqual([join(other, "src"), other]);
    await custom.hearCookie();
    custom.end(abortError());
    await watchingCustom;
  });

  it("writes a cookie until it hears it back, removes it, and then says it is listening", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, runs, listened } = await start(watcher);
    const app = join(root, "app");
    const cookie = await cookieIn(app);
    expect(cookie).toMatch(/^\.bounda-watch-[0-9a-f-]{36}$/);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    await rm(join(app, cookie));
    clock.advance(49);
    await drained();
    expect(await cookies(app)).toEqual([]);
    clock.advance(1);
    await vi.waitFor(() => stat(join(app, cookie)), onDisk);
    expect(await cookies(root)).toEqual([cookie]);
    expect(listened()).toBe(0);

    watcher.emit(cookie);
    await drained();
    expect(listened()).toBe(0);
    watcher.emit(cookie, 1);
    await vi.waitFor(() => expect(listened()).toBe(1), onDisk);
    expect(await cookies(app)).toEqual([]);
    expect(await cookies(root)).toEqual([]);
    expect(clock.pending()).toBe(0);
    watcher.emit(cookie);
    await drained();
    expect(clock.pending()).toBe(0);
    expect(listened()).toBe(1);
    expect(runs()).toBe(0);
    controller.abort();
    await watching;
  });

  it("writes the cookie again only where its watch has not heard it yet", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, listened } = await start(watcher);
    const app = join(root, "app");
    const cookie = await cookieIn(app);
    watcher.emit(cookie);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    await rm(join(app, cookie));
    await rm(join(root, cookie));
    clock.advance(50);
    await vi.waitFor(() => stat(join(root, cookie)), onDisk);
    expect(await cookies(app)).toEqual([]);
    watcher.emit(cookie, 1);
    await vi.waitFor(() => expect(listened()).toBe(1), onDisk);
    controller.abort();
    await watching;
  });

  it("gives each watch a cookie of its own", async () => {
    const root = await project();
    const controller = new AbortController();
    const watchings = [fakeWatcher(), fakeWatcher()].map((watcher) =>
      watchProject({
        root,
        signal: controller.signal,
        watch: watcher.watch,
        onChange: async () => undefined,
      }),
    );
    await vi.waitFor(async () => expect(await cookies(join(root, "app"))).toHaveLength(2), onDisk);
    controller.abort();
    await Promise.all(watchings);
  });

  it("removes the cookie and does not say it is listening when it ends first", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, listened } = await start(watcher);
    const app = join(root, "app");
    await cookieIn(app);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(await cookies(app)).toEqual([]);
    expect(clock.pending()).toBe(0);
    expect(listened()).toBe(0);
  });

  it("gives up after 20 writes without hearing the cookie, and goes on watching", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, runs, listened, unconfirmed } = await start(watcher);
    const app = join(root, "app");
    const cookie = await cookieIn(app);
    await unheard(clock, 19);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    expect(unconfirmed()).toBe(0);
    clock.advance(50);
    await vi.waitFor(() => expect(unconfirmed()).toBe(1), onDisk);
    expect(await cookies(app)).toEqual([]);
    expect(clock.pending()).toBe(0);
    expect(listened()).toBe(0);

    watcher.emit(cookie);
    await drained();
    expect(clock.pending()).toBe(0);
    watcher.emit("domain/order/a.ts");
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));
    expect(listened()).toBe(0);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("ends and rejects when the cookie cannot be written", async () => {
    const watcher = fakeWatcher();
    const { watching, listened } = await start(watcher, { appDir: "missing" });
    await expect(watching).rejects.toMatchObject({ code: "ENOENT" });
    expect(watcher.calls[0]?.options.signal?.aborted).toBe(true);
    expect(listened()).toBe(0);
  });

  it("ends and rejects when the cookie cannot be removed", async () => {
    const watcher = fakeWatcher();
    const { root, watching, listened } = await start(watcher);
    const cookie = await cookieIn(root);
    await cookieIn(join(root, "app"));
    await rm(join(root, cookie));
    await mkdir(join(root, cookie));
    await watcher.hearCookie();
    await expect(watching).rejects.toBeInstanceOf(Error);
    expect(listened()).toBe(0);
  });

  it("does not report a cookie it could not write once it has ended", async () => {
    const watcher = fakeWatcher();
    const { watching, controller } = await start(watcher, { appDir: "missing" });
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("says it is listening even when the cookie is gone by the time it hears it", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, listened } = await start(watcher);
    const app = join(root, "app");
    const cookie = await cookieIn(app);
    await rm(join(app, cookie));
    watcher.emit(cookie);
    watcher.emit(cookie, 1);
    await vi.waitFor(() => expect(listened()).toBe(1), onDisk);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("keeps watching with onChange alone, whether it listens or not, and when that throws", async () => {
    for (const hears of [true, false]) {
      const watcher = fakeWatcher();
      const clock = createFixedClock();
      const controller = new AbortController();
      let runs = 0;
      const root = await project();
      const watching = watchProject({
        root,
        signal: controller.signal,
        debounceMs: 10,
        clock,
        watch: watcher.watch,
        onChange: async () => {
          runs += 1;
          throw new Error("boom");
        },
      });
      if (hears) await watcher.hearCookie();
      else await unheard(clock, 20);
      await vi.waitFor(async () => expect(await cookies(root)).toEqual([]), onDisk);
      for (const expected of [1, 2]) {
        watcher.emit("domain/order/a.ts");
        await drained();
        clock.advance(10);
        await vi.waitFor(() => expect(runs).toBe(expected));
      }
      controller.abort();
      await expect(watching).resolves.toBeUndefined();
    }
  });

  it("passes what onListening throws to onError and keeps watching", async () => {
    const watcher = fakeWatcher();
    const errors: unknown[] = [];
    let runs = 0;
    const clock = createFixedClock();
    const controller = new AbortController();
    const watching = watchProject({
      root: await project(),
      signal: controller.signal,
      debounceMs: 10,
      clock,
      watch: watcher.watch,
      onChange: async () => {
        runs += 1;
      },
      onError: (error) => errors.push(error),
      onListening: () => {
        throw new Error("boom");
      },
    });
    await watcher.hearCookie();
    await vi.waitFor(() => expect(errors).toEqual([new Error("boom")]), onDisk);
    watcher.emit("domain/order/a.ts");
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs).toBe(1));
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("coalesces a burst into one onChange and ignores +types and .bounda", async () => {
    const watcher = fakeWatcher();
    const { watching, runs, clock } = await harness(watcher);
    watcher.emit("domain/order/a.ts");
    watcher.emit("domain/order/b.ts");
    watcher.emit(null);
    await drained();
    expect(clock.pending()).toBe(1);
    clock.advance(9);
    expect(clock.pending()).toBe(1);
    clock.advance(1);
    await vi.waitFor(() => expect(runs()).toBe(1));
    expect(clock.pending()).toBe(0);

    watcher.emit("domain/order/+types/a.ts");
    watcher.emit("domain/order/commands/+types/b.ts");
    watcher.emit(".bounda/types.ts");
    watcher.emit(".bounda");
    await drained();
    expect(clock.pending()).toBe(0);

    watcher.emit("domain\\order\\c.ts");
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));
    watcher.end(abortError());
    await expect(watching).resolves.toBeUndefined();
  });

  it("regenerates when a file the generator reads at the root changes, and for nothing else there", async () => {
    const watcher = fakeWatcher();
    const { watching, runs, clock } = await harness(watcher);
    watcher.emit("bounda.personal-data.ts", 1);
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));

    watcher.emit("package.json", 1);
    watcher.emit("app", 1);
    watcher.emit(".bounda", 1);
    watcher.emit(null, 1);
    await drained();
    expect(clock.pending()).toBe(0);

    watcher.emit("bounda.audit.ts", 1);
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));
    watcher.end(abortError());
    await expect(watching).resolves.toBeUndefined();
  });

  it("reports what onChange throws and keeps watching", async () => {
    const watcher = fakeWatcher();
    const { watching, runs, errors, clock } = await harness(watcher, { throwOn: 1 });
    watcher.emit("domain/order/a.ts");
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toEqual(new Error("boom"));
    watcher.emit("domain/order/b.ts");
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));
    expect(errors).toHaveLength(1);
    watcher.end(abortError());
    await watching;
  });

  it("stops on abort without running a pending change", async () => {
    const watcher = fakeWatcher();
    const { watching, runs, clock } = await harness(watcher);
    watcher.emit("domain/order/a.ts");
    await drained();
    expect(clock.pending()).toBe(1);
    watcher.end(abortError());
    await expect(watching).resolves.toBeUndefined();
    expect(clock.pending()).toBe(0);
    clock.advance(10);
    expect(runs()).toBe(0);
  });

  it("waits for a change in flight before it ends on abort", async () => {
    const watcher = fakeWatcher();
    const clock = createFixedClock();
    const release = Promise.withResolvers<void>();
    const timeline: string[] = [];
    const watching = watchProject({
      root: await project(),
      signal: new AbortController().signal,
      debounceMs: 10,
      clock,
      watch: watcher.watch,
      onChange: async () => {
        timeline.push("started");
        await release.promise;
        timeline.push("finished");
      },
    });
    await watcher.hearCookie();
    await vi.waitFor(() => expect(clock.pending()).toBe(0));
    watcher.emit("domain/order/a.ts");
    await drained();
    clock.advance(10);
    await drained();
    expect(timeline).toEqual(["started"]);
    const ended = watching.then(() => timeline.push("ended"));
    watcher.end(abortError());
    await drained();
    expect(timeline).toEqual(["started"]);
    release.resolve();
    await ended;
    expect(timeline).toEqual(["started", "finished", "ended"]);
  });

  it("rethrows a failure of either watcher, ending the other, and removes every cookie", async () => {
    for (const at of [0, 1]) {
      const watcher = fakeWatcher();
      const { root, watching } = await start(watcher);
      await cookieIn(join(root, "app"));
      watcher.end(new Error("disk gone"), at);
      await expect(watching).rejects.toMatchObject({ message: "disk gone" });
      expect(watcher.calls.map(({ options }) => options.signal?.aborted)).toEqual([true, true]);
      expect(await cookies(join(root, "app"))).toEqual([]);
      expect(await cookies(root)).toEqual([]);
    }
  });

  it("ends when either watcher ends, ending the other", async () => {
    for (const at of [0, 1]) {
      const watcher = fakeWatcher();
      const { watching } = await harness(watcher);
      watcher.end(undefined, at);
      await expect(watching).resolves.toBeUndefined();
      expect(watcher.calls.map(({ options }) => options.signal?.aborted)).toEqual([true, true]);
    }
  });

  it("sees a change made right after it says it is listening, on the real file system", async () => {
    const root = await project();
    let runs = 0;
    const controller = new AbortController();
    const listening = Promise.withResolvers<void>();
    const watching = watchProject({
      root,
      signal: controller.signal,
      debounceMs: 50,
      onChange: async () => {
        runs += 1;
      },
      onListening: listening.resolve,
    });
    await listening.promise;
    expect(await cookies(join(root, "app"))).toEqual([]);
    expect(await cookies(root)).toEqual([]);
    await writeFile(join(root, "app/domain/order/a.ts"), "export {};\n");
    await vi.waitFor(() => expect(runs).toBeGreaterThanOrEqual(1), onDisk);
    const seen = runs;
    await writeFile(join(root, "bounda.audit.ts"), "export {};\n");
    await vi.waitFor(() => expect(runs).toBeGreaterThan(seen), onDisk);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });
});

describe("watchProject with domain/ and read/ at the project root", testOnDisk, () => {
  const atRoot = { appDir: "." };
  // The watchers of a project with `domain/` alone, in the order they start, and the next one.
  const ROOT = 0;
  const DOMAIN = 1;
  const READ = 2;

  const newCall = async (watcher: FakeWatcher, calls: number) => {
    await vi.waitFor(() => expect(watcher.calls).toHaveLength(calls), onDisk);
    return watcher.calls.at(-1);
  };

  it("watches read/ once it is created, and regenerates once more when that watch listens", async () => {
    const watcher = fakeWatcher();
    const { root, watching, runs, clock } = await harness(watcher, atRoot);
    const read = join(root, "read");
    await mkdir(read);
    watcher.emit("read", ROOT);
    const call = await newCall(watcher, 3);
    expect([call?.path, call?.options.recursive]).toEqual([read, true]);
    // The regeneration, and the wait for the cookie.
    await vi.waitFor(() => expect(clock.pending()).toBe(2), onDisk);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));
    watcher.emit(await cookieIn(read), READ);
    await vi.waitFor(async () => expect(await cookies(read)).toEqual([]), onDisk);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));

    watcher.emit("orders/view.ts", READ);
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(3));
    watcher.end(undefined, ROOT);
    await expect(watching).resolves.toBeUndefined();
    expect(watcher.calls.map(({ options }) => options.signal?.aborted)).toEqual([true, true, true]);
  });

  it("warns when the watch of a directory created later does not listen, and regenerates", async () => {
    const watcher = fakeWatcher();
    const { root, watching, runs, unconfirmed, clock } = await harness(watcher, atRoot);
    await mkdir(join(root, "read"));
    watcher.emit("read", ROOT);
    await vi.waitFor(() => expect(clock.pending()).toBe(2), onDisk);
    clock.advance(50);
    await unheard(clock, 19);
    await vi.waitFor(() => expect(unconfirmed()).toBe(1), onDisk);
    expect(await cookies(join(root, "read"))).toEqual([]);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));
    watcher.end(undefined, ROOT);
    await watching;
  });

  it("stops the watch of a deleted directory, and starts another when it is back", async () => {
    const watcher = fakeWatcher();
    const { root, watching, runs, clock } = await harness(watcher, atRoot);
    const domain = join(root, "domain");
    await rm(domain, { recursive: true });
    watcher.emit("domain", ROOT);
    await drained();
    expect(watcher.calls[DOMAIN]?.options.signal?.aborted).toBe(true);
    expect(watcher.calls).toHaveLength(2);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));

    await mkdir(domain);
    watcher.emit(null, ROOT);
    expect((await newCall(watcher, 3))?.path).toBe(domain);
    watcher.end(undefined, ROOT);
    await expect(watching).resolves.toBeUndefined();
  });

  it("goes on when the watch of a deleted directory fails, as Windows does", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, runs, clock } = await harness(watcher, atRoot);
    await rm(join(root, "domain"), { recursive: true });
    watcher.end(new Error("EPERM"), DOMAIN);
    await drained();
    watcher.emit("bounda.audit.ts", ROOT);
    await drained();
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("watches a deleted directory that is back by the time its watch fails", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller } = await harness(watcher, atRoot);
    const domain = join(root, "domain");
    await rename(domain, join(root, "old"));
    await mkdir(domain);
    watcher.end(new Error("EPERM"), DOMAIN);
    expect((await newCall(watcher, 3))?.path).toBe(domain);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("ignores the failure of a watch it has already replaced", async () => {
    const failures = [new Error("EPERM")];
    const watcher = fakeWatcher(() => failures.pop() ?? abortError());
    const { root, watching, controller } = await harness(watcher, atRoot);
    await rename(join(root, "domain"), join(root, "old"));
    await mkdir(join(root, "domain"));
    watcher.emit("domain", ROOT);
    await newCall(watcher, 3);
    await drained();
    expect(failures).toEqual([]);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("goes on when a directory becomes a file before its watch listens", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock } = await harness(watcher, atRoot);
    const read = join(root, "read");
    await mkdir(read);
    watcher.emit("read", ROOT);
    await cookieIn(read);
    await vi.waitFor(() => expect(clock.pending()).toBe(2), onDisk);
    await rm(read, { recursive: true });
    await writeFile(read, "");
    watcher.emit("read", ROOT);
    await drained();
    expect(watcher.calls[READ]?.options.signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watcher.calls[ROOT]?.options.signal?.aborted).toBe(false);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("passes what onUnconfirmed throws for a directory created later to onError, and regenerates", async () => {
    const watcher = fakeWatcher();
    const { root, watching, errors, runs, clock } = await harness(watcher, {
      ...atRoot,
      throwUnconfirmed: true,
    });
    await mkdir(join(root, "read"));
    watcher.emit("read", ROOT);
    await vi.waitFor(() => expect(clock.pending()).toBe(2), onDisk);
    clock.advance(50);
    await unheard(clock, 19);
    await vi.waitFor(() => expect(errors).toEqual([new Error("no warning")]), onDisk);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(2));
    watcher.end(undefined, ROOT);
    await watching;
  });

  it("watches a directory created before the root is heard, whose creation nothing reported", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, listened } = await start(watcher, atRoot);
    await cookieIn(root);
    await mkdir(join(root, "read"));
    await watcher.hearCookie();
    expect((await newCall(watcher, 3))?.path).toBe(join(root, "read"));
    await vi.waitFor(() => expect(listened()).toBe(1), onDisk);
    watcher.emit(await cookieIn(join(root, "read")), READ);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(clock.pending()).toBe(0);
  });

  it("listens without a directory that is a file by the time its cookie is written again", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, listened } = await start(watcher, atRoot);
    const cookie = await cookieIn(root);
    const domain = join(root, "domain");
    await cookieIn(domain);
    await vi.waitFor(() => expect(clock.pending()).toBe(1), onDisk);
    await rm(domain, { recursive: true });
    await writeFile(domain, "");
    clock.advance(50);
    watcher.emit(cookie, ROOT);
    await vi.waitFor(() => expect(listened()).toBe(1), onDisk);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("starts no watch for a directory whose creation it hears of once aborted", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock } = await harness(watcher, atRoot);
    await mkdir(join(root, "read"));
    watcher.emit("read", ROOT);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(watcher.calls).toHaveLength(2);
    expect(clock.pending()).toBe(0);
  });

  it("drops what the watch of a deleted directory still had to say", async () => {
    const watcher = fakeWatcher();
    const { root, watching, controller, clock, runs } = await harness(watcher, atRoot);
    await rm(join(root, "domain"), { recursive: true });
    watcher.emit("domain", ROOT);
    for (let event = 0; event < 50; event += 1) watcher.emit("order/a.ts", DOMAIN);
    await drained();
    expect(watcher.calls[DOMAIN]?.options.signal?.aborted).toBe(true);
    clock.advance(10);
    await vi.waitFor(() => expect(runs()).toBe(1));
    expect(clock.pending()).toBe(0);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("leaves no run pending for changes still unread when it ends", async () => {
    const watcher = fakeWatcher();
    const { watching, controller, clock, runs } = await harness(watcher, atRoot);
    for (let event = 0; event < 50; event += 1) watcher.emit("order/a.ts", DOMAIN);
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
    expect(clock.pending()).toBe(0);
    expect(runs()).toBe(0);
  });

  it("watches the root once, for both, when it is the application directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-watch-"));
    temporary.push(root);
    for (const directory of ["domain/order", "read", "node_modules/pkg", "app/orders"]) {
      await mkdir(join(root, directory), { recursive: true });
    }
    const watcher = fakeWatcher();
    const clock = createFixedClock();
    const controller = new AbortController();
    let runs = 0;
    const listening = Promise.withResolvers<void>();
    const watching = watchProject({
      root,
      appDir: ".",
      signal: controller.signal,
      debounceMs: 10,
      clock,
      watch: watcher.watch,
      onChange: async () => {
        runs += 1;
      },
      onListening: listening.resolve,
    });
    expect(watcher.calls.map(({ path, options }) => [path, options.recursive])).toEqual([
      [root, false],
      [join(root, "domain"), true],
      [join(root, "read"), true],
    ]);
    await watcher.hearCookie();
    await listening.promise;
    for (const name of ["node_modules", "app", ".next"]) watcher.emit(name, 0);
    await drained();
    expect(clock.pending()).toBe(0);
    for (const [index, [name, at]] of (
      [
        ["order/a.ts", 1],
        ["orders/view.ts", 2],
        ["bounda.audit.ts", 0],
      ] as const
    ).entries()) {
      watcher.emit(name, at);
      await drained();
      clock.advance(10);
      await vi.waitFor(() => expect(runs).toBe(index + 1));
    }
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });

  it("follows domain/ and read/ as they are deleted, created and moved into place, on the real file system", async () => {
    const root = await project();
    const domain = join(root, "domain");
    let runs = 0;
    const controller = new AbortController();
    const listening = Promise.withResolvers<void>();
    const watching = watchProject({
      root,
      appDir: ".",
      signal: controller.signal,
      debounceMs: 20,
      onChange: async () => {
        runs += 1;
      },
      onListening: listening.resolve,
    });
    await listening.promise;
    const seesA = async (write: () => Promise<unknown>) => {
      // What the last step set off is over, so the run counted is this one's.
      let settled = -1;
      while (settled !== runs) {
        settled = runs;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      await write();
      await vi.waitFor(() => expect(runs).toBeGreaterThan(settled), onDisk);
    };
    await seesA(() => mkdir(join(domain, "order"), { recursive: true }));
    await seesA(() => writeFile(join(domain, "order/a.ts"), "export {};\n"));
    await seesA(() => rm(domain, { recursive: true }));
    await seesA(() => mkdir(join(domain, "order"), { recursive: true }));
    await seesA(() => writeFile(join(domain, "order/b.ts"), "export {};\n"));
    await mkdir(join(root, "elsewhere/orders"), { recursive: true });
    await seesA(() => rename(join(root, "elsewhere"), join(root, "read")));
    await seesA(() => writeFile(join(root, "read/orders/view.ts"), "export {};\n"));
    controller.abort();
    await expect(watching).resolves.toBeUndefined();
  });
});

describe("watchFromFirstRun", testOnDisk, () => {
  const begin = async (watcher: FakeWatcher, firstRun: () => Promise<boolean>) => {
    const controller = new AbortController();
    const clock = createFixedClock();
    let changes = 0;
    let announced = 0;
    let firstRuns = 0;
    let unconfirmed = 0;
    const done = watchFromFirstRun({
      root: await project(),
      signal: controller.signal,
      debounceMs: 10,
      clock,
      watch: watcher.watch,
      firstRun: () => {
        firstRuns += 1;
        return firstRun();
      },
      onChange: async () => {
        changes += 1;
      },
      onUnconfirmed: () => {
        unconfirmed += 1;
      },
      onWatching: () => {
        announced += 1;
      },
    });
    return {
      done,
      controller,
      clock,
      changes: () => changes,
      announced: () => announced,
      firstRuns: () => firstRuns,
      unconfirmed: () => unconfirmed,
    };
  };

  const listening = async (watcher: FakeWatcher, run: { readonly firstRuns: () => number }) => {
    await watcher.hearCookie();
    await vi.waitFor(() => expect(run.firstRuns()).toBe(1), onDisk);
  };

  it("makes the first run once the watcher is listening, and announces once it goes on", async () => {
    const watcher = fakeWatcher();
    const run = await begin(watcher, async () => true);
    await cookieIn(watcher.calls[0]?.path ?? "");
    await drained();
    expect(run.firstRuns()).toBe(0);
    await listening(watcher, run);
    await vi.waitFor(() => expect(run.announced()).toBe(1));
    run.controller.abort();
    await expect(run.done).resolves.toBeUndefined();
  });

  it("holds a change made during the first run until that run is done", async () => {
    const watcher = fakeWatcher();
    const first = Promise.withResolvers<boolean>();
    const run = await begin(watcher, () => first.promise);
    await listening(watcher, run);
    watcher.emit("domain/order/a.ts");
    await drained();
    run.clock.advance(10);
    await drained();
    expect(run.clock.pending()).toBe(0);
    expect(run.changes()).toBe(0);
    first.resolve(true);
    await vi.waitFor(() => expect(run.changes()).toBe(1));
    run.controller.abort();
    await run.done;
  });

  it("ends at once when the first run does not go on, dropping the change it held", async () => {
    const watcher = fakeWatcher();
    const first = Promise.withResolvers<boolean>();
    const run = await begin(watcher, () => first.promise);
    await listening(watcher, run);
    watcher.emit("domain/order/a.ts");
    await drained();
    run.clock.advance(10);
    await drained();
    first.resolve(false);
    await expect(run.done).resolves.toBeUndefined();
    expect(run.announced()).toBe(0);
    expect(run.changes()).toBe(0);
  });

  it("ends the watch and rethrows when the first run rejects", async () => {
    const watcher = fakeWatcher();
    const run = await begin(watcher, async () => {
      throw new Error("boom");
    });
    const rejected = expect(run.done).rejects.toMatchObject({ message: "boom" });
    await listening(watcher, run);
    await rejected;
    expect(run.announced()).toBe(0);
    expect(watcher.calls[0]?.options.signal?.aborted).toBe(true);
  });

  it("reports a watcher that fails during the first run once that run is done", async () => {
    const watcher = fakeWatcher();
    const first = Promise.withResolvers<boolean>();
    const run = await begin(watcher, () => first.promise);
    await listening(watcher, run);
    watcher.end(new Error("disk gone"));
    await drained();
    first.resolve(true);
    await expect(run.done).rejects.toMatchObject({ message: "disk gone" });
    expect(run.announced()).toBe(0);
  });

  it("makes no first run when the signal aborts before the watcher is listening", async () => {
    const watcher = fakeWatcher();
    const run = await begin(watcher, async () => true);
    await cookieIn(watcher.calls[0]?.path ?? "");
    run.controller.abort();
    await expect(run.done).resolves.toBeUndefined();
    expect(run.firstRuns()).toBe(0);
    expect(run.announced()).toBe(0);
  });

  it("makes the first run once the watcher gives up confirming it is listening", async () => {
    const watcher = fakeWatcher();
    const run = await begin(watcher, async () => true);
    await unheard(run.clock, 19);
    await vi.waitFor(() => expect(run.clock.pending()).toBe(1), onDisk);
    expect(run.firstRuns()).toBe(0);
    run.clock.advance(50);
    await vi.waitFor(() => expect(run.announced()).toBe(1), onDisk);
    expect(run.unconfirmed()).toBe(1);
    expect(run.firstRuns()).toBe(1);
    run.controller.abort();
    await expect(run.done).resolves.toBeUndefined();
  });

  it("makes the first run without a listener for the warning", async () => {
    const watcher = fakeWatcher();
    const clock = createFixedClock();
    const controller = new AbortController();
    let firstRuns = 0;
    const done = watchFromFirstRun({
      root: await project(),
      signal: controller.signal,
      clock,
      watch: watcher.watch,
      firstRun: async () => {
        firstRuns += 1;
        return true;
      },
      onChange: async () => undefined,
      onWatching: () => undefined,
    });
    await unheard(clock, 20);
    await vi.waitFor(() => expect(firstRuns).toBe(1), onDisk);
    controller.abort();
    await expect(done).resolves.toBeUndefined();
  });

  it("still makes the first run when the watcher fails before it listens, then rethrows", async () => {
    const watcher = fakeWatcher();
    const run = await begin(watcher, async () => true);
    await cookieIn(watcher.calls[0]?.path ?? "");
    watcher.end(new Error("disk gone"));
    await expect(run.done).rejects.toMatchObject({ message: "disk gone" });
    expect(run.firstRuns()).toBe(1);
    expect(run.announced()).toBe(0);
  });
});
