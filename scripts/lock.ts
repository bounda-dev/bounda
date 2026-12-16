import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface LockOwner {
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
  readonly since: string;
}

export interface AcquireLockArgs {
  // A directory: whoever creates it holds the lock, and writes its owner inside.
  readonly path: string;
  readonly owner: LockOwner;
  // Called when the lock is first found held, and again each time another process holds it.
  readonly onWait?: (holder: LockOwner | undefined) => void;
  readonly pollMs?: number;
  // How long a lock may stay without an owner before it is taken as abandoned: its creator died
  // between creating it and writing its owner.
  readonly graceMs?: number;
}

export interface AcquireLockFunction {
  // Resolves once the lock is held, with the function that releases it. The lock is also released
  // when the process exits, an uncaught error included; a process killed outright leaves it to
  // the next one to take over, since its owner is dead.
  (args: AcquireLockArgs): Promise<() => void>;
}

const OWNER_FILE = "owner.json";
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_GRACE_MS = 10_000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readOwner = (path: string): LockOwner | undefined => {
  try {
    return JSON.parse(readFileSync(join(path, OWNER_FILE), "utf8")) as LockOwner;
  } catch {
    return undefined;
  }
};

const ageOf = (path: string): number | undefined => {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

const isAbandoned = (path: string, graceMs: number): boolean => {
  const owner = readOwner(path);
  if (owner !== undefined) return !isAlive(owner.pid);
  const age = ageOf(path);
  return age !== undefined && age > graceMs;
};

const tryCreate = (path: string, owner: LockOwner): boolean => {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  const draft = join(path, `${OWNER_FILE}.${owner.pid}`);
  writeFileSync(draft, JSON.stringify(owner));
  renameSync(draft, join(path, OWNER_FILE));
  return true;
};

// Two waiters may find the same dead owner: the second must not remove the lock the first has
// just created. So the lock is judged abandoned again, and removed, only while holding a second
// lock beside it, which no one holds for longer than that.
const takeOver = (path: string, graceMs: number): void => {
  const mutex = `${path}.takeover`;
  try {
    mkdirSync(mutex);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((ageOf(mutex) ?? 0) > graceMs) rmSync(mutex, { recursive: true, force: true });
    return;
  }
  try {
    if (isAbandoned(path, graceMs)) rmSync(path, { recursive: true, force: true });
  } finally {
    rmSync(mutex, { recursive: true, force: true });
  }
};

export const acquireLock: AcquireLockFunction = async ({
  path,
  owner,
  onWait,
  pollMs = DEFAULT_POLL_MS,
  graceMs = DEFAULT_GRACE_MS,
}) => {
  let reported: number | null | undefined;
  while (!tryCreate(path, owner)) {
    if (isAbandoned(path, graceMs)) {
      takeOver(path, graceMs);
      continue;
    }
    const holder = readOwner(path);
    const holderPid = holder?.pid ?? null;
    if (holderPid !== reported) {
      reported = holderPid;
      onWait?.(holder);
    }
    await sleep(pollMs);
  }
  const release = (): void => {
    process.off("exit", release);
    if (readOwner(path)?.pid === owner.pid) rmSync(path, { recursive: true, force: true });
  };
  process.on("exit", release);
  return release;
};
