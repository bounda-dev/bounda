import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BoundaApp,
  type Clock,
  type CommandPayloadArgs,
  createApp,
  DEFAULT_TENANT,
  type EventPayloadArgs,
  type PersonalDataForgottenPayload,
  type Registry,
  systemClock,
} from "@bounda-dev/core";
import type { Adapter, ForgetLedger } from "@bounda-dev/core/adapter";
import { forgetLedgerContract } from "@bounda-dev/core/adapter/testing";
import { masterKey } from "@bounda-dev/core/config";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlite } from "./index.ts";

const registry = {
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ name: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { name: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ name: command.payload.name })],
          },
        },
      },
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {},
} as unknown as Registry;

let directory: string;
let databases = 0;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-forget-ledger-"));
});

// The ledgers the contract opens are closed before the directory goes, so their files can go.
const opened: ForgetLedger[] = [];

afterAll(async () => {
  await Promise.all(opened.map((ledger) => ledger.close?.()));
  // libSQL lets go of a file that saw a write transaction only once its statements are garbage
  // collected, and Windows cannot delete a file still open: there, those stay behind in the
  // temporary directory.
  await rm(directory, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
  });
});

const pathOf = (name: string): string => join(directory, `${name}.db`);

const fresh = () => {
  databases += 1;
  return {
    store: pathOf(`store-${databases}`),
    ledger: pathOf(`ledger-${databases}`),
    keys: pathOf(`keys-${databases}`),
  };
};

// The master key every app here reads from its `env`.
const env = { BOUNDA_MASTER_KEY: "5hmVukCECFtCyFw3rgVhT/y8hR2OrZBY5JonQlvHN1U=" };

// Where an app's keys live: the master key in `env`, the tenant's key in a file of its own.
const keysOf = (path: string) => ({
  keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
  tenantKeys: sqlite({ path }),
});

describe("the forget ledger in a SQLite file", () => {
  forgetLedgerContract({
    create: async () => {
      const adapter = sqlite({ path: fresh().ledger });
      return async (tenant) => {
        const ledger = await adapter.createForgetLedger({ tenant });
        opened.push(ledger);
        return ledger;
      };
    },
  });
});

interface Paths {
  readonly store: string;
  readonly ledger: string;
  readonly keys: string;
}

// How far ahead a start after a restore runs: past the grace a reconciliation gives an intention,
// as a restore takes longer than that.
const LATER_MS = 2 * 60_000;

// The system's clock, `LATER_MS` ahead.
const later: Clock = {
  now: () => new Date(Date.now() + LATER_MS),
  after: (milliseconds, callback, options) => systemClock.after(milliseconds, callback, options),
};

const boot = (paths: Paths, clock: Clock = systemClock): Promise<BoundaApp> =>
  createApp({
    registry,
    config: {
      storage: sqlite({ path: paths.store, encrypt: false }),
      runtime: {
        personalData: {
          ...keysOf(paths.keys),
          forgetLedger: { store: sqlite({ path: paths.ledger }) },
        },
      },
    },
    env,
    clock,
  });

const register = async (app: BoundaApp, customerId: string): Promise<void> => {
  const commands = app.commands as unknown as Record<
    string,
    (payload: { customerId: string; name: string }) => Promise<unknown>
  >;
  await commands.registerCustomer?.({ customerId, name: `name of ${customerId}` });
};

const forgotten = async (app: BoundaApp): Promise<readonly (readonly [string, string])[]> =>
  (await app.events.read({ limit: 1000 }))
    .filter((event) => event.type === "PersonalDataForgotten")
    .map((event) => {
      const { personId, reason } = event.payload as PersonalDataForgottenPayload;
      return [personId, reason] as const;
    });

const nameOf = async (app: BoundaApp, customerId: string): Promise<unknown> =>
  (await app.exportPersonalData(customerId)).events[0]?.data.name;

