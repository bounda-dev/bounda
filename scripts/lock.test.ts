import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, type LockOwner } from "./lock.ts";

const LOCK_URL = new URL("./lock.ts", import.meta.url).href;

// A process that takes the lock, holds it for `holdMs` and then releases it, or throws once it
// holds it when `holdMs` is "crash". It prints `waiting`, `start <ms>` and `end <ms>`.
const HOLDER = `
const { acquireLock } = await import(${JSON.stringify(LOCK_URL)});
const [path, hold] = process.argv.slice(1);
const release = await acquireLock({
  path,
  owner: { pid: process.pid, command: "holder", cwd: process.cwd(), since: "" },
  onWait: () => process.stdout.write("waiting\\n"),
  pollMs: 10,
});
if (hold === "crash") throw new Error("crashed while holding the lock");
process.stdout.write("start " + Date.now() + "\\n");
await new Promise((done) => setTimeout(done, Number(hold)));
process.stdout.write("end " + Date.now() + "\\n");
release();
`;

interface Held {
  readonly output: string;
  readonly code: number | null;
}

const hold = async (path: string, holdMs: number | "crash"): Promise<Held> => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", HOLDER, path, `${holdMs}`], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const [code] = (await once(child, "exit")) as [number | null];
  return { output, code };
};

const timeOf = (output: string, event: "start" | "end"): number =>
  Number(new RegExp(`^${event} (\\d+)$`, "m").exec(output)?.[1]);

const ownerWith = (pid: number): LockOwner => ({ pid, command: "test", cwd: "", since: "" });

const writeOwner = (path: string, owner: LockOwner): void => {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "owner.json"), JSON.stringify(owner));
};

const ownerOf = (path: string): LockOwner =>
  JSON.parse(readFileSync(join(path, "owner.json"), "utf8")) as LockOwner;

const deadPid = async (): Promise<number> => {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  return child.pid ?? 0;
};

let root: string;
let path: string;
const children: ChildProcess[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bounda-lock-"));
  path = join(root, "heavy.lock");
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

describe("acquireLock", () => {
  it("lets two concurrent holders hold the lock one after the other", async () => {
    const [first, second] = await Promise.all([hold(path, 300), hold(path, 300)]);
    expect([first.code, second.code]).toEqual([0, 0]);
    const [earlier, later] =
      timeOf(first.output, "start") < timeOf(second.output, "start")
        ? [first, second]
        : [second, first];
    expect(timeOf(later.output, "start")).toBeGreaterThanOrEqual(timeOf(earlier.output, "end"));
    expect(earlier.output).not.toContain("waiting");
    expect(later.output).toContain("waiting");
    expect(existsSync(path)).toBe(false);
  });

  it("takes over a lock whose owner is dead", async () => {
    writeOwner(path, ownerWith(await deadPid()));
    const release = await acquireLock({ path, owner: ownerWith(process.pid), pollMs: 10 });
    expect(ownerOf(path).pid).toBe(process.pid);
    release();
    expect(existsSync(path)).toBe(false);
  });

  it("waits for a live owner and takes the lock once it is dead", async () => {
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
    children.push(owner);
    writeOwner(path, ownerWith(owner.pid ?? 0));
    const holders: (LockOwner | undefined)[] = [];
    let acquired = false;
    const acquiring = acquireLock({
      path,
      owner: ownerWith(process.pid),
      onWait: (holder) => holders.push(holder),
      pollMs: 10,
    }).then((release) => {
      acquired = true;
      return release;
    });
    await sleep(200);
    expect(acquired).toBe(false);
    expect(holders.map((holder) => holder?.pid)).toEqual([owner.pid]);
    owner.kill("SIGKILL");
    const release = await acquiring;
    expect(ownerOf(path).pid).toBe(process.pid);
    release();
  });

  it("releases the lock when its holder crashes", async () => {
    const crashed = await hold(path, "crash");
    expect(crashed.code).not.toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it("takes a lock left without an owner only once it is older than the grace period", async () => {
    mkdirSync(path);
    const started = Date.now();
    const release = await acquireLock({
      path,
      owner: ownerWith(process.pid),
      pollMs: 10,
      graceMs: 300,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    release();
  });

  it("leaves the lock alone on release once another process owns it", async () => {
    const release = await acquireLock({ path, owner: ownerWith(process.pid), pollMs: 10 });
    writeOwner(path, ownerWith(process.pid + 1));
    release();
    expect(existsSync(path)).toBe(true);
  });
});
