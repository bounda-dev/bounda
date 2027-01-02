import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AppReader, type BoundaApp, createApp, createAppReader } from "@bounda-dev/core";
import { masterKey } from "@bounda-dev/core/config";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { closeConnectionsLeftOpen } from "./close-once.ts";
import { type SqliteOptions, sqlite } from "./index.ts";
import { registerCustomer, TEST_ENV, testRegistry } from "./test-app.ts";

const root = mkdtempSync(join(tmpdir(), "bounda-reader-"));
const stops: (() => Promise<void>)[] = [];
let directories = 0;

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

afterAll(() => {
  closeConnectionsLeftOpen();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
});

const fresh = (): string => {
  directories += 1;
  return join(root, String(directories));
};

interface Opening {
  readonly storage?: SqliteOptions;
  readonly tenant?: string;
}

const openingOf = (directory: string, { storage, tenant }: Opening) => ({
  registry: testRegistry,
  config: {
    storage: sqlite(storage ?? { path: join(directory, "app.db") }),
    runtime: {
      personalData: {
        keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
        tenantKeys: sqlite({ path: join(directory, "keys.db") }),
        forgetLedger: { store: sqlite({ path: join(directory, "ledger.db") }) },
      },
    },
  },
  env: TEST_ENV,
  ...(tenant === undefined ? {} : { tenant }),
});

const read = async (directory: string, opening: Opening = {}): Promise<AppReader> => {
  const reader = await createAppReader(openingOf(directory, opening));
  stops.push(() => reader.stop());
  return reader as unknown as AppReader;
};

// A directory where an app ran, kept Ada, and did `act`.
const ran = async (
  opening: Opening = {},
  act: (app: BoundaApp) => Promise<unknown> = async () => undefined,
  directory = fresh(),
): Promise<string> => {
  const app = await createApp(openingOf(directory, opening));
  await registerCustomer(app as unknown as BoundaApp, "ada");
  await act(app as unknown as BoundaApp);
  await app.runUntilIdle();
  await app.stop();
  return directory;
};

const recordOf = async (directory: string): Promise<unknown> => {
  const store = await sqlite({ path: join(directory, "keys.db") }).createTenantKeyStore();
  try {
    return await store.get("default");
  } finally {
    await store.close?.();
  }
};

const adaIn = async (reader: AppReader): Promise<unknown> =>
  (await reader.exportPersonalData("ada")).events[0]?.data.name;

describe("a libSQL file opened only to be read", () => {
  it("opens under the tenant's keys at another path than the app's, given no key of its own", async () => {
    const directory = await ran();
    const moved = join(directory, "moved.db").replaceAll("\\", "/");
    copyFileSync(join(directory, "app.db"), moved);
    const before = [readFileSync(moved), await recordOf(directory)];
    const reader = await read(directory, { storage: { path: moved } });
    expect(await adaIn(reader)).toBe("name of ada");
    expect((await reader.status()).files).toMatchObject([{ file: moved, state: "earlier" }]);
    await reader.stop();
    expect([readFileSync(moved), await recordOf(directory)]).toEqual(before);
  });

  it("stays in the clear, where the next start of the app would encrypt it", async () => {
    const path = join(fresh(), "app.db");
    const directory = await ran({ storage: { path, encrypt: false } }, undefined, join(path, ".."));
    const before = [readFileSync(path), await recordOf(directory)];
    const reader = await read(directory);
    expect(await adaIn(reader)).toBe("name of ada");
    expect((await reader.status()).files).toMatchObject([{ state: "clear" }]);
    await reader.stop();
    expect([readFileSync(path), await recordOf(directory)]).toEqual(before);
  });

  it("is refused in the clear when it is another tenant's", async () => {
    const path = join(fresh(), "app.db");
    const directory = join(path, "..");
    await ran({ storage: { path, encrypt: false }, tenant: "other" }, undefined, directory);
    await expect(read(directory, { tenant: "default" })).rejects.toThrow(
      /belongs to tenant other, and the app serves default/,
    );
  });

  it("is refused while its encryption is halfway, which only a start of the app finishes", async () => {
    const directory = await ran();
    writeFileSync(join(directory, "app.db.bounda-encrypting"), "{}");
    await expect(read(directory)).rejects.toThrow(/start the app, which finishes it/);
  });

  it("is refused when none of the tenant's keys opens it", async () => {
    const directory = await ran();
    writeFileSync(join(directory, "app.db"), "not a database".repeat(512));
    await expect(read(directory)).rejects.toThrow(/app\.db/);
    expect(readFileSync(join(directory, "app.db"), "utf8")).toMatch(/^not a database/);
  });

  it("says a forgotten tenant's may be deleted once its keys are destroyed, deleted or not", async () => {
    const directory = await ran({}, (app) => app.forgetTenant("default"));
    const told = { recipientsTold: true, forgetLedgerCleared: true, fileKeysDestroyed: true };
    expect((await (await read(directory)).status()).forgottenTenant).toEqual(told);
    // Another path, since Windows deletes no file a connection still waiting to be collected holds.
    const path = join(directory, "deleted.db");
    const reader = await read(directory, { storage: { path } });
    expect((await reader.status()).forgottenTenant).toEqual(told);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    ["path", (path: string) => ({ path })],
    ["URL", (path: string) => ({ url: pathToFileURL(path).href })],
  ])("is refused, and not created, when the %s names none", async (_, options) => {
    const directory = await ran();
    const path = join(directory, "missing.db");
    await expect(read(directory, { storage: options(path) })).rejects.toThrow(
      /There is no database file at .*missing\.db/,
    );
    expect(existsSync(path)).toBe(false);
  });
});
