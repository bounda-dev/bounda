import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Config } from "../config/types.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { ForgetLedgerUnreconciledError, RestoreUnreconciledError } from "../contracts/errors.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { PersonalDataModule } from "../modules/personal-data.ts";
import type { Registry } from "../modules/registry.ts";
import { stamped } from "../testing/stamped.ts";
import { createApp } from "./app.ts";
import { createAppReader } from "./app-reader.ts";
import { gdpr } from "./laws/gdpr.ts";
import { defineForgetLedger } from "./personal-data/forget-ledger.ts";
import { FORGET_LEDGER_RESTORED } from "./personal-data/landing.ts";
import { masterKey } from "./personal-data/master-key.ts";
import { FORGET_LEDGER_GRACE_MS, FORGET_LEDGER_PAGE } from "./personal-data/reconciliation.ts";
import { blockedRowOf } from "./personal-data/redaction-parts.ts";
import { waitsRowOf } from "./personal-data/redaction-waits.ts";
import { defineTenantKeyStore } from "./personal-data/tenant-key-source.ts";
import {
  RESTORE_COUNT_MARK,
  RESTORE_DECLARING,
  RESTORE_MARK,
  RESTORE_UNCLAIMED,
  RESTORES_FOUND,
} from "./shared/restores.ts";
import { unreadableParts } from "./status.ts";
import { under } from "./test-support.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const LATER = new Date(START.getTime() + 10 * FORGET_LEDGER_GRACE_MS);
const ADA = "c-1";

interface Declared {
  // What the code declares of a category, by its name.
  readonly categories: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly address?: string;
  readonly event?: string;
}

const BY_LAW = { basis: "legal-obligation", retention: "6y" };
const SHORTER = { basis: "legal-obligation", retention: "30d" };
const DEPLOYED: Declared = { categories: { orders: BY_LAW } };

const registryOf = ({ categories, address = "orders", event = "ordered" }: Declared): Registry => {
  const said = {
    purposes: ["Serve the person"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  return stamped({
    personalData: under(
      {
        automatedDecisions: {},
        categories: Object.fromEntries(
          Object.entries(categories).map(([name, rule]) => [name, { ...rule, ...said }]),
        ),
      } as unknown as PersonalDataModule,
      [gdpr],
    ),
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          [event]: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                address: personal(z.string(), { category: address as never }),
              }),
            evolve: () => ({}),
          },
        },
        ...(event === "ordered" ? {} : { upcasts: { [event]: { formerly: ["Ordered"] } } }),
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: unknown) => unknown> }) => [
                events[event]?.({ name: "Ada", address: "1 Main St" }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const env = { MASTER: btoa("k".repeat(32)) };
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

interface Stores {
  readonly storage: Adapter;
  readonly ledger: Adapter;
  readonly keys: Adapter;
}

type PersonalDataConfig = NonNullable<NonNullable<Config["runtime"]>["personalData"]>;

const stores = (): Stores => ({
  storage: createNodeSqliteAdapter().adapter,
  ledger: memory(),
  keys: memory(),
});

const configOf = ({ storage, ledger, keys }: Stores, personalData: PersonalDataConfig = {}) => ({
  storage,
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "MASTER" }),
      tenantKeys: keys,
      ...(personalData.formerForgetLedgers === undefined
        ? { forgetLedger: { store: ledger } }
        : {}),
      ...personalData,
    },
  },
});

const clockAt = (at: Date) => createFixedClock(at);

const start = async (on: Stores, declared = DEPLOYED, at = START) => {
  const app = await createApp({
    registry: registryOf(declared),
    config: configOf(on),
    env,
    clock: clockAt(at),
  });
  stops.push(() => app.stop());
  return app;
};

const read = async (
  on: Stores,
  declared = DEPLOYED,
  at = LATER,
  personalData: PersonalDataConfig = {},
) => {
  const reader = await createAppReader({
    registry: registryOf(declared),
    config: configOf(on, personalData),
    env,
    clock: clockAt(at),
  });
  stops.push(() => reader.stop());
  return reader;
};

// Stores an app ran on, where `person` ordered something.
const ordered = async (): Promise<Stores> => {
  const on = stores();
  const app = await start(on);
  await (app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>).order?.({
    customerId: ADA,
  });
  await app.runUntilIdle();
  await app.stop();
  return on;
};

