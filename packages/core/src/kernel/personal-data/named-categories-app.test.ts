import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { CategoryAheadError, ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import { PROCESSING_RESTRICTED_EVENT } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { createRecordingLogger, landedRowFor, ledgerFor } from "../test-support.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

// Whether the code declares `marketing`, and whether a recipient is told of it.
interface Deploy {
  readonly marketing: boolean;
  readonly mailer?: boolean;
}

const told = async () => undefined;

const registryOf = ({ marketing, mailer = false }: Deploy): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: { basis: "consent", retention: "30d", ...said },
        ...(marketing ? { marketing: { basis: "consent", retention: "30d", ...said } } : {}),
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          noteTaken: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ note: personal(z.string(), { category: "contact" as never }) }),
            evolve: () => ({}),
          },
          ...(marketing
            ? {
                topicChosen: {
                  payload: ({ z, personal }: EventPayloadArgs) =>
                    z.object({ topic: personal(z.string(), { category: "marketing" as never }) }),
                  evolve: () => ({}),
                },
              }
            : {}),
        },
        ...(mailer
          ? {
              ports: {
                mailer: {
                  mailchimp: {
                    default: {},
                    recipient: { name: "Mailchimp", kind: "processor", country: "DE" },
                  },
                },
              },
              recipients: {
                mailer: {
                  sendsPersonalData: { categories: ["marketing"] },
                  onPersonalDataForgotten: told,
                  onProcessingRestricted: told,
                  onProcessingRestrictionLiftAnnounced: told,
                  onProcessingRestrictionLifted: told,
                  onPersonalDataRedacted: told,
                  onTenantForgotten: told,
                },
              },
            }
          : {}),
        commands: {
          takeNote: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), note: notPersonal(z.string()) }),
              handler: ({
                command: { payload },
                events,
              }: {
                readonly command: { readonly payload: { readonly note: string } };
                readonly events: Record<string, (payload: unknown) => unknown>;
              }) => [events.noteTaken?.({ note: payload.note })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      notes: {
        view: {
          fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().notPersonal() }),
          holdsPersonalData: false,
        },
        projections: {
          customer: {
            noteTaken: {
              project: async ({
                event,
                table,
              }: {
                event: StoredEvent;
                table: Table<{ customerId: string }>;
              }) => {
                await table.upsert({ customerId: event.aggregateId });
              },
            },
          },
        },
        queries: {},
      },
    },
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;

const START = new Date("2026-03-01T00:00:00.000Z");

const env = {
  BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
};

// With `keys`, the tenant's keys and its record kept there, as a frozen tenant's needs.
const configOf = (adapter: Adapter, keys?: TenantKeyStore): Config => ({
  storage: adapter,
  runtime: {
    personalData: {
      retention: "1y",
      forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" },
      ...(keys === undefined
        ? {}
        : {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => keys),
          }),
    },
  },
});

const started = async (adapter: Adapter, deploy: Deploy, keys?: TenantKeyStore) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: configOf(adapter, keys),
    env,
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
  });
  stops.push(() => app.stop());
  return app;
};

// A person who holds a key in `contact` alone, never one in `marketing`.
const noted = async (adapter: Adapter, deploy: Deploy, keys?: TenantKeyStore) => {
  const app = await started(adapter, deploy, keys);
  await (
    app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
  ).takeNote?.({ customerId: "c-1", note: "call after five" });
  await app.runUntilIdle();
  return app;
};

const DROPPED = new ConfigurationError(
  'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "marketing". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
);

const UNREAD = new ConfigurationError(
  'bounda.personal-data.ts neither declares nor retires categories the forget ledger names in entries the database has yet to read: "marketing". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
);

// An intention of forgetting c-1's `marketing` as a Bounda that recorded no category wrote it,
// young at the start's time.
const intention: ForgetLedgerEntry = {
  personId: "c-1",
  categories: ["marketing"],
  eventId: "never-committed",
  forgottenAt: "2026-03-01T00:00:00.000Z",
  reason: "requested",
  committed: false,
};

// What the store's catalogue of categories holds.
const recorded = async (adapter: Adapter): Promise<readonly string[]> => {
  const storage = await adapter.createStorage();
  try {
    return await storage.personalKeys.recordedCategories();
  } finally {
    await storage.close();
  }
};

