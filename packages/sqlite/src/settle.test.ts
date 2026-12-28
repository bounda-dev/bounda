import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { type Client, createClient } from "@libsql/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { settleAtExit, settleFilesInUse } from "./settle.ts";

let directory: string;
const open: Client[] = [];
const forget: (() => void)[] = [];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-settle-"));
});

afterEach(() => {
  for (const forgetExit of forget.splice(0)) forgetExit();
  for (const client of open.splice(0)) client.close();
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
  });
});

const written = async (url: string, encryptionKey?: string): Promise<Client> => {
  const client = createClient({ url, ...(encryptionKey === undefined ? {} : { encryptionKey }) });
  open.push(client);
  await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("CREATE TABLE kept (a)");
  return client;
};

const atExit = (client: Client, url: string, key?: string): (() => void) => {
  const forgetExit = settleAtExit({ client, url, opens: { key } });
  forget.push(forgetExit);
  return forgetExit;
};

const walOf = async (path: string): Promise<number> => (await stat(`${path}-wal`)).size;

describe("settling the files in use as the process exits", () => {
  it("moves the WAL of each into its file, one inside a transaction included", async () => {
    const paths = [join(directory, "one.db"), join(directory, "two.db")] as const;
    const [one, two] = [await written(`file:${paths[0]}`), await written(`file:${paths[1]}`)];
    atExit(one, `file:${paths[0]}`);
    atExit(two, `file:${paths[1]}`);
    const transaction = await two.transaction("write");
    await transaction.execute("CREATE TABLE unfinished (a)");
    expect(await walOf(paths[0])).toBeGreaterThan(0);

    settleFilesInUse();

    expect(await walOf(paths[0])).toBe(0);
    for (const path of paths) {
      await copyFile(path, `${path}.copy`);
      const copy = new DatabaseSync(`${path}.copy`);
      expect(copy.prepare("SELECT name FROM sqlite_master").all()).toMatchObject([
        { name: "kept" },
      ]);
      copy.close();
    }
    transaction.close();
  });

  it("opens an encrypted file under the key it is under by then", async () => {
    const path = join(directory, "sealed.db");
    const client = await written(`file:${path}`, "the key");
    const opens: { key: string | undefined } = { key: undefined };
    forget.push(settleAtExit({ client, url: `file:${path}`, opens }));
    opens.key = "the key";
    settleFilesInUse();
    expect(await walOf(path)).toBe(0);
    expect((await client.execute("SELECT name FROM sqlite_master")).rows).toHaveLength(1);
  });

  it.each([
    ["an escape", "with space.db", (path: string) => `file:${path.replaceAll(" ", "%20")}`],
    ["slashes before the path", "slashes.db", (path: string) => pathToFileURL(path).href],
    ["a query and a fragment", "query.db", (path: string) => `file:${path}?tls=0#x`],
  ])("finds the file of a URL with %s", async (_, name, urlOf) => {
    const path = join(directory, name);
    const client = await written(`file:${path.replaceAll(" ", "%20")}`);
    atExit(client, urlOf(path));
    settleFilesInUse();
    expect(await walOf(path)).toBe(0);
  });

  it.skipIf(process.platform === "win32")("finds the file of a URL with an authority", async () => {
    const path = join(directory, "authority.db");
    atExit(await written(`file:${path}`), `file://localhost${path}`);
    settleFilesInUse();
    expect(await walOf(path)).toBe(0);
  });

  it("leaves alone a file it was told to forget", async () => {
    const path = join(directory, "closed.db");
    const client = await written(`file:${path}`);
    atExit(client, `file:${path}`)();
    settleFilesInUse();
    expect(await walOf(path)).toBeGreaterThan(0);
  });

  it("does not create again a file that is gone, and goes on after one it cannot open", async () => {
    const gone = join(directory, "gone.db");
    const path = join(directory, "after.db");
    const client = await written(`file:${path}`);
    await copyFile(path, gone);
    atExit(client, `file:${gone}`);
    await rm(gone);
    atExit(client, `file:${directory}`);
    atExit(client, `file:${path}`);
    expect(settleFilesInUse).not.toThrow();
    await expect(stat(gone)).rejects.toThrow("ENOENT");
    expect(await walOf(path)).toBe(0);
  });

  it("listens to the exit once, however many files there are", async () => {
    const path = join(directory, "listened.db");
    const client = await written(`file:${path}`);
    const listening = () =>
      process.listeners("exit").filter((listener) => listener === settleFilesInUse).length;
    atExit(client, `file:${path}`);
    atExit(client, `file:${path}`);
    expect(listening()).toBe(1);
    for (const forgetExit of forget.splice(0)) forgetExit();
    atExit(client, `file:${path}`);
    expect(listening()).toBe(1);
  });
});
