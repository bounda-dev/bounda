import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { SQLITE_BUSY_TIMEOUT_MS } from "@bounda-dev/core/adapter/sqlite";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CONNECTION_HOLDER,
  closeConnectionsLeftOpen,
  closeConnectionsOnce,
  type LibsqlNativeFromFunction,
  whereCodeRuns,
} from "./close-once.ts";
import { sqlite } from "./index.ts";

const CLOSES = 20;

// Freed memory that faults when read makes a second close of a connection end the process every
// time. Without it Windows faults on it now and then, and Linux not at all. macOS brings Guard
// Malloc; on Linux `guard-malloc.c` does the same, and only a machine that is not CI may lack the
// compiler it takes.
const GUARD_MALLOC = "/usr/lib/libgmalloc.dylib";
const GUARDED_ON_MACOS = process.platform === "darwin" && existsSync(GUARD_MALLOC);
const GUARDED_ON_LINUX =
  process.platform === "linux" &&
  (process.env.CI !== undefined || spawnSync("cc", ["--version"]).status === 0);

let freedMemoryFaults: NodeJS.ProcessEnv = GUARDED_ON_MACOS
  ? { DYLD_INSERT_LIBRARIES: GUARD_MALLOC }
  : {};

let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-close-"));
  if (GUARDED_ON_LINUX) {
    const library = join(directory, "guard-malloc.so");
    const source = join(import.meta.dirname, "guard-malloc.c");
    await promisify(execFile)("cc", ["-O2", "-shared", "-fPIC", "-o", library, source, "-ldl"]);
    freedMemoryFaults = { LD_PRELOAD: library };
  }
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
  });
});

// Runs `script` in a process of its own, where freed memory faults when it can, and resolves how the
// process ended and what it printed.
const run = (script: string): Promise<{ readonly ended: string; readonly printed: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      cwd: import.meta.dirname,
      env: { ...process.env, ...freedMemoryFaults },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let printed = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      printed += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errors += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({
        ended: code === 0 ? "exited" : `ended with ${signal ?? code}: ${errors.slice(-2000)}`,
        printed,
      });
    });
  });

// Opens and closes storage on a file again and again, each time once the statements it ran have
// been collected: then nothing but the connection's own handle holds it when the client closes.
// Each time it also drops a client in memory without closing it, whose connection is in the same
// state when collected.
const closeAfterCollecting = async (path: string): Promise<string> =>
  (
    await run(`import { setImmediate } from "node:timers/promises";
    import { createClient } from "@libsql/client";
    import { sqlite } from "./index.ts";
    const collect = async () => {
      for (let round = 0; round < 3; round += 1) {
        globalThis.gc();
        await setImmediate();
      }
    };
    for (let time = 0; time < ${CLOSES}; time += 1) {
      const storage = await sqlite({ path: ${JSON.stringify(path)} }).createStorage();
      await storage.eventStore.lastPosition();
      await createClient({ url: ":memory:" }).execute("SELECT 1");
      await collect();
      await storage.close();
    }
    await collect();`)
  ).ended;

// Exits with storage open on a file, a client in memory dropped without closing it, and a database
// left open, which an exit listener added after the patch's own finds closed and closes again.
const exitWithConnectionsOpen = (path: string) =>
  run(`import { writeSync } from "node:fs";
  import { createRequire } from "node:module";
  import { createClient } from "@libsql/client";
  import { sqlite } from "./index.ts";
  const Database = createRequire(createRequire(import.meta.url).resolve("@libsql/client"))("libsql");
  const storage = await sqlite({ path: ${JSON.stringify(path)} }).createStorage();
  await storage.eventStore.lastPosition();
  await createClient({ url: ":memory:" }).execute("SELECT 1");
  globalThis.gc();
  const left = new Database(":memory:");
  left.prepare("SELECT 1");
  process.once("exit", () => {
    writeSync(1, left.open ? "left open" : "closed");
    left.close();
  });`);