const told = async ({ ledger }: Stores, entry: object): Promise<void> => {
  const store = await ledger.createForgetLedger({ tenant: "default" });
  await store.append([
    {
      personId: ADA,
      categories: null,
      eventId: "01990000-0000-7000-8000-000000000001",
      forgottenAt: START.toISOString(),
      reason: "requested",
      ...entry,
    },
  ]);
  await store.close?.();
};

const redacted = (id: string) => ({
  id,
  aggregateType: "customer",
  aggregateId: ADA,
  type: "Ordered",
  fields: ["name"],
});

describe("an app opened only to be read, whose forget ledger tells what the database lacks", () => {
  it.each([
    ["a forgetting committed", {}],
    ["one a process stopped before committing", { committed: false }],
  ] as const)("hands out nothing of anyone for %s", async (_, entry) => {
    const on = await ordered();
    await told(on, entry);
    const reader = await read(on);
    await expect(reader.exportPersonalData(ADA)).rejects.toBeInstanceOf(RestoreUnreconciledError);
    await expect(reader.recipientsOf(ADA)).rejects.toBeInstanceOf(RestoreUnreconciledError);
    expect((await reader.status()).forgetLedger).toMatchObject({ reconciled: false });
    expect((await reader.getLag()).forgetLedger).toEqual({ reconciled: false });
    expect((await reader.status()).lag).toMatchObject({ forgetLedger: { reconciled: false } });

    await (await start(on, DEPLOYED, LATER)).stop();
    const settled = await read(on);
    expect(await settled.recipientsOf(ADA)).toEqual([]);
    expect((await settled.status()).lag).toMatchObject({ forgetLedger: { reconciled: true } });
  });

  it("hands out nothing for what only a former ledger tells", async () => {
    const on = await ordered();
    await told(on, {});
    const reader = await read(on, DEPLOYED, LATER, { formerForgetLedgers: [on.ledger] });
    await expect(reader.exportPersonalData(ADA)).rejects.toBeInstanceOf(RestoreUnreconciledError);
  });

  it.each([
    ["an intention an app may be committing now", { committed: false }, START, {}],
    ["a person the database holds nothing of", { personId: "c-9" }, LATER, {}],
    ["what waits for newer code", { invented: true }, LATER, { waiting: 1, blocked: 0 }],
  ] as const)("reads on for %s", async (_, entry, at, counted) => {
    const on = await ordered();
    await told(on, entry);
    const reader = await read(on, DEPLOYED, at);
    expect(JSON.stringify(await reader.exportPersonalData(ADA))).toContain("1 Main St");
    expect((await reader.status()).forgetLedger).toMatchObject({ reconciled: true, ...counted });
  });

  it("reads on for a redaction no code applies whole, and counts it", async () => {
    const on = await ordered();
    const eventId = "01990000-0000-7000-8000-000000000002";
    const stored = await on.storage.createStorage();
    const [event] = await stored.eventStore.readAll({ afterPosition: 0, limit: 1 });
    await stored.checkpointStore.set(blockedRowOf(eventId), START.getTime());
    await stored.close();
    await told(on, { eventId, redaction: { events: [redacted(event?.id ?? "")] } });
    const reader = await read(on);
    expect(JSON.stringify(await reader.exportPersonalData(ADA))).toContain("1 Main St");
    expect((await reader.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 1 });
  });
});

