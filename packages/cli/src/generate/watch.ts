import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { rm, watch as watchDirectory, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Clock, systemClock } from "@bounda-dev/core";
import { AUDIT_FILE, PERSONAL_DATA_FILE, SOURCE_DIRECTORIES } from "./discover.ts";
import { isInGenerated } from "./write.ts";

export type WatchDirectoryFunction = typeof watchDirectory;

export interface WatchProjectArgs {
  readonly root: string;
  readonly appDir?: string;
  readonly onChange: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly onListening?: () => void;
  readonly onUnconfirmed?: () => void;
  readonly debounceMs?: number;
  readonly clock?: Clock;
  readonly signal: AbortSignal;
  readonly watch?: WatchDirectoryFunction;
}

export interface WatchProjectFunction {
  (args: WatchProjectArgs): Promise<void>;
}

const COOKIE_RETRY_MS = 50;

const COOKIE_ATTEMPTS = 20;

interface Watcher {
  readonly directory: string;
  // Whether it watches one of the generator's sources, which may come and go.
  readonly isSource: boolean;
  readonly events: AsyncIterator<{
    readonly eventType: string;
    readonly filename: string | Buffer | null;
  }>;
  readonly first: ReturnType<Watcher["events"]["next"]>;
  readonly heard: PromiseWithResolvers<void>;
  readonly detached: AbortController;
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === "AbortError";

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

export const watchProject: WatchProjectFunction = async ({
  root,
  appDir = "app",
  onChange,
  onError = () => undefined,
  onListening = () => undefined,
  onUnconfirmed = () => undefined,
  debounceMs = 100,
  clock = systemClock,
  signal,
  watch = watchDirectory,
}) => {
  const cookie = `.bounda-watch-${randomUUID()}`;
  // Aborted when the watch fails or any of its watchers ends, which ends the others.
  const stopped = new AbortController();
  const ended = Promise.withResolvers<void>();
  let over = false;
  let failure: { readonly error: unknown } | undefined;
  let cancelPending: (() => void) | undefined;
  let running: Promise<void> = Promise.resolve();
  const schedule = (): void => {
    if (over) return;
    cancelPending?.();
    cancelPending = clock.after(debounceMs, () => {
      running = running.then(onChange).catch(onError);
    });
  };
  const fail = (error: unknown): void => {
    if (over) return;
    failure ??= { error };
    stopped.abort();
  };
  const open = (directory: string, isSource: boolean): Watcher => {
    const detached = new AbortController();
    const events = watch(directory, {
      recursive: isSource,
      signal: AbortSignal.any([signal, stopped.signal, detached.signal]),
    })[Symbol.asyncIterator]();
    // A watcher starts on its first `next`, so each one is started before any cookie goes out.
    const first = events.next();
    return { directory, isSource, events, first, heard: Promise.withResolvers(), detached };
  };
  // A source that is gone has nothing to hear.
  const writeCookie = async ({ directory, isSource, heard }: Watcher): Promise<void> => {
    try {
      await writeFile(join(directory, cookie), "");
    } catch (error) {
      if (!isSource || isDirectory(directory)) throw error;
      heard.resolve();
    }
  };
  // The operating system may start listening late and miss earlier changes (FSEvents on macOS
  // does), so a cookie file is written into each watched directory until its watch hears it back.
  const listen = async (watchers: readonly Watcher[]): Promise<boolean> => {
    const unheard = new Set(watchers);
    for (const watcher of watchers) void watcher.heard.promise.then(() => unheard.delete(watcher));
    const heard = Promise.all(watchers.map((watcher) => watcher.heard.promise));
    try {
      for (let attempt = 1; attempt <= COOKIE_ATTEMPTS; attempt += 1) {
        await Promise.all([...unheard].map(writeCookie));
        const retry = Promise.withResolvers<"retry">();
        const cancelRetry = clock.after(COOKIE_RETRY_MS, () => retry.resolve("retry"));
        const outcome = await Promise.race([heard, ended.promise, retry.promise]);
        cancelRetry();
        if (outcome !== "retry") return true;
      }
      return false;
    } finally {
      await Promise.all(
        watchers.map(({ directory }) => rm(join(directory, cookie), { force: true })),
      );
    }
  };

  const appDirectory = resolve(join(root, appDir));
  const rootDirectory = resolve(root);
  // The project root may hold `node_modules`, and the application directory be that root, so
  // neither is watched beyond its own entries; only the sources are watched whole.
  const parents = [
    open(appDirectory, false),
    ...(appDirectory === rootDirectory ? [] : [open(rootDirectory, false)]),
  ];
  const attached = new Map<string, Watcher>();
  // Whatever has to finish before the watch is over, beside its parents.
  const background: Promise<void>[] = [];
  const attach = (source: string): Watcher | undefined => {
    const directory = join(appDirectory, source);
    if (stopped.signal.aborted || signal.aborted || !isDirectory(directory)) return undefined;
    const watcher = open(directory, true);
    attached.set(source, watcher);
    background.push(consume(watcher));
    return watcher;
  };
  // A module written before the new watch listens is only seen by a run that starts after it does.
  const attachLate = (source: string): void => {
    const watcher = attach(source);
    if (watcher === undefined) return;
    background.push(
      listen([watcher]).then((confirmed) => {
        if (over) return;
        if (!confirmed) onUnconfirmed();
        schedule();
      }, fail),
    );
  };
  // A watch does not follow its directory: one deleted and created again needs a new watch.
  const reattach = (source: string): void => {
    const previous = attached.get(source);
    attached.delete(source);
    previous?.detached.abort();
    previous?.heard.resolve();
    attachLate(source);
    schedule();
  };
  const changed = (
    { directory, isSource }: Watcher,
    eventType: string,
    filename: string | Buffer | null,
  ): void => {
    // A change the system does not name may be to any module.
    const unnamed = typeof filename !== "string";
    if (isSource) {
      if (unnamed || !isInGenerated(filename)) schedule();
      return;
    }
    // `change` is about what a source holds, which its own watch reports.
    if (directory === appDirectory && eventType !== "change") {
      for (const source of SOURCE_DIRECTORIES) if (unnamed || filename === source) reattach(source);
    }
    if (
      directory === rootDirectory &&
      (filename === AUDIT_FILE || filename === PERSONAL_DATA_FILE)
    ) {
      schedule();
    }
  };
  const consume = async (watcher: Watcher): Promise<void> => {
    const { events, first, heard, detached, isSource, directory } = watcher;
    try {
      for (let result = await first; result.done !== true; result = await events.next()) {
        const { eventType, filename } = result.value;
        if (filename === cookie) heard.resolve();
        else if (!detached.signal.aborted) changed(watcher, eventType, filename);
      }
    } catch (error) {
      // Windows fails the watch of a directory that is deleted.
      if (isSource && !isDirectory(directory)) detached.abort();
      else if (!isAbort(error)) failure ??= { error };
    } finally {
      if (detached.signal.aborted) heard.resolve();
      else stopped.abort();
    }
  };
  const parentsEnded = Promise.all(parents.map(consume));
  for (const source of SOURCE_DIRECTORIES) attach(source);
  background.push(
    listen([...parents, ...attached.values()])
      .then((confirmed) => {
        if (over) return;
        // Created after it was looked for, and before its parent was heard.
        for (const source of SOURCE_DIRECTORIES) {
          if (attached.get(source)?.detached.signal.aborted !== false) attachLate(source);
        }
        if (confirmed) onListening();
        else onUnconfirmed();
      }, fail)
      .catch(onError),
  );
  try {
    await parentsEnded;
  } finally {
    over = true;
    ended.resolve();
    cancelPending?.();
    await Promise.all(background);
    await running;
  }
  if (failure !== undefined) throw failure.error;
};

export interface WatchFromFirstRunArgs extends Omit<WatchProjectArgs, "onListening"> {
  /**
   * Resolves to whether watching goes on; a rejection ends the watch and is rethrown.
   */
  readonly firstRun: () => Promise<boolean>;
  readonly onWatching: () => void;
}

export interface WatchFromFirstRunFunction {
  (args: WatchFromFirstRunArgs): Promise<void>;
}

/**
 * The first run waits for the watcher to listen, so a change made during it is not lost: that
 * change goes to `onChange` once the run is done.
 */
export const watchFromFirstRun: WatchFromFirstRunFunction = async ({
  firstRun,
  onWatching,
  onChange,
  onUnconfirmed = () => undefined,
  signal,
  ...project
}) => {
  const stopWatching = new AbortController();
  const watchSignal = AbortSignal.any([signal, stopWatching.signal]);
  const listening = Promise.withResolvers<void>();
  const firstRunDone = Promise.withResolvers<void>();
  const watching = watchProject({
    ...project,
    signal: watchSignal,
    onListening: listening.resolve,
    onUnconfirmed: () => {
      onUnconfirmed();
      listening.resolve();
    },
    onChange: async () => {
      await firstRunDone.promise;
      if (!watchSignal.aborted) await onChange();
    },
  });
  let ended = false;
  const watchEnded = watching.then(
    () => {
      ended = true;
    },
    () => {
      ended = true;
    },
  );
  await Promise.race([listening.promise, watchEnded]);
  if (signal.aborted) {
    await watching;
    return;
  }
  let goesOn = false;
  try {
    goesOn = await firstRun();
  } finally {
    if (!goesOn) stopWatching.abort();
    firstRunDone.resolve();
  }
  // A watch that has already failed is not watching: `await watching` rethrows its error.
  if (goesOn && !ended) onWatching();
  await watching;
};