describe("closing a libSQL file", () => {
  // What the two tests after it stand on. Once it fails because libSQL closes a connection once by
  // itself, the patch can go.
  it.runIf(GUARDED_ON_MACOS || GUARDED_ON_LINUX)(
    "ends the process on the second close libSQL makes when nothing prevents it",
    async () => {
      const { ended } = await run(`import { setImmediate } from "node:timers/promises";
      import { createClient } from "@libsql/client";
      const client = createClient({ url: ":memory:" });
      await client.execute("SELECT 1");
      for (let round = 0; round < 3; round += 1) {
        globalThis.gc();
        await setImmediate();
      }
      client.close();`);
      expect(ended).toMatch(/^ended with SIG(SEGV|BUS)/);
    },
  );

  it("closes each connection once, closed or dropped, even when nothing but its own handle holds it", async () => {
    expect(await closeAfterCollecting(join(directory, "closed.db"))).toBe("exited");
  });

  it("closes each connection once as the process exits with it open", async () => {
    expect(await exitWithConnectionsOpen(join(directory, "left.db"))).toEqual({
      ended: "exited",
      printed: "closed",
    });
  });
});

describe("a libSQL file once closed", () => {
  // Opens the file alone, as a copy that leaves the WAL behind would be, and counts its tables.
  const tablesInFileAlone = async (path: string): Promise<number> => {
    const copy = `${path}.copy`;
    await copyFile(path, copy);
    const database = new DatabaseSync(copy);
    try {
      return Number(database.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n);
    } finally {
      database.close();
    }
  };

  it("holds everything itself as soon as its storage closes", async () => {
    const path = join(directory, "whole.db");
    const storage = await sqlite({ path }).createStorage();
    expect(await tablesInFileAlone(path)).toBe(0);
    await storage.close();
    expect(await tablesInFileAlone(path)).toBeGreaterThan(0);
    expect((await stat(`${path}-wal`)).size).toBe(0);
  });

  it("holds everything itself once a process that left its storage open exits", async () => {
    const path = join(directory, "left-whole.db");
    const { ended } = await run(`import { sqlite } from "./index.ts";
      await sqlite({ path: ${JSON.stringify(path)} }).createStorage();`);
    expect(ended).toBe("exited");
    expect(await tablesInFileAlone(path)).toBeGreaterThan(0);
  });

  it.each([
    ["a path", (file: string) => ({ path: file }), "left-writing.db"],
    ["a URL", (file: string) => ({ url: `file:${file}` }), "left-writing-url.db"],
    [
      "a URL with an escape",
      (file: string) => ({ url: `file:${file.replaceAll(" ", "%20")}` }),
      "left writing.db",
    ],
  ])(
    "holds what was committed once a process exits in the middle of a write, opened by %s",
    async (_, optionsOf, name) => {
      const path = join(directory, name);
      const { ended } = await run(`import { sqlite } from "./index.ts";
        const storage = await sqlite(${JSON.stringify(optionsOf(path))}).createStorage();
        await storage.transact(async () => process.exit(0));`);
      expect(ended).toBe("exited");
      expect(await tablesInFileAlone(path)).toBeGreaterThan(0);
    },
  );

  // Remembered for the exit, but not held: each dropped would keep its files open for good.
  it.runIf(process.platform === "linux")(
    "lets go of the files of a storage dropped without closing it",
    async () => {
      const path = join(directory, "dropped.db");
      const { printed } = await run(`import { readdirSync, readlinkSync } from "node:fs";
        import { setTimeout } from "node:timers/promises";
        import { sqlite } from "./index.ts";
        const opened = () =>
          readdirSync("/proc/self/fd").filter((descriptor) => {
            try {
              return readlinkSync("/proc/self/fd/" + descriptor).startsWith(${JSON.stringify(path)});
            } catch {
              return false;
            }
          }).length;
        const drop = async () => {
          await sqlite({ path: ${JSON.stringify(path)} }).createStorage();
          return opened() > 0;
        };
        const wasOpen = await drop();
        for (let round = 0; round < 10; round += 1) {
          globalThis.gc();
          await setTimeout(5);
        }
        console.log(wasOpen, opened());`);
      expect(printed.trim()).toBe("true 0");
    },
  );

  // One collection takes the client, and only a later one closes its connection, which deletes the
  // WAL: so what the first change to it left tells which of the two settled it.
  it("holds everything itself as soon as a storage dropped without closing it is collected", async () => {
    const path = join(directory, "collected.db");
    const { ended, printed } = await run(`import { statSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      import { sqlite } from "./index.ts";
      const drop = async () => {
        await sqlite({ path: ${JSON.stringify(path)} }).createStorage();
      };
      await drop();
      const wal = () =>
        statSync(${JSON.stringify(`${path}-wal`)}, { throwIfNoEntry: false })?.size ?? "deleted";
      const before = wal();
      for (let round = 0; round < 50 && wal() === before; round += 1) {
        globalThis.gc();
        await setTimeout(5);
      }
      console.log(before > 0, wal());`);
    expect(ended).toBe("exited");
    expect(printed.trim()).toBe("true 0");
  });

  // Settling it under the key of the file that was there would leave it unreadable. Windows lets
  // nobody delete a file that is open.
  it.skipIf(process.platform === "win32")(
    "is left alone when another took its place, under another key",
    async () => {
      const path = join(directory, "replaced.db");
      const { ended } = await run(`import { copyFileSync, rmSync } from "node:fs";
        import { createClient } from "@libsql/client";
        import { closeConnectionsOnce } from "./close-once.ts";
        import { settleAtExit } from "./settle.ts";
        closeConnectionsOnce();
        const path = ${JSON.stringify(path)};
        const written = async (path, encryptionKey) => {
          const client = createClient({ url: "file:" + path, encryptionKey });
          await client.execute("PRAGMA journal_mode = WAL");
          await client.execute("CREATE TABLE kept (a)");
          return client;
        };
        const client = await written(path, "its key");
        settleAtExit({ client, url: "file:" + path, opens: { key: "its key" } });
        await written(path + ".backup", "another key");
        for (const end of ["", "-wal", "-shm"]) rmSync(path + end);
        for (const end of ["", "-wal"]) copyFileSync(path + ".backup" + end, path + end);`);
      expect(ended).toBe("exited");
      const restored = createClient({ url: `file:${path}`, encryptionKey: "another key" });
      try {
        const { rows } = await restored.execute("SELECT name FROM sqlite_master");
        expect(rows).toHaveLength(1);
      } finally {
        restored.close();
      }
    },
  );

  it("leaves alone the WAL of a connection that is not the adapter's own", async () => {
    await (await sqlite({ path: join(directory, "own.db") }).createStorage()).close();
    const path = join(directory, "foreign.db");
    const client = createClient({ url: `file:${path}` });
    await client.execute("PRAGMA journal_mode = WAL");
    await client.execute("CREATE TABLE theirs (a)");
    client.close();
    expect((await stat(`${path}-wal`)).size).toBeGreaterThan(0);
  });

  it("closes at once while another connection reads it, and loses nothing", async () => {
    const path = join(directory, "read.db");
    const storage = await sqlite({ path }).createStorage();
    const reader = new DatabaseSync(path);
    reader.exec("BEGIN");
    const tables = () => reader.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n;
    const before = tables();
    const other = createClient({ url: `file:${path}` });
    await other.execute("CREATE TABLE written_since (a)");
    other.close();
    const started = performance.now();
    await storage.close();
    expect(performance.now() - started).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS / 2);
    expect(tables()).toBe(before);
    reader.exec("COMMIT");
    expect(tables()).toBe(Number(before) + 1);
    reader.close();
  });
});

