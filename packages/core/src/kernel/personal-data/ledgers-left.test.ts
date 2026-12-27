import { describe, expect, it } from "vitest";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ReadForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import type { TenantFence } from "../../adapter/storage/tenant-fence.ts";
import { DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "../../config/defaults.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, TenantConfigArgs } from "../../config/types.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { gdpr } from "../laws/gdpr.ts";
import { called, createRecordingLogger } from "../test-support.ts";
import type { LedgerClearRecord } from "./access.ts";
import { defineForgetLedger, type ForgetLedgerSource, physicalStoreOf } from "./forget-ledger.ts";
import { HOLD_MS } from "./hold.ts";
import {
  clearLedgersLeft,
  discloseLeftAgain,
  type LedgerLeft,
  type LedgersLeft,
  reachLedgersLeft,
} from "./ledgers-left.ts";
import { FORGET_LEDGER_PAGE } from "./reconciliation.ts";

const FORGETTING = { at: "2026-11-23T10:00:00.000Z", eventId: "tenant-forgotten" };
const AT = new Date(FORGETTING.at);
const later = (ms: number): Date => new Date(AT.getTime() + ms);

const entry = (personId: string, eventId: string): ForgetLedgerEntry => ({
  personId,
  eventId,
  categories: null,
  forgottenAt: "2026-11-01T00:00:00.000Z",
  reason: "requested",
});

// A store of ledgers, each tenant's apart, holding one entry of each tenant named.
const storeHolding = (...tenants: readonly string[]) => {
  const ledgers = createMemoryForgetLedgers();
  for (const tenant of tenants) {
    void ledgers.ledgerOf(tenant).append([entry(`${tenant}-p`, `${tenant}-e`)]);
  }
  return { ledgers, source: defineForgetLedger(({ tenant }) => ledgers.ledgerOf(tenant)) };
};

const ledgerConfig = (store: ForgetLedgerSource | null, formers: readonly ForgetLedgerSource[]) =>
  ({
    storage: memory(),
    runtime: {
      personalData: {
        ...(store === null ? {} : { forgetLedger: { store } }),
        formerForgetLedgers: formers,
      },
    },
  }) satisfies Config;

const reached = async (left: LedgersLeft) =>
  Promise.all(
    left.stores.map(async ({ namedBy, former, open }) => {
      const opened = await open();
      try {
        return { namedBy, former, entries: await opened.ledger.read({ limit: 10 }) };
      } finally {
        await opened.close();
      }
    }),
  );

describe("the forget ledgers' stores left behind", () => {
  it("are, without the project, the tenant's former stores, each once, opened for the tenant", async () => {
    const named = storeHolding("acme");
    const former = storeHolding("acme", "globex");
    const config = resolveConfig(
      ledgerConfig(named.source, [former.source, former.source]),
      [gdpr],
      null,
    );
    const left = await reachLedgersLeft({
      laws: [gdpr],
      project: undefined,
      config,
      env: {},
      tenant: "acme",
      named: physicalStoreOf(named.ledgers.ledgerOf("acme"), named.source),
    });
    expect(left.unreached).toEqual([]);
    expect(await reached(left)).toEqual([
      { namedBy: "acme", former: true, entries: [entry("acme-p", "acme-e")] },
    ]);
  });

  it("open each former store once, by definition and by storeId, with the tenant's keepFor and reconcileEvery", async () => {
    const opened: (number | undefined)[][] = [];
    const held = createMemoryForgetLedgers();
    const counted = defineForgetLedger(({ tenant, keepForMs, reconcileEveryMs }) => {
      opened.push([keepForMs, reconcileEveryMs]);
      return held.ledgerOf(tenant);
    });
    const byId = () =>
      defineForgetLedger(({ tenant }) => ({ ...held.ledgerOf(tenant), storeId: "kept" }));
    let openedById = 0;
    const countedById = defineForgetLedger(({ tenant }) => {
      openedById += 1;
      return { ...held.ledgerOf(tenant), storeId: "counted" };
    });
    const config = resolveConfig(
      {
        storage: memory(),
        runtime: {
          personalData: {
            forgetLedger: { store: memory(), keepFor: "30d" },
            formerForgetLedgers: [counted, counted, byId(), byId(), countedById, countedById],
          },
        },
      },
      [gdpr],
      null,
    );
    const left = await reachLedgersLeft({
      laws: [gdpr],
      project: undefined,
      config,
      env: {},
      tenant: "acme",
      named: null,
    });
    expect(opened).toEqual([[30 * 86_400_000, DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS]]);
    expect(openedById).toBe(1);
    expect(left.stores.map(({ namedBy, former }) => [namedBy, former])).toEqual([
      ["acme", true],
      ["acme", true],
      ["acme", true],
    ]);
    await reached(left);
    expect(opened).toEqual([
      [30 * 86_400_000, DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS],
      [30 * 86_400_000, DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS],
    ]);
  });

  it("tell a former store apart by its storeId, and name the tenant unreached for one that cannot be opened", async () => {
    const named = storeHolding("acme");
    const failure = new Error("store down");
    const config = resolveConfig(
      ledgerConfig(named.source, [
        // Another definition over the store in force: the same store, by its storeId.
        defineForgetLedger(({ tenant }) => ({ ...named.ledgers.ledgerOf(tenant), storeId: "one" })),
        defineForgetLedger(() => {
          throw failure;
        }),
      ]),
      [gdpr],
      null,
    );
    const left = await reachLedgersLeft({
      laws: [gdpr],
      project: undefined,
      config,
      env: {},
      tenant: "acme",
      named: "one",
    });
    expect(left).toEqual({ stores: [], unreached: [{ tenant: "acme", error: failure }] });
  });

  it("are, with the project, every store the walk reaches that may hold the tenant's entries, but its own", async () => {
    const own = storeHolding("acme");
    const globex = storeHolding("acme", "globex");
    const formerOfGlobex = storeHolding("acme");
    // A store that lists its tenants, none of them acme.
    const hooli = storeHolding("hooli");
    // A store that cannot list its tenants may hold any of them.
    const unlisted = createMemoryForgetLedgers();
    void unlisted.ledgerOf("acme").append([entry("u-p", "u-e")]);
    const unlistedSource = defineForgetLedger(({ tenant }) => {
      const { tenants: _, ...ledger } = unlisted.ledgerOf(tenant);
      return ledger;
    });
    const resolved: string[] = [];
    // initech names a former store and no ledger in force.
    const config = ({ tenant }: TenantConfigArgs): Config => {
      resolved.push(tenant);
      return tenant === "acme"
        ? ledgerConfig(own.source, [])
        : tenant === "globex"
          ? ledgerConfig(globex.source, [formerOfGlobex.source])
          : tenant === "hooli"
            ? ledgerConfig(hooli.source, [])
            : ledgerConfig(null, [unlistedSource]);
    };
    const left = await reachLedgersLeft({
      laws: [gdpr],
      project: { config, tenants: async () => ["initech", "globex", "hooli"] },
      config: resolveConfig(config({ tenant: "acme" }), [gdpr], null),
      env: {},
      tenant: "acme",
      named: null,
    });
    expect(left.unreached).toEqual([]);
    expect(await reached(left)).toEqual([
      { namedBy: "initech", former: true, entries: [entry("u-p", "u-e")] },
      { namedBy: "globex", former: false, entries: [entry("acme-p", "acme-e")] },
      { namedBy: "globex", former: true, entries: [entry("acme-p", "acme-e")] },
    ]);
    // No tenant but those named and listed, each once.
    expect([...resolved].sort()).toEqual(["acme", "acme", "globex", "hooli", "initech"]);
  });

  it("name, with the project, the tenants whose stores could not be listed", async () => {
    const own = storeHolding("acme", "broken");
    const failure = new Error("configuration down");
    const resolved: string[] = [];
    const config = ({ tenant }: TenantConfigArgs): Config => {
      resolved.push(tenant);
      if (tenant === "broken") throw failure;
      return ledgerConfig(own.source, []);
    };
    const left = await reachLedgersLeft({
      laws: [gdpr],
      project: { config },
      config: resolveConfig(config({ tenant: "acme" }), [gdpr], null),
      env: {},
      tenant: "acme",
      named: null,
    });
    expect(left).toEqual({ stores: [], unreached: [{ tenant: "broken", error: failure }] });
    // A project without tenants reaches those its stores list alone.
    expect(resolved).toEqual(["acme", "acme", "broken"]);
  });
});

const disclosed = (eventId: string, port: string): ForgetLedgerEntry => ({
  ...entry("c-1", eventId),
  disclosure: {
    port,
    implementation: "crm",
    recipient: "CRM",
    laws: { gdpr: { kind: "processor", transfer: null } },
    country: "DE",
    category: "contact",
  },
});

// How many stores each test closed, of those `storeLeft` opened.
let closings = 0;

const storeLeft = (ledger: Partial<ForgetLedger>, extra: Partial<LedgerLeft> = {}): LedgerLeft => ({
  namedBy: "globex",
  former: false,
  open: async () => ({
    ledger: { ...createMemoryForgetLedgers().ledgerOf("acme"), ...ledger },
    given: false,
    close: async () => {
      closings += 1;
      throw new Error("close failed");
    },
  }),
  ...extra,
});

describe("the disclosures the stores left hold", () => {
  it("are recorded again where the database lost them, every page of every store read whole", async () => {
    closings = 0;
    const storage = await memory().createStorage();
    const pages: ReadForgetLedgerArgs[] = [];
    const full = Array.from({ length: FORGET_LEDGER_PAGE }, (_, index) =>
      entry("c-2", `filler-${String(index).padStart(4, "0")}`),
    );
    const failure = new Error("store down");
    const result = await discloseLeftAgain({
      storage,
      concurrencyRetries: 3,
      addressOf: (address) => address,
      left: async () => ({
        stores: [
          storeLeft({
            read: async (args) => {
              called(pages, args);
              return args.after === undefined ? full : [disclosed("d-1", "customer.crm")];
            },
          }),
          storeLeft({
            read: async () => {
              throw failure;
            },
          }),
          storeLeft({ read: async () => [disclosed("d-2", "customer.mailer")] }),
        ],
        unreached: [],
      }),
    });
    expect(result).toEqual({ failed: failure });
    expect(pages).toStrictEqual([
      { limit: FORGET_LEDGER_PAGE },
      { after: full.at(-1), limit: FORGET_LEDGER_PAGE },
    ]);
    // Each store closed once read, though its close fails.
    expect(closings).toBe(3);
    expect((await storage.recipients.disclosures("c-1")).map(({ port }) => port).sort()).toEqual([
      "customer.crm",
      "customer.mailer",
    ]);
  });

  it("say why a store could not be reached, opened or listed, and nothing when every store was read", async () => {
    const storage = await memory().createStorage();
    const failure = new Error("down");
    const read = (left: () => Promise<LedgersLeft>) =>
      discloseLeftAgain({ storage, concurrencyRetries: 3, left, addressOf: (address) => address });
    expect(
      await read(async () => {
        throw failure;
      }),
    ).toEqual({ failed: failure });
    expect(
      await read(async () => ({ stores: [], unreached: [{ tenant: "b", error: failure }] })),
    ).toEqual({ failed: failure });
    expect(
      await read(async () => ({
        stores: [
          storeLeft(
            {},
            {
              open: async () => {
                throw failure;
              },
            },
          ),
        ],
        unreached: [],
      })),
    ).toEqual({ failed: failure });
    expect(await read(async () => ({ stores: [storeLeft({})], unreached: [] }))).toBeNull();
  });
});

describe("clearing the stores left of a forgotten tenant", () => {
  const recorder = () => {
    const records: LedgerClearRecord[] = [];
    const recordClear = async (args: LedgerClearRecord) => {
      records.push(args);
    };
    return { records, recordClear };
  };
  const record = (namedBy: string, former: boolean, outcome: string, error?: unknown) => ({
    outcome,
    error,
    namedBy,
    former,
  });

  it("raises the tenant's fence in each before it clears it, and records each clear", async () => {
    const steps: string[] = [];
    const tracked = (name: string): Partial<ForgetLedger> => ({
      fence: {
        read: async (): Promise<TenantFence> => ({ state: "open" }),
        set: async (fence) => {
          steps.push(`${name} fence ${fence.state} ${fence.state === "open" ? "" : fence.since}`);
          return fence;
        },
      },
      clear: async () => {
        steps.push(`${name} clear`);
        return true;
      },
    });
    const { records, recordClear } = recorder();
    closings = 0;
    const again = await clearLedgersLeft({
      left: async () => ({
        stores: [
          storeLeft(tracked("one")),
          storeLeft(tracked("two"), { namedBy: "acme", former: true }),
        ],
        unreached: [],
      }),
      tenant: "acme",
      forgetting: FORGETTING,
      now: AT,
      recordClear,
      logger: createRecordingLogger().logger,
    });
    expect(again).toBeNull();
    expect(steps).toEqual([
      `one fence forgotten ${FORGETTING.at}`,
      "one clear",
      `two fence forgotten ${FORGETTING.at}`,
      "two clear",
    ]);
    expect(records).toEqual([record("globex", false, "ok"), record("acme", true, "ok")]);
    // Each closed, though its close fails.
    expect(closings).toBe(2);
  });

  it("goes on past a store it cannot clear, and asks again at the earliest of what each needs", async () => {
    const failure = new Error("store down");
    const { records, recordClear } = recorder();
    const recording = createRecordingLogger();
    let cleared = 0;
    const run = (now: Date) =>
      clearLedgersLeft({
        left: async () => ({
          stores: [
            storeLeft({
              clear: async () => {
                throw failure;
              },
            }),
            storeLeft({ clear: async () => false }),
            storeLeft(
              {
                clear: async () => {
                  cleared += 1;
                  return true;
                },
              },
              { namedBy: "initech" },
            ),
          ],
          unreached: [],
        }),
        tenant: "acme",
        forgetting: FORGETTING,
        now,
        recordClear,
        logger: recording.logger,
      });
    expect(await run(later(5))).toEqual(later(6));
    expect(cleared).toBe(1);
    expect(records).toEqual([
      record("globex", false, "failed", failure),
      record("initech", false, "ok"),
    ]);
    expect(recording.entries).toEqual([
      {
        level: "error",
        message: "a forget ledger store left behind could not be cleared of the forgotten tenant",
        fields: expect.objectContaining({ tenant: "acme", namedBy: "globex", former: false }),
      },
    ]);
  });

  it("holds when the stores cannot be reached, or a tenant's could not be listed, clearing the rest", async () => {
    const failure = new Error("down");
    const recording = createRecordingLogger();
    const { records, recordClear } = recorder();
    const args = {
      tenant: "acme",
      forgetting: FORGETTING,
      now: AT,
      recordClear,
      logger: recording.logger,
    };
    expect(
      await clearLedgersLeft({
        ...args,
        left: async () => {
          throw failure;
        },
      }),
    ).toEqual(later(HOLD_MS));
    expect(
      await clearLedgersLeft({
        ...args,
        left: async () => ({
          stores: [storeLeft({})],
          unreached: [{ tenant: "b", error: failure }],
        }),
      }),
    ).toEqual(later(HOLD_MS));
    expect(records).toEqual([record("globex", false, "ok")]);
    expect(recording.entries[0]?.fields).toMatchObject({ tenant: "acme", errorName: "Error" });
    expect(recording.entries.map(({ message, fields }) => [message, fields?.namedBy])).toEqual([
      ["the forget ledger stores left behind could not be reached to be cleared", undefined],
      [
        "the stores a configuration names could not be listed for the forgotten tenant's ledger entries",
        "b",
      ],
    ]);
  });
});
