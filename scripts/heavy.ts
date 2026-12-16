import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { constants } from "node:os";
import { resolve } from "node:path";
import { acquireLock, type LockOwner } from "./lock.ts";

// Set in the environment of a run that holds the lock, so the heavy runs it starts in turn, as
// `check:affected` falling back to `check`, do not wait for it.
const HELD = "BOUNDA_HEAVY_RUN_LOCK";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const exitCodeOf = (signal: NodeJS.Signals): number => 128 + (constants.signals[signal] ?? 0);

// In the clone's git directory, which every worktree of it shares and every session that commits
// can write to: the lock spans the worktrees of one clone.
const lockPath = (): string => {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" });
  return resolve(common.trim(), "bounda-heavy-run.lock");
};

const describe = (holder: LockOwner | undefined): string =>
  holder === undefined
    ? "a run that is starting"
    : `\`${holder.command}\` (pid ${holder.pid}, since ${holder.since}) in ${holder.cwd}`;

let running: ChildProcess | undefined;

export interface WithHeavyRunLockFunction {
  // Runs `run` once no other heavy run (`check`, `check:affected`, `test:mutation`) of this
  // clone is running, in any of its worktrees, and resolves with its exit code. CI runs it at once.
  (label: string, run: () => Promise<number>): Promise<number>;
}

export const withHeavyRunLock: WithHeavyRunLockFunction = async (label, run) => {
  if (process.env.CI || process.env[HELD]) return run();
  const path = lockPath();
  const started = new Date();
  let waited = false;
  const release = await acquireLock({
    path,
    owner: {
      pid: process.pid,
      command: label,
      cwd: process.cwd(),
      since: started.toISOString(),
    },
    onWait: (holder) => {
      waited = true;
      process.stderr.write(`Waiting for ${describe(holder)} to finish.\n`);
    },
  });
  if (waited) {
    const seconds = Math.round((Date.now() - started.getTime()) / 1000);
    process.stderr.write(`Lock taken after ${seconds} s: running \`${label}\`.\n`);
  }
  // A signal stops the command running, and the lock is released once it has stopped; between
  // two commands it ends the run at once, the lock released on exit. SIGINT is not passed on: a
  // terminal's Ctrl-C reaches the command already, and Vitest takes a second one as a forced exit.
  const stop = (signal: NodeJS.Signals): void => {
    if (running === undefined) process.exit(exitCodeOf(signal));
    else if (signal !== "SIGINT") running.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  process.env[HELD] = path;
  try {
    return await run();
  } finally {
    delete process.env[HELD];
    for (const signal of SIGNALS) process.off(signal, stop);
    release();
  }
};

export interface RunCommandFunction {
  // Runs a command with this process's input and output, and resolves with its exit code.
  (command: string, args: readonly string[]): Promise<number>;
}

export const runCommand: RunCommandFunction = (command, args) =>
  new Promise((done, fail) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      // On Windows, pnpm and the tools it puts on the path are `.cmd` shims.
      shell: process.platform === "win32",
    });
    running = child;
    child.on("error", (error) => {
      running = undefined;
      fail(error);
    });
    child.on("exit", (code, signal) => {
      running = undefined;
      done(code ?? (signal === null ? 1 : exitCodeOf(signal)));
    });
  });