interface NativeStatement {
  get(): unknown;
}

interface NativeDatabase {
  readonly open: boolean;
  prepare(sql: string): NativeStatement;
  close(): void;
}

interface NativeDatabaseModule {
  new (path: string): NativeDatabase;
  readonly prototype: NativeDatabase;
}

const Database = createRequire(createRequire(import.meta.url).resolve("@libsql/client"))(
  "libsql",
) as NativeDatabaseModule;

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

const collect = async (): Promise<void> => {
  for (let round = 0; round < 5; round += 1) {
    collectGarbage();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

describe("closing a libSQL connection", () => {
  it("closes it with a statement still holding the connection, so the native close only lets go", () => {
    closeConnectionsOnce();
    const database = new Database(":memory:");
    database.close();
    expect(database.open).toBe(false);
    const holder = Reflect.get(database, CONNECTION_HOLDER) as NativeStatement;
    expect(holder.get()).toMatchObject({ 1: 1 });
  });

  it("closes a closed connection again without preparing on it", () => {
    const database = new Database(":memory:");
    database.close();
    expect(() => database.close()).not.toThrow();
  });

  it("leaves a closed database to be collected without closing it again", async () => {
    closeConnectionsOnce();
    const errors: unknown[] = [];
    const record = (error: unknown): void => {
      errors.push(error);
    };
    process.on("uncaughtException", record);
    try {
      (() => {
        const database = new Database(":memory:");
        database.prepare("SELECT 1");
        database.close();
      })();
      await collect();
    } finally {
      process.off("uncaughtException", record);
    }
    expect(errors).toEqual([]);
  });

  it("leaves a database prepared on only once closed to be collected without closing it again", async () => {
    closeConnectionsOnce();
    const errors: unknown[] = [];
    const record = (error: unknown): void => {
      errors.push(error);
    };
    process.on("uncaughtException", record);
    try {
      (() => {
        const database = new Database(":memory:");
        database.close();
        expect(() => database.prepare("SELECT 1")).toThrow("not open");
      })();
      await collect();
    } finally {
      process.off("uncaughtException", record);
    }
    expect(errors).toEqual([]);
  });

  it("closes what is still open as the process exits, each once, the databases held themselves", async () => {
    closeConnectionsOnce();
    const held = new Database(":memory:");
    held.prepare("SELECT 1");
    const closed = new Database(":memory:");
    closed.prepare("SELECT 1");
    closed.close();
    // Only the handle of a database dropped unclosed, collected before its registry's callback runs.
    const handle = (() => {
      const dropped = new Database(":memory:");
      dropped.prepare("SELECT 1");
      return Reflect.get(dropped, "db");
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const errors: unknown[] = [];
    const record = (error: unknown): void => {
      errors.push(error);
    };
    process.on("uncaughtException", record);
    try {
      collectGarbage();
      closeConnectionsLeftOpen();
      expect(held.open).toBe(false);
      expect(() => held.close()).not.toThrow();
      expect(() =>
        Database.prototype.prepare.call({ db: handle, open: false }, "SELECT 1"),
      ).toThrow("not open");
      await collect();
    } finally {
      process.off("uncaughtException", record);
    }
    expect(errors).toEqual([]);
  });

  it("patches the module once", () => {
    closeConnectionsOnce();
    const { close } = Database.prototype;
    closeConnectionsOnce();
    expect(Database.prototype.close).toBe(close);
  });
});

describe("libSQL's native module", () => {
  it("is the copy @libsql/client loads, found on the first call of a fresh module and kept", async () => {
    vi.resetModules();
    const { libsqlNative } = await import("./close-once.ts");
    const found = libsqlNative();
    expect(found).toBe(Database);
    expect(libsqlNative()).toBe(found);
  });

  // An app at a directory of its own, whose modules `packages` names by path under `node_modules`,
  // each with the source of its `index.js`; resolves the URL of the app's own code.
  const appWith = async (packages: Readonly<Record<string, string>>): Promise<string> => {
    const app = await mkdtemp(join(directory, "app-"));
    // Even with nothing in it: without one, Bun takes the packages from its own cache.
    await mkdir(join(app, "node_modules"));
    for (const [name, source] of Object.entries(packages)) {
      const at = join(app, "node_modules", name);
      await mkdir(at, { recursive: true });
      await writeFile(join(at, "package.json"), JSON.stringify({ name, main: "index.js" }));
      await writeFile(join(at, "index.js"), source);
    }
    return pathToFileURL(join(app, "index.js")).href;
  };

  const copy = (name: string): string => `module.exports = { copy: ${JSON.stringify(name)} };`;

  const CLIENT_BESIDE_APP = {
    "@libsql/client": "module.exports = {};",
    "@libsql/client/node_modules/libsql": copy("the client's"),
    libsql: copy("the app's"),
  };

  const warnings = () => vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

  // From a copy of the module loaded by the test, so what the module sets as it loads, the warning's
  // text and code among it, is part of what the test runs.
  const freshLibsqlNativeFrom = async (): Promise<LibsqlNativeFromFunction> => {
    vi.resetModules();
    return (await import("./close-once.ts")).libsqlNativeFrom;
  };

  it("is the copy beside @libsql/client before one the app's code finds on its own", async () => {
    const warned = warnings();
    try {
      expect((await freshLibsqlNativeFrom())(await appWith(CLIENT_BESIDE_APP))()).toEqual({
        copy: "the client's",
      });
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });

  it("is the copy already loaded when the client and the app's code find different ones", async () => {
    const from = await appWith(CLIENT_BESIDE_APP);
    const loaded: unknown = createRequire(from)("libsql");
    expect((await freshLibsqlNativeFrom())(from)()).toBe(loaded);
    expect(loaded).toEqual({ copy: "the app's" });
  });

  it("is the one the app's code finds on its own, as in a bundle that took @libsql/client in", async () => {
    const warned = warnings();
    try {
      expect(
        (await freshLibsqlNativeFrom())(await appWith({ libsql: copy("the app's") }))(),
      ).toEqual({
        copy: "the app's",
      });
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });

  it("is none, with one warning saying what is lost, when neither finds it", async () => {
    const warned = warnings();
    try {
      const native = (await freshLibsqlNativeFrom())(await appWith({}));
      expect(native()).toBeNull();
      expect(native()).toBeNull();
      expect(warned).toHaveBeenCalledTimes(1);
      const [message, options] = warned.mock.calls[0] ?? [];
      expect(options).toEqual({ code: "BOUNDA_LIBSQL_NATIVE_MISSING" });
      expect(message).toBe(
        "@bounda-dev/sqlite cannot reach libSQL's native module, libsql: it found it neither beside @libsql/client nor on its own. Without it, a libSQL connection closed, collected or left open at exit can be closed twice, which on Windows ends the process with an access violation; and an encrypted file's keys are tried by opening the file under each, so one that does not open it can keep the file from being encrypted until garbage is collected. Leave @libsql/client and libsql out of the bundle, or install libsql at the version @libsql/client depends on.",
      );
    } finally {
      warned.mockRestore();
    }
  });

  it("is none, with a warning naming the error, when the module found does not load", async () => {
    const warned = warnings();
    try {
      const from = await appWith({ libsql: 'throw "no binary for this platform";' });
      expect((await freshLibsqlNativeFrom())(from)()).toBeNull();
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned.mock.calls[0]?.[0]).toContain(
        `: it could not load it from ${createRequire(from).resolve("libsql")}: no binary for this platform. Without it,`,
      );
    } finally {
      warned.mockRestore();
    }
  });

  it("is none, with a warning, when no module can be looked up from where its code runs", async () => {
    const warned = warnings();
    try {
      expect((await freshLibsqlNativeFrom())("")()).toBeNull();
      expect(warned).toHaveBeenCalledTimes(1);
      let reason = "";
      try {
        createRequire("");
      } catch (error) {
        reason = error instanceof Error ? error.message : "";
      }
      expect(reason).not.toBe("");
      expect(warned.mock.calls[0]?.[0]).toContain(
        `: it cannot look modules up from : ${reason}. Without it,`,
      );
    } finally {
      warned.mockRestore();
    }
  });

  it("is looked up from where the code runs: its own URL, or, in a CommonJS bundle, the script the process runs, or the working directory", () => {
    expect(whereCodeRuns("file:///app/server.js")).toBe("file:///app/server.js");
    const argv = process.argv;
    try {
      process.argv = [argv[0] ?? "node", "/app/bundle.cjs"];
      expect(whereCodeRuns(undefined)).toBe("/app/bundle.cjs");
      process.argv = [argv[0] ?? "node"];
      expect(whereCodeRuns(undefined)).toBe(join(process.cwd(), "index.js"));
    } finally {
      process.argv = argv;
    }
  });
});