// Starts the same app in a process of its own, which exits once the start resolved: two of them
// contend for the file's lock as instances on two machines would.
const startElsewhere = (paths: Paths): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createApp, systemClock } from "@bounda-dev/core";
        import { masterKey } from "@bounda-dev/core/config";
        import { sqlite } from "./index.ts";
        const customer = {
          state: { initialState: {} },
          events: {
            customerRegistered: {
              payload: ({ z, personal }) => z.object({ name: personal(z.string()) }),
              evolve: () => ({}),
            },
          },
          commands: {},
          policies: {},
          processes: {},
          literals: {},
        };
        const app = await createApp({
          registry: { aggregates: { customer }, readModels: {} },
          config: {
            storage: sqlite({ path: ${JSON.stringify(paths.store)}, encrypt: false }),
            runtime: {
              personalData: {
                keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
                tenantKeys: sqlite({ path: ${JSON.stringify(paths.keys)} }),
                forgetLedger: { store: sqlite({ path: ${JSON.stringify(paths.ledger)} }) },
              },
            },
          },
          env: ${JSON.stringify(env)},
          clock: {
            now: () => new Date(Date.now() + ${LATER_MS}),
            after: (milliseconds, callback, options) => systemClock.after(milliseconds, callback, options),
          },
        });
        await app.stop();`,
      ],
      { cwd: import.meta.dirname, stdio: ["ignore", "inherit", "inherit"] },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`the app exited with ${code}`)),
    );
  });

// An online copy, as a backup tool takes it while the app runs.
const backUp = async (from: string, to: string): Promise<void> => {
  const client = createClient({ url: `file:${from}` });
  try {
    await client.execute(`VACUUM INTO '${to}'`);
  } finally {
    client.close();
  }
};

// The copy goes to a file of its own, as a restore beside the lost database would: libSQL holds
// the old file until its statements are garbage collected, and Windows cannot replace it meanwhile.
const restore = async (backup: string): Promise<string> => {
  const to = pathOf(`restored-${databases}`);
  await copyFile(backup, to);
  return to;
};

describe("a former forget ledger in a SQLite file", () => {
  it("is refused at the start when it is the storage's own file, or the file of the ledger in force", async () => {
    const paths = fresh();
    const start = (formerForgetLedgers: readonly Adapter[]) =>
      createApp({
        registry: { aggregates: {}, readModels: {} },
        config: {
          storage: sqlite({ path: paths.store, encrypt: false }),
          runtime: {
            personalData: {
              ...keysOf(paths.keys),
              forgetLedger: { store: sqlite({ path: paths.ledger }) },
              formerForgetLedgers,
            },
          },
        },
        env,
      });
    await expect(start([sqlite({ path: paths.store, encrypt: false })])).rejects.toThrow(
      "runtime.personalData.formerForgetLedgers[0] points at the storage's own database, where no forget ledger was ever kept: remove it",
    );
    await expect(
      start([sqlite({ path: `${paths.ledger}.old` }), sqlite({ path: paths.ledger })]),
    ).rejects.toThrow(
      "runtime.personalData.formerForgetLedgers[1] is the ledger in force, runtime.personalData.forgetLedger.store: name only the ledgers the entries were kept in before",
    );
  });
});

describe("restoring a backup with a forget ledger", () => {
  it("forgets again whoever was forgotten after the backup was taken, and nobody on a normal start", async () => {
    const paths = fresh();
    const backup = pathOf(`backup-${databases}`);
    const before = await boot(paths);
    await register(before, "c-1");
    await register(before, "c-2");
    await backUp(paths.store, backup);
    await before.forget("c-1");
    await before.runUntilIdle();
    expect(await nameOf(before, "c-1")).toBeNull();
    await before.stop();

    const restoredPaths = { ...paths, store: await restore(backup) };
    const restored = await boot(restoredPaths, later);
    expect(await forgotten(restored)).toEqual([["c-1", "requested"]]);
    expect(await nameOf(restored, "c-1")).toBeNull();
    expect(await nameOf(restored, "c-2")).toBe("name of c-2");
    await restored.runUntilIdle();
    await restored.stop();

    const again = await boot(restoredPaths, later);
    expect(await forgotten(again)).toEqual([["c-1", "requested"]]);
    expect(await again.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    await again.stop();
  });

  it("forgets a person once when two processes start on the restored copy together", async () => {
    const paths = fresh();
    const backup = pathOf(`backup-${databases}`);
    const before = await boot(paths);
    await register(before, "c-1");
    await backUp(paths.store, backup);
    await before.forget("c-1");
    await before.runUntilIdle();
    await before.stop();

    const restoredPaths = { ...paths, store: await restore(backup) };
    // `VACUUM INTO` writes the copy in rollback-journal mode: two processes switching one file to
    // WAL at once fail with SQLITE_BUSY, as a first start of two instances on a new file would.
    const client = createClient({ url: `file:${restoredPaths.store}` });
    await client.execute("PRAGMA journal_mode = WAL");
    client.close();
    await Promise.all([startElsewhere(restoredPaths), startElsewhere(restoredPaths)]);
    const after = await boot(restoredPaths, later);
    expect(await forgotten(after)).toEqual([["c-1", "requested"]]);
    await after.stop();
  });

  it("commits on the restored copy the forgettings after the backup, a pending intention's included, each under its id", async () => {
    const paths = fresh();
    const backup = pathOf(`backup-${databases}`);
    const before = await boot(paths);
    await register(before, "c-1");
    await register(before, "c-2");
    await register(before, "c-3");
    await backUp(paths.store, backup);
    await before.forget("c-1");
    await before.stop();
    let crashing = false;
    const store = sqlite({ path: paths.store, encrypt: false });
    const stopped: Adapter = {
      ...store,
      createStorage: async () => {
        const opened = await store.createStorage();
        return {
          ...opened,
          transact: (work) =>
            crashing ? Promise.reject(new Error("the process stopped")) : opened.transact(work),
        };
      },
    };
    const stopping = await createApp({
      registry,
      config: {
        storage: stopped,
        runtime: {
          personalData: {
            ...keysOf(paths.keys),
            forgetLedger: { store: sqlite({ path: paths.ledger }) },
          },
        },
      },
      env,
    });
    // The process stops between the intention and the commit of c-2's forgetting.
    crashing = true;
    await expect(stopping.forget("c-2")).rejects.toThrow("the process stopped");
    crashing = false;
    await stopping.stop();

    const ledger = await sqlite({ path: paths.ledger }).createForgetLedger({
      tenant: DEFAULT_TENANT,
    });
    opened.push(ledger);
    const intentions = await ledger.read({ limit: 10 });
    expect(intentions.map(({ personId, reason }) => [personId, reason])).toEqual([
      ["c-1", "requested"],
      ["c-2", "requested"],
    ]);
    const restored = await boot({ ...paths, store: await restore(backup) }, later);
    expect(
      (await restored.events.read({ limit: 1000 }))
        .filter((event) => event.type === "PersonalDataForgotten")
        .map((event) => [event.aggregateId, event.id]),
    ).toEqual(intentions.map(({ personId, eventId }) => [personId, eventId]));
    expect(await nameOf(restored, "c-1")).toBeNull();
    expect(await nameOf(restored, "c-2")).toBeNull();
    expect(await nameOf(restored, "c-3")).toBe("name of c-3");
    await restored.stop();
  });

  it("refuses to start without a ledger, whose absence would bring a forgotten person back with the backup", async () => {
    const { store, keys } = fresh();
    await expect(
      createApp({
        registry,
        config: {
          storage: sqlite({ path: store, encrypt: false }),
          runtime: { personalData: keysOf(keys) },
        },
        env,
      }),
    ).rejects.toThrow(
      "The registry marks fields personal() or person(), so runtime.personalData.forgetLedger is required",
    );
  });
});