// An intention of restricting c-1's `marketing`, whose application would record the category,
// past the grace its commit is waited for at the start's time.
const restricting: ForgetLedgerEntry = {
  personId: "c-1",
  categories: null,
  eventId: "never-committed-restriction",
  forgottenAt: "2026-02-28T23:00:00.000Z",
  reason: "requested",
  committed: false,
  restriction: {
    type: PROCESSING_RESTRICTED_EVENT,
    payload: {
      personId: "c-1",
      ground: "accuracy-contested",
      categories: ["marketing" as never],
      callsOff: [],
      restrictions: [
        {
          ground: "accuracy-contested",
          categories: ["marketing" as never],
          since: "2026-02-28T23:00:00.000Z",
        },
      ],
    },
  },
};

const appended = async (adapter: Adapter, entry: ForgetLedgerEntry): Promise<void> =>
  (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([entry]);

// The ledger of `adapter`, whose reads of entries fail while `down` says so.
const flakyLedgerOf = (adapter: Adapter, down: () => boolean) =>
  defineForgetLedger(async ({ tenant }) => {
    const inner = await ledgerFor(adapter).createForgetLedger({ tenant });
    return {
      append: (entries, options) => inner.append(entries, options),
      read: (args) => inner.read(args),
      readLanded: (args) =>
        down() ? Promise.reject(new Error("ledger is down")) : inner.readLanded(args),
      readMark: (name) => inner.readMark(name),
      raiseMark: (name, mark) => inner.raiseMark(name, mark),
      clear: () => inner.clear(),
      fence: inner.fence,
    };
  });

const startedOver = async (
  adapter: Adapter,
  deploy: Deploy,
  ledger: ReturnType<typeof flakyLedgerOf>,
  logger = createRecordingLogger().logger,
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: {
      storage: adapter,
      runtime: { personalData: { retention: "1y", forgetLedger: { store: ledger } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
    logger,
  });
  stops.push(() => app.stop());
  return app;
};

const frozen = async (adapter: Adapter): Promise<void> => {
  const storage = await adapter.createStorage();
  await storage.fence.set({
    state: "frozen",
    tenant: DEFAULT_TENANT,
    since: "2026-03-01T00:00:00.000Z",
  });
  await storage.close();
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a category no key was added in, on %s", (_name, adapterOf) => {
  it("is dropped by code that starts, when nothing the store holds names it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.stop();

    await expect(started(adapter, { marketing: false })).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it once a restriction named it, and starts once it is declared again", async () => {
    const adapter = adapterOf();
    const storage = await adapter.createStorage();
    const app = await noted(adapter, { marketing: true });
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] as never });
    await app.stop();
    expect(await storage.personalKeys.list("c-1")).not.toContainEqual(
      expect.objectContaining({ category: "marketing" }),
    );

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
    await expect(started(adapter, { marketing: true })).resolves.toBeDefined();
  });

  it("refuses a rebuild with no app of code that dropped it, as it refuses the start", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] as never });
    await app.stop();
    const rebuild = (deploy: Deploy) =>
      rebuildReadModel({ registry: registryOf(deploy), config: configOf(adapter), name: "notes" });

    await expect(rebuild({ marketing: false })).rejects.toThrow(DROPPED);
    await expect(rebuild({ marketing: true })).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it once a forgetting named it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.forget("c-1", { categories: ["marketing"] as never });
    await app.stop();

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
  });

  it("refuses the start of code that dropped it while the forget ledger, in another database, holds an intention naming it that a Bounda which recorded none wrote", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true });
    await app.stop();
    await appended(adapter, intention);
    const storage = await adapter.createStorage();
    expect(await storage.personalKeys.recordedCategories()).not.toContain("marketing");

    await expect(started(adapter, { marketing: false })).rejects.toThrow(UNREAD);
    await expect(started(adapter, { marketing: true })).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it once the start's reconciliation reads a ledger the check before could not, which the intention left unapplied names", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    await appended(adapter, intention);
    await appended(adapter, restricting);
    let failures = 1;

    await expect(
      startedOver(
        adapter,
        { marketing: false },
        flakyLedgerOf(adapter, () => {
          failures -= 1;
          return failures >= 0;
        }),
      ),
    ).rejects.toThrow(UNREAD);
    expect(failures).toBeLessThan(-1);
    // The reconciliation left the intention as it was, for the refusal.
    expect(await recorded(adapter)).not.toContain("marketing");
    await expect(started(adapter, { marketing: false })).rejects.toThrow(UNREAD);
  });

  it("refuses the start of code that dropped it once the start's reconciliation opens a former store of the ledger the check before could not, which holds an intention naming it", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    const kept = memory();
    await appended(kept, intention);
    await appended(kept, restricting);
    let opens = 0;
    const former = defineForgetLedger(async ({ tenant }) => {
      opens += 1;
      if (opens === 1) throw new Error("the former store is down");
      return ledgerFor(kept).createForgetLedger({ tenant });
    });
    starts += 1;
    const app = createApp({
      registry: registryOf({ marketing: false }),
      config: {
        ...configOf(adapter),
        runtime: {
          personalData: {
            retention: "1y",
            forgetLedger: { store: ledgerFor(adapter) },
            formerForgetLedgers: [former],
          },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
    });
    stops.push(async () => (await app.catch(() => null))?.stop());

    await expect(app).rejects.toThrow(UNREAD);
    expect(opens).toBeGreaterThan(1);
    expect(await recorded(adapter)).not.toContain("marketing");
  });

  it("leaves unapplied, in a running app of code that dropped it, a restriction naming it that newer code wrote and never committed, which the next start refuses", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
    starts += 1;
    const app = await createApp({
      registry: registryOf({ marketing: false }),
      config: configOf(adapter),
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock,
    });
    stops.push(() => app.stop());
    await appended(adapter, restricting);
    // One after it, which the row may not move past it for.
    await appended(adapter, {
      ...intention,
      personId: "nobody",
      categories: null,
      eventId: "later",
    });
    clock.advance(60 * 60_000);
    await app.runUntilIdle();
    await app.stop();

    expect(await recorded(adapter)).not.toContain("marketing");
    await expect(started(adapter, { marketing: false })).rejects.toThrow(UNREAD);
  });

  it("refuses to freeze, in a running app of code that dropped it, while a restriction naming it that newer code wrote waits, the database left open, once it committed what else the ledger holds", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    starts += 1;
    const app = await createApp({
      registry: registryOf({ marketing: false }),
      config: configOf(adapter),
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
    });
    stops.push(() => app.stop());
    await appended(adapter, restricting);
    await appended(adapter, { ...intention, categories: null, eventId: "forgetting" });

    await expect(app.freezeTenant(DEFAULT_TENANT)).rejects.toThrow(
      new CategoryAheadError("marketing"),
    );
    expect((await app.status()).frozenTenant).toBeNull();
    expect(await recorded(adapter)).not.toContain("marketing");
    const storage = await adapter.createStorage();
    expect(await storage.personalKeys.get("c-1", "contact")).toBeNull();
    await storage.close();
  });

  it("reads past, in a running app of code that dropped it, an entry naming it that newer code committed", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
    starts += 1;
    const old = await createApp({
      registry: registryOf({ marketing: false }),
      config: configOf(adapter),
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock,
    });
    stops.push(() => old.stop());
    const newer = await started(adapter, { marketing: true });
    await newer.restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["marketing"] as never,
    });
    await newer.forget("c-1");
    await newer.stop();
    clock.advance(60 * 60_000);
    await old.runUntilIdle();

    const ledger = await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT });
    const [last] = (await ledger.readLanded({ limit: 100 })).slice(-1);
    const storage = await adapter.createStorage();
    expect(await storage.checkpointStore.get(await landedRowFor(ledger))).toBe(last?.landed);
  });

  it("reads past, in a running app of code that dropped it, a disclosure naming it that the database holds", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
    starts += 1;
    const old = await createApp({
      registry: registryOf({ marketing: false }),
      config: configOf(adapter),
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock,
    });
    stops.push(() => old.stop());
    const disclosure = {
      port: "mailer",
      implementation: "mailchimp",
      recipient: "Mailchimp",
      laws: { gdpr: { kind: "processor" as const, transfer: null } },
      country: "DE",
      category: "marketing",
    };
    const storage = await adapter.createStorage();
    await storage.recipients.disclose([{ person: "c-1", ...disclosure }], restricting.forgottenAt);
    await appended(adapter, {
      personId: "c-1",
      categories: null,
      eventId: "disclosed",
      forgottenAt: restricting.forgottenAt,
      reason: "requested",
      disclosure,
    });
    await appended(adapter, {
      ...intention,
      personId: "nobody",
      categories: null,
      eventId: "later",
    });
    clock.advance(60 * 60_000);
    await old.runUntilIdle();

    const ledger = await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT });
    const [last] = (await ledger.readLanded({ limit: 100 })).slice(-1);
    expect(await storage.checkpointStore.get(await landedRowFor(ledger))).toBe(last?.landed);
  });

  it("refuses a frozen tenant's start of code that dropped it, as any start", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    await appended(adapter, intention);
    await frozen(adapter);

    await expect(started(adapter, { marketing: false })).rejects.toThrow(UNREAD);
  });

  it("holds the thaw of a tenant whose frozen start could not read the ledger until code that declares it reads it", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    await appended(adapter, intention);
    await appended(adapter, restricting);
    await frozen(adapter);
    let down = true;
    const { logger, entries } = createRecordingLogger();
    const app = await startedOver(
      adapter,
      { marketing: false },
      flakyLedgerOf(adapter, () => down),
      logger,
    );
    down = false;
    await app.unfreezeTenant(DEFAULT_TENANT);
    await app.runUntilIdle();

    expect(entries).toContainEqual({
      level: "error",
      message: "what the start left for the tenant to thaw could not be done yet",
      fields: { errorCode: "INVALID_CONFIGURATION", errorName: "ConfigurationError" },
    });
    expect(await recorded(adapter)).not.toContain("marketing");
  });

  it("refuses to apply by hand, before applying anything, an entry that names it in code that dropped it", async () => {
    const adapter = adapterOf();
    await (await noted(adapter, { marketing: true })).stop();
    const app = await started(adapter, { marketing: false });
    const applied = app.applyAgain([
      { ...intention, eventId: "by-hand", forgottenAt: "2026-01-01T00:00:00.000Z" },
    ]);

    await expect(applied).rejects.toThrow(ValidationError);
    await expect(applied).rejects.toThrow(
      'applyAgain names categories the app does not have: "marketing". Applying an entry records what it names',
    );
    const storage = await adapter.createStorage();
    expect(await storage.personalKeys.recordedCategories()).not.toContain("marketing");
  });

  it("refuses the start of code that dropped it once a recipient was declared told of it", async () => {
    const adapter = adapterOf();
    const app = await noted(adapter, { marketing: true, mailer: true });
    await app.stop();

    await expect(started(adapter, { marketing: false })).rejects.toThrow(DROPPED);
  });

  it("refuses the start, a rebuild and a prune of code that dropped it once a start on the frozen tenant declared a recipient told of it, before the thaw writes that declaration", async () => {
    const adapter = adapterOf();
    const keys = createMemoryTenantKeyStore();
    const app = await noted(adapter, { marketing: true }, keys);
    // An intention left in the ledger, which only the database tells whether it was applied: the
    // freeze commits it first, naming `contact` alone.
    await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: ["contact"],
        eventId: "e-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    await app.freezeTenant(DEFAULT_TENANT);
    await app.stop();
    await (await started(adapter, { marketing: true, mailer: true }, keys)).stop();
    expect((await keys.get(DEFAULT_TENANT))?.pendingRecipients).toHaveLength(1);
    expect(await (await adapter.createStorage()).personalKeys.recordedCategories()).toEqual([
      "contact",
    ]);

    await expect(started(adapter, { marketing: false }, keys)).rejects.toThrow(DROPPED);
    const rebuild = (deploy: Deploy) =>
      rebuildReadModel({
        registry: registryOf(deploy),
        config: configOf(adapter, keys),
        env,
        name: "notes",
      });
    await expect(rebuild({ marketing: false })).rejects.toThrow(DROPPED);
    const prune = (deploy: Deploy) =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: registryOf(deploy),
        config: configOf(adapter, keys),
        env,
        now: new Date(START.getTime() + 32 * 86_400_000),
      });
    await expect(prune({ marketing: false })).rejects.toThrow(DROPPED);
    // The mailer stays declared: its declaration waits, and it is still to be told of the past.
    await expect(started(adapter, { marketing: true, mailer: true }, keys)).resolves.toBeDefined();
  });

  it("refuses the start of code that dropped it when the thaw writes that declaration while the start reads the store's catalogue", async () => {
    const adapter = adapterOf();
    const keys = createMemoryTenantKeyStore();
    const app = await noted(adapter, { marketing: true }, keys);
    await app.freezeTenant(DEFAULT_TENANT);
    await app.stop();
    const mailing = await started(adapter, { marketing: true, mailer: true }, keys);
    // The thaw lands just after the start reads the store's catalogue. Read after the tenant key
    // record, which still held the declaration, the catalogue misses nothing; read before it, the
    // record read after the thaw holds the declaration no more, and the start would pass.
    const racing: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        let thawed = false;
        return {
          ...storage,
          personalKeys: {
            ...storage.personalKeys,
            recordedCategories: async () => {
              const recorded = await storage.personalKeys.recordedCategories();
              if (!thawed) {
                thawed = true;
                await mailing.unfreezeTenant(DEFAULT_TENANT);
              }
              return recorded;
            },
          },
        };
      },
    };
    await expect(started(racing, { marketing: false }, keys)).rejects.toThrow(DROPPED);
    expect((await keys.get(DEFAULT_TENANT))?.pendingRecipients).toBeUndefined();
    expect(await (await adapter.createStorage()).personalKeys.recordedCategories()).toEqual([
      "contact",
      "marketing",
    ]);
  });
});
