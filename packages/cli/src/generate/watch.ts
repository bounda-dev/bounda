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
  // Whether watching keeps the process running.
  readonly persistent?: boolean;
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
  readonly recursive: boolean;
  // The watch ends with it; the others may come and go.
  readonly required: boolean;
  readonly identity: string | undefined;
  readonly events: AsyncIterator<{
    readonly eventType: string;
    readonly filename: string | Buffer | null;
  }>;
  readonly first: ReturnType<Watcher["events"]["next"]>;
  readonly heard: PromiseWithResolvers<void>;
  readonly detached: AbortController;
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === "AbortError";

// Tells a directory from another created since at the same path; `undefined` when there is none.
const identityOf = (path: string): string | undefined => {
  try {
    const found = statSync(path, { bigint: true });
    return found.isDirectory() ? `${found.dev}:${found.ino}:${found.birthtimeNs}` : undefined;
  } catch {
    return undefined;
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
  persistent = true,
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
  const open = (
    directory: string,
    { recursive, required }: Pick<Watcher, "recursive" | "required">,
  ): Watcher => {
    const detached = new AbortController();
    const identity = identityOf(directory);
    const events = watch(directory, {
      recursive,
      persistent,
      signal: AbortSignal.any([signal, stopped.signal, detached.signal]),
    })[Symbol.asyncIterator]();
    // A watcher starts on its first `next`, so each one is started before any cookie goes out.
    const first = events.next();
    return {
      directory,
      recursive,
      required,
      identity,
      events,
      first,
      heard: Promise.withResolvers(),
      detached,
    };
  };
  const isGone = ({ directory, required, identity, detached }: Watcher): boolean =>
    detached.signal.aborted || (!required && identityOf(directory) !== identity);
  // A directory that is gone has nothing to hear, nor a cookie to remove.
  const writeCookie = async (watcher: Watcher): Promise<void> => {
    try {
      await writeFile(join(watcher.directory, cookie), "");
    } catch (error) {
      if (!isGone(watcher)) throw error;
      watcher.heard.resolve();
    }
  };
  const removeCookie = async (watcher: Watcher): Promise<void> => {
    try {
      await rm(join(watcher.directory, cookie), { force: true });
    } catch (error) {
      if (!isGone(watcher)) throw error;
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
      await Promise.all(watchers.map(removeCookie));
    }
  };

  const appDirectory = resolve(join(root, appDir));
  const rootDirectory = resolve(root);
  // The root, which holds `node_modules`, is watched only for its own entries. The application
  // directory is watched whole, since a module anywhere in it may shape a state, unless it is that
  // root: then only the sources are, each of which may come and go.
  const atRoot = appDirectory === rootDirectory;
  const required = [
    ...(atRoot ? [] : [open(appDirectory, { recursive: true, required: true })]),
    open(rootDirectory, { recursive: false, required: true }),
  ];
  const sources = atRoot ? SOURCE_DIRECTORIES.map((name) => join(rootDirectory, name)) : [];
  // The watch of each source there is, by its directory.
  const attached = new Map<string, Watcher>();
  // Whatever has to finish before the watch is over, beside the watches it requires.
  const background: Promise<void>[] = [];
  const attach = (directory: string): Watcher | undefined => {
    if (over || stopped.signal.aborted || signal.aborted) return undefined;
    if (identityOf(directory) === undefined) return undefined;
    const watcher = open(directory, { recursive: true, required: false });
    attached.set(directory, watcher);
    background.push(consume(watcher));
    return watcher;
  };
  // A module written before the new watch listens is only seen by a run that starts after it does.
  const attachLate = (directory: string): void => {
    const watcher = attach(directory);
    if (watcher === undefined) return;
    background.push(
      listen([watcher])
        .then((confirmed) => {
          if (over) return;
          schedule();
          if (!confirmed) onUnconfirmed();
        }, fail)
        .catch(onError),
    );
  };
  const detach = (directory: string): void => {
    const watcher = attached.get(directory);
    attached.delete(directory);
    watcher?.detached.abort();
    watcher?.heard.resolve();
  };
  // A watch does not follow its directory: one deleted and created again needs a new watch.
  const reattach = (directory: string): void => {
    detach(directory);
    attachLate(directory);
    schedule();
  };
  const changed = (
    { directory, recursive }: Watcher,
    eventType: string,
    filename: string | Buffer | null,
  ): void => {
    // A change the system does not name may be to any module.
    const unnamed = typeof filename !== "string";
    if (recursive) {
      if (unnamed || !isInGenerated(filename)) schedule();
      return;
    }
    if (filename === AUDIT_FILE || filename === PERSONAL_DATA_FILE) schedule();
    // `change` is about what a source holds, which its own watch reports.
    if (eventType === "change") return;
    for (const source of sources) {
      if (unnamed || join(directory, filename) === source) reattach(source);
    }
  };
  const consume = async (watcher: Watcher): Promise<void> => {
    const { events, first, heard, detached, directory } = watcher;
    try {
      for (let result = await first; result.done !== true; result = await events.next()) {
        const { eventType, filename } = result.value;
        if (filename === cookie) heard.resolve();
        else if (!detached.signal.aborted) changed(watcher, eventType, filename);
      }
    } catch (error) {
      if (!isAbort(error) && !detached.signal.aborted) {
        // Windows fails the watch of a directory that is deleted, which may be back by now.
        if (isGone(watcher)) reattach(directory);
        else failure ??= { error };
      }
    } finally {
      if (!detached.signal.aborted) stopped.abort();
    }
  };
  const requiredEnded = Promise.all(required.map(consume));
  for (const source of sources) attach(source);
  background.push(
    listen([...required, ...attached.values()])
      .then((confirmed) => {
        if (over) return;
        // Created after it was looked for, and before the root was heard.
        for (const source of sources) if (!attached.has(source)) attachLate(source);
        if (confirmed) onListening();
        else onUnconfirmed();
      }, fail)
      .catch(onError),
  );
  try {
    await requiredEnded;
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
      listening.resolve();
      onUnconfirmed();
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
