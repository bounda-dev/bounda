import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): (() => Adapter) => {
  const adapter = memory();
  return () => adapter;
};

// Every start opens the file anew, as a deployment's instances do.
const onFile = (): (() => Adapter) => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-command-lineage-"));
  directories.push(directory);
  return () => {
    const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
    databases.push(sqlite.db);
    return sqlite.adapter;
  };
};

// An order aggregate with a command by each key, each with the `formerly` given for it.
const app = (
  commands: readonly string[],
  formerly: Readonly<Record<string, readonly string[]>> = {},
): Registry =>
  stamped({
    aggregates: {
      order: {
        events: {},
        commands: Object.fromEntries(
          commands.map((key) => [
            key,
            {
              module: { handler: () => [] },
              ...(formerly[key] === undefined ? {} : { upcasts: { formerly: formerly[key] } }),
            },
          ]),
        ),
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

let starts = 0;

const start = async (open: () => Adapter, registry: Registry): Promise<void> => {
  starts += 1;
  const started = await createApp<Registry>({
    registry,
    config: { storage: open() },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(new Date("2026-06-01T00:00:00.000Z")),
    logger: silentLogger,
  });
  await started.stop();
};

// The command names the store recorded, `PayOrder:SettleOrder:current`.
const commandNamesOf = async (open: () => Adapter): Promise<readonly string[]> =>
  (await (await open().createStorage()).eventStore.lineageNames())
    .filter(({ kind }) => kind === "command")
    .map(({ scope, name, identity, role }) => `${scope}${name}:${identity}:${role}`)
    .sort();

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("the lineages of an app's commands, on %s", (_name, storeOf) => {
  it("records each command's names, app-wide, and keeps the identity across a rename and back", async () => {
    const open = storeOf();
    await start(open, app(["payOrder"]));
    expect(await commandNamesOf(open)).toEqual(["PayOrder:PayOrder:current"]);
    await start(open, app(["settleOrder"], { settleOrder: ["PayOrder"] }));
    expect(await commandNamesOf(open)).toEqual([
      "PayOrder:PayOrder:former",
      "SettleOrder:PayOrder:current",
    ]);
    await start(open, app(["payOrder"], { payOrder: ["SettleOrder"] }));
    expect(await commandNamesOf(open)).toEqual([
      "PayOrder:PayOrder:current",
      "SettleOrder:PayOrder:former",
    ]);
  });

  it("refuses a new command under a name another took in formerly, and code from before the rename", async () => {
    const open = storeOf();
    await start(open, app(["payOrder"]));
    await start(open, app(["settleOrder"], { settleOrder: ["PayOrder"] }));
    await expect(start(open, app(["settleOrder", "payOrder"]))).rejects.toThrow(
      new ConfigurationError(
        'The store holds names of commands this code does not account for:\n- PayOrder, SettleOrder: the store holds "PayOrder" and "SettleOrder" as names of one command, so two commands cannot take them: keep each in the formerly of one command, and give a new command a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
      ),
    );
    await expect(start(open, app(["payOrder"]))).rejects.toThrow(
      'PayOrder: it takes "PayOrder", which the store holds as a name of the command "SettleOrder", which this code does not declare: if PayOrder is that command renamed back, list "SettleOrder" in its formerly; if it is a new command, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    );
    expect(await commandNamesOf(open)).toEqual([
      "PayOrder:PayOrder:former",
      "SettleOrder:PayOrder:current",
    ]);
  });

  it("starts code that removed a command, and keeps its names as recorded", async () => {
    const open = storeOf();
    await start(open, app(["payOrder", "settleOrder"], { settleOrder: ["ChargeOrder"] }));
    await start(open, app(["payOrder"]));
    expect(await commandNamesOf(open)).toEqual([
      "ChargeOrder:ChargeOrder:former",
      "PayOrder:PayOrder:current",
      "SettleOrder:ChargeOrder:current",
    ]);
  });
});