describe("an app opened only to be read, by what its stores keep of a restore", () => {
  const rowIn = async ({ storage }: Stores, row: string, position: number): Promise<void> => {
    const stored = await storage.createStorage();
    await stored.checkpointStore.set(row, position);
    await stored.close();
  };

  it("hands out nothing while the database keeps a restore nobody reconciled", async () => {
    const on = await ordered();
    await rowIn(on, FORGET_LEDGER_RESTORED, START.getTime());
    const reader = await read(on);
    await expect(reader.exportPersonalData(ADA)).rejects.toBeInstanceOf(RestoreUnreconciledError);
    expect((await reader.status()).forgetLedger).toMatchObject({
      reconciled: false,
      waiting: null,
      blocked: null,
    });
  });

  it.each([
    ["restored in place, and not counted by an app yet", [RESTORE_UNCLAIMED]],
    ["whose restore was declared, and not handled yet", [RESTORE_DECLARING]],
  ])("hands out nothing of a database %s", async (_, rows) => {
    const on = await ordered();
    for (const row of [RESTORES_FOUND, ...rows]) await rowIn(on, row, 1);
    await expect((await read(on)).exportPersonalData(ADA)).rejects.toBeInstanceOf(
      RestoreUnreconciledError,
    );
  });

  it.each([
    ["changes", RESTORE_MARK],
    ["restores", RESTORE_COUNT_MARK],
  ])("hands out nothing where the ledger knows of %s the database lacks", async (_, mark) => {
    const on = await ordered();
    const store = await on.ledger.createForgetLedger({ tenant: "default" });
    await store.raiseMark(mark, { value: 1_000, raisedAt: START.toISOString() });
    await store.close?.();
    await expect((await read(on)).exportPersonalData(ADA)).rejects.toBeInstanceOf(
      RestoreUnreconciledError,
    );
  });

  it("reads on for a redaction an app left waiting for the previous code to stop", async () => {
    const on = await ordered();
    const intention = {
      eventId: "01990000-0000-7000-8000-000000000003",
      forgottenAt: START.toISOString(),
    };
    await rowIn(on, waitsRowOf(intention, "e-1"), 1);
    await told(on, { ...intention, redaction: { events: [redacted("e-1")] } });
    const reader = await read(on);
    expect(JSON.stringify(await reader.exportPersonalData(ADA))).toContain("1 Main St");
    expect((await reader.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });
  });

  it("finds what the database lacks past the first page of the ledger", async () => {
    const on = await ordered();
    const store = await on.ledger.createForgetLedger({ tenant: "default" });
    await store.append(
      Array.from({ length: FORGET_LEDGER_PAGE + 1 }, (_, at) => ({
        personId: at === FORGET_LEDGER_PAGE ? ADA : `nobody-${at}`,
        categories: null,
        eventId: `e-${String(at).padStart(6, "0")}`,
        forgottenAt: START.toISOString(),
        reason: "requested" as const,
      })),
    );
    await store.close?.();
    const reader = await read(on);
    await expect(reader.exportPersonalData(ADA)).rejects.toBeInstanceOf(RestoreUnreconciledError);
  });
});

describe("an app opened only to be read, over stores of the app's own", () => {
  const ownLedger = ({ ledger }: Stores, down: { now: boolean }) =>
    defineForgetLedger(async ({ tenant }) => {
      const store = await ledger.createForgetLedger({ tenant });
      const read =
        <Args extends readonly unknown[], T>(call: (...args: Args) => Promise<T>) =>
        async (...args: Args): Promise<T> => {
          if (down.now) throw new Error("ledger down");
          return call(...args);
        };
      return { ...store, readLanded: read(store.readLanded), readMark: read(store.readMark) };
    });

  it("reads them, in force or former", async () => {
    const on = await ordered();
    const up = { now: false };
    const reader = await read(on, DEPLOYED, LATER, {
      tenantKeys: defineTenantKeyStore(() => on.keys.createTenantKeyStore()),
      formerTenantKeys: [defineTenantKeyStore(() => createMemoryTenantKeyStore())],
      forgetLedger: { store: ownLedger(on, up) },
      formerForgetLedgers: [ownLedger({ ...on, ledger: memory() }, up)],
    });
    expect(JSON.stringify(await reader.exportPersonalData(ADA))).toContain("1 Main St");
  });

  it.each(["in force", "former"])("says what it can while the ledger %s is down", async (which) => {
    const on = await ordered();
    const down = { now: true };
    const store = ownLedger(on, down);
    const reader = await read(
      on,
      { categories: { orders: SHORTER } },
      LATER,
      which === "former" ? { formerForgetLedgers: [store] } : { forgetLedger: { store } },
    );
    await expect(reader.exportPersonalData(ADA)).rejects.toBeInstanceOf(
      ForgetLedgerUnreconciledError,
    );
    const status = await reader.status();
    expect(unreadableParts(status)).toContain("forgetLedger");
    expect((await reader.getLag()).forgetLedger).toEqual({ reconciled: false });
    expect(await reader.personalDataChanges()).toMatchObject([{ category: "orders" }]);
    down.now = false;
    expect(JSON.stringify(await reader.exportPersonalData(ADA))).toContain("1 Main St");
  });

  it("is refused over an adapter that cannot be opened only to be read", async () => {
    const on = await ordered();
    const { readOnly: _, ...storage } = on.storage;
    await expect(read({ ...on, storage: storage as Adapter })).rejects.toThrow(
      /has no readOnly\(\), which opening an app only to read it asks/,
    );
  });
});

