import { randomUUID } from "node:crypto";
import { rm, watch as watchDirectory, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, systemClock } from "@bounda-dev/core";
import { AUDIT_FILE, PERSONAL_DATA_FILE } from "./discover.ts";
import { isInGenerated } from "./write.ts";

export type WatchFunction = typeof watchDirectory;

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
  readonly watch?: WatchFunction;
}

export interface WatchProjectFunction {
  (args: WatchProjectArgs): Promise<void>;
}

const COOKIE_RETRY_MS = 50;

const COOKIE_ATTEMPTS = 20;

const ROOT_FILES: ReadonlySet<string> = new Set([AUDIT_FILE, PERSONAL_DATA_FILE]);

interface Watched {
  readonly directory: string;
  readonly recursive: boolean;
  readonly matters: (fileName: string | Buffer | null) => boolean;
}

// The app directory is watched whole; the project root, which holds `node_modules`, only for the
// files the generator reads there. A change the system does not name may be to any module.
const watchedOf = (root: string, appDir: string): readonly Watched[] => [
  {
    directory: join(root, appDir),
    recursive: true,
    matters: (fileName) => typeof fileName !== "string" || !isInGenerated(fileName),
  },
  {
    directory: root,
    recursive: false,
    matters: (fileName) => typeof fileName === "string" && ROOT_FILES.has(fileName),
  },
];

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === "AbortError";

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
    cancelPending?.();
    cancelPending = clock.after(debounceMs, () => {
      running = running.then(onChange).catch(onError);
    });
  };
  const watchers = watchedOf(root, appDir).map((watched) => {
    const events = watch(watched.directory, {
      recursive: watched.recursive,
      signal: AbortSignal.any([signal, stopped.signal]),
    })[Symbol.asyncIterator]();
    // A watcher starts on its first `next`, so each one is started before any cookie goes out.
    return { ...watched, events, first: events.next(), heard: Promise.withResolvers<void>() };
  });
  // The operating system may start listening late and miss earlier changes (FSEvents on macOS
  // does), so a cookie file is written into each watched directory until its watch hears it back.
  const listen = async (): Promise<boolean> => {
    const unheard = new Set(watchers);
    for (const watcher of watchers) void watcher.heard.promise.then(() => unheard.delete(watcher));
    const heard = Promise.all(watchers.map((watcher) => watcher.heard.promise));
    try {
      for (let attempt = 1; attempt <= COOKIE_ATTEMPTS; attempt += 1) {
        await Promise.all(
          [...unheard].map(({ directory }) => writeFile(join(directory, cookie), "")),
        );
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
  const listening = listen()
    .then(
      (confirmed) => {
        if (over) return;
        if (confirmed) onListening();
        else onUnconfirmed();
      },
      (error: unknown) => {
        if (over) return;
        failure ??= { error };
        stopped.abort();
      },
    )
    .catch(onError);
  const consume = async ({
    events,
    first,
    heard,
    matters,
  }: (typeof watchers)[number]): Promise<void> => {
    try {
      for (let result = await first; result.done !== true; result = await events.next()) {
        const { filename } = result.value;
        if (filename === cookie) heard.resolve();
        else if (matters(filename)) schedule();
      }
    } catch (error) {
      if (!isAbort(error)) failure ??= { error };
    } finally {
      stopped.abort();
    }
  };
  try {
    await Promise.all(watchers.map(consume));
  } finally {
    over = true;
    ended.resolve();
    cancelPending?.();
    await Promise.all([running, listening]);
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