describe("the personal data changes of an app opened only to be read", () => {
  const kept = { categories: { orders: BY_LAW, spare: BY_LAW } };
  it.each<readonly [string, Declared, Declared, number]>([
    ["a category shortened", DEPLOYED, { categories: { orders: SHORTER } }, 1],
    [
      "a category shortened with no data of it",
      kept,
      { categories: { orders: BY_LAW, spare: SHORTER } },
      0,
    ],
    [
      "a field moved",
      kept,
      { categories: { orders: BY_LAW, spare: SHORTER }, address: "spare" },
      1,
    ],
    [
      "a field moved in an event renamed",
      kept,
      { categories: { orders: BY_LAW, spare: SHORTER }, address: "spare", event: "bought" },
      1,
    ],
  ])("are those the app would ask of, for %s", async (_, before, after, count) => {
    const on = stores();
    const app = await start(on, before);
    await (
      app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
    ).order?.({ customerId: ADA });
    await app.runUntilIdle();
    await app.stop();
    const tables = await on.storage.inspect();
    const reader = await read(on, after);
    const changes = await reader.personalDataChanges();
    const preview = await reader.previewPersonalDataChanges();
    expect((await reader.status()).personalDataChanges).toEqual(changes);
    expect(await on.storage.inspect()).toEqual(tables);

    const deployed = await start(on, after, LATER);
    expect(changes).toEqual(await deployed.personalDataChanges());
    expect(preview.changes).toEqual((await deployed.previewPersonalDataChanges()).changes);
    expect(changes).toHaveLength(count);
  });
});

describe("the tenant of an app opened only to be read", () => {
  it("is frozen while its record says so, though a copy restored brought its fence back open", async () => {
    const on = await ordered();
    const app = await start(on);
    await app.freezeTenant("default");
    await app.stop();
    const reader = await read(on);
    expect((await reader.status()).frozenTenant).toEqual({
      frozenAt: START.toISOString(),
      whole: true,
    });
    const stored = await on.storage.createStorage();
    await stored.fence.set({ state: "open", token: "restored" });
    await stored.close();
    expect((await reader.status()).frozenTenant).toEqual({
      frozenAt: START.toISOString(),
      whole: false,
    });
    expect((await reader.getLag()).frozen).toBe(true);
  });

  it("answers its lag while the record of its keys cannot be read", async () => {
    const on = await ordered();
    const down = { now: false };
    const reader = await read(on, DEPLOYED, LATER, {
      tenantKeys: defineTenantKeyStore(async () => {
        const store = await on.keys.createTenantKeyStore();
        const get: typeof store.get = async (tenant) => {
          if (down.now) throw new Error("keys down");
          return store.get(tenant);
        };
        return { ...store, get };
      }),
    });
    down.now = true;
    expect(await reader.getLag()).toMatchObject({ frozen: false, lastPosition: 1 });
  });

  it("is given no key, and bound to no database, where no app started with keys yet", async () => {
    const plain: Registry = stamped({ aggregates: {}, readModels: {} } as unknown as Registry);
    // On a file: no keys a database in memory brings.
    const path = join(mkdtempSync(join(tmpdir(), "bounda-reader-")), "app.db");
    const on = { ...stores(), storage: createNodeSqliteAdapter(path).adapter };
    const app = await createApp({ registry: plain, config: { storage: on.storage } });
    await app.stop();
    const before = [await on.storage.inspect(), await on.keys.inspect()];
    const reader = await createAppReader({ registry: plain, config: configOf(on), env });
    expect(await reader.deadLetters.list()).toEqual([]);
    expect((await reader.status()).tenant).not.toBeNull();
    await reader.stop();
    expect([await on.storage.inspect(), await on.keys.inspect()]).toEqual(before);
  });
});
