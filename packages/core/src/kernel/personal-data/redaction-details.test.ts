import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { FixedClock } from "../../contracts/clock.ts";
import {
  ForgetLedgerUnavailableError,
  TenantFrozenError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { LogFields, Logger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { RedactedFields } from "../../modules/redaction.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, expectRedacted } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { createApp } from "../app.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import { scheduledCommandOf } from "../command/stored-commands.ts";
import { appKeys, sealedTo, testWrapping } from "../test-support.ts";
import { isSealed, type SealedValue } from "./crypto.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { commandPlaces, eventPlaces } from "./places.ts";
import { WITHDRAWAL_ATTEMPTS, WITHDRAWAL_BACKOFF_MS } from "./redact.ts";
import {
  type RedactionScrubPayload,
  redactionScrubKey,
  redactWithin,
  scrubPlaces,
} from "./redaction.ts";
import { refusalRowOf, withdrawalOf } from "./redaction-withdrawal.ts";
import { openSealedWith } from "./resealing.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

type Events = Record<string, (payload: unknown) => unknown>;

interface ContactRow {
  readonly customerId: string;
  readonly email?: string | null;
  readonly profile?: unknown;
}

const setEmail = ({ event }: { event: { payload: { email: string | null } } }) => ({
  email: event.payload.email,
});

const registry = stamped({
  // An aggregate this code no longer has: earlier code wrote its events.
  retiredAggregates: { mailing: { state: { retired: true }, literals: {} } },
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      profile: {
        basis: "consent",
        retention: "2y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: { email: null } },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string()),
              note: personal(z.string()).optional(),
              plan: notPersonal(z.string()),
            }),
          evolve: setEmail,
        },
        emailCorrected: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
          evolve: setEmail,
        },
        personalDataRedacted: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({ events: notPersonal(z.array(z.string())), note: personal(z.string()) }),
          evolve: ({ state }: { state: object }) => state,
        },
        emailEchoed: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string(), { category: "profile" as never }).nullable() }),
          evolve: ({ state }: { state: object }) => state,
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: notPersonal(z.string()),
                note: notPersonal(z.string().optional()),
                plan: notPersonal(z.string()),
              }),
            handler: ({ command, events }: { command: { payload: object }; events: Events }) => [
              events.customerRegistered?.(command.payload),
            ],
          },
        },
        correctEmail: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: Events;
            }) => [events.emailCorrected?.({ email: command.payload.email })],
          },
        },
        echoEmail: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({ state, events }: { state: { email: string | null }; events: Events }) => [
              events.emailEchoed?.({ email: state.email }),
            ],
          },
        },
        logRedaction: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Events }) => [
              events.personalDataRedacted?.({ events: ["e-1"], note: "n" }),
            ],
          },
        },
        remindCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: personal(z.string()),
                note: personal(z.string()),
              }),
            handler: () => [],
          },
        },
      },
      policies: {},
      processes: {
        contactProcess: {
          module: {
            config: ({ events }: { events: { customer: Record<string, string> } }) => ({
              startedBy: [events.customer.CustomerRegistered],
            }),
            state: ({ z, personal }: EventPayloadArgs) =>
              z.object({ contact: personal(z.string()).nullable().default(null) }),
          },
          handlers: {
            customer: {
              customerRegistered: {
                handler: () => ({}),
              },
              emailCorrected: {
                handler: ({ event }: { event: { payload: { email: string | null } } }) => ({
                  contact: event.payload.email,
                }),
              },
            },
          },
        },
      },
    },
  },
  readModels: {
    directory: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          email: f.string().primaryKey().personal({ clear: true }),
          customerId: f.string().index().person(),
          label: f.string().personal({ clear: true }),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              table: Table<{ email: string; customerId: string; label: string }>;
            }) =>
              event.payload.email === null
                ? undefined
                : table.upsert({
                    email: event.payload.email,
                    customerId: event.aggregateId,
                    label: `customer ${event.aggregateId}`,
                  }),
          },
        },
        bounda: {
          personalDataForgotten: {
            project: ({
              event,
              table,
            }: {
              event: { payload: { personId: string } };
              table: Table<{ customerId: string }>;
            }) => table.delete({ customerId: event.payload.personId }),
          },
        },
      },
      queries: {
        listed: {
          handler: ({ table }: { table: Table<{ email: string; customerId: string }> }) =>
            table.findMany({ orderBy: { field: "customerId", direction: "asc" } }),
        },
      },
    },
    contacts: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().optional().personal(),
          profile: f.json().optional().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null; plan: string } };
              table: Table<ContactRow>;
            }) =>
              table.upsert({
                customerId: event.aggregateId,
                profile: { contact: event.payload.email, plan: event.payload.plan },
              }),
          },
        },
      },
      queries: {
        contact: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { customerId: string } };
            table: Table<ContactRow>;
          }) => table.findOne({ customerId: query.payload.customerId }),
        },
      },
    },
  },
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

interface Logged {
  readonly level: keyof Logger;
  readonly message: string;
  readonly fields: LogFields | undefined;
}

const setUp = async (
  batchSize?: number,
  adapter: Adapter = memory(),
  forgetLedger?: ForgetLedgerSource,
) => {
  const logged: Logged[] = [];
  const log =
    (level: keyof Logger) =>
    (message: string, fields?: LogFields): void => {
      logged.push({ level, message, fields });
    };
  const entries = new Map<string, ForgetLedgerEntry>();
  // Every entry as it was appended, in order: an intention, then the outbox's copy.
  const appends: ForgetLedgerEntry[] = [];
  const ledger = defineForgetLedger(async () => ({
    append: async (appended) => {
      appends.push(...appended);
      for (const entry of appended) entries.set(entry.eventId, entry);
    },
    read: async ({ limit }) => [...entries.values()].slice(0, limit),
    readLanded: async ({ limit }) =>
      [...entries.values()]
        .map((entry, index) => ({ ...entry, landed: index + 1 }))
        .slice(0, limit),
    readMark: async () => [],
    raiseMark: async () => undefined,
    clear: async () => true,
    fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
  }));
  const { app, clock } = await createTestApp({
    registry,
    adapter,
    logger: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
    config: {
      runtime: {
        personalData: { forgetLedger: { store: forgetLedger ?? ledger } },
        ...(batchSize === undefined ? {} : { dispatcher: { batchSize } }),
      },
    },
  });
  stops.push(() => app.stop());
  const storage = await adapter.createStorage();
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown, options?: unknown) => Promise<{ commandId?: string; position: number }>
  >;
  const events = (): Promise<readonly StoredEvent[]> => app.events.read({ limit: 1_000 });
  const redactions = async () =>
    (await events()).filter(({ type }) => type === "PersonalDataRedacted");
  const target = (event: StoredEvent, fields: readonly string[]): RedactedFields => ({
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    type: event.type,
    id: event.id,
    fields,
  });
  const register = async (customerId: string, email: string): Promise<StoredEvent> => {
    await commands.registerCustomer?.({ customerId, email, plan: "pro" });
    const [registered] = (await events()).filter(
      (event) => event.type === "CustomerRegistered" && event.aggregateId === customerId,
    );
    if (registered === undefined) throw new Error("not registered");
    return registered;
  };
  // Appended around the runtime, as an event stored before its fields were marked is.
  const appendRaw = async (customerId: string, person: string, email: unknown) => {
    const { version } = await storage.eventStore.load({
      aggregateType: "customer",
      aggregateId: customerId,
    });
    const [stored] = (
      await storage.eventStore.append({
        aggregateType: "customer",
        aggregateId: customerId,
        expectedVersion: version,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: customerId,
            version: version + 1,
            type: "CustomerRegistered",
            payload: { email, plan: "free" },
            id: `raw-${customerId}-${version + 1}`,
            person,
          }),
        ],
      })
    ).events;
    if (stored === undefined) throw new Error("not appended");
    return stored;
  };
  const ledgerRedactions = () => [...entries.values()].filter((entry) => entry.redaction);
  const appendsOf = (eventId: string | undefined) =>
    appends.filter((entry) => entry.eventId === eventId);
  const scrubs = async () =>
    (await storage.scheduler.list()).filter(
      ({ command }) => command.type === "bounda.RedactionScrub",
    );
  return {
    app,
    clock,
    storage,
    commands,
    events,
    redactions,
    target,
    register,
    appendRaw,
    logged,
    entries,
    ledgerRedactions,
    appendsOf,
    scrubs,
  };
};

describe("redact, in detail", () => {
  it("keys its scrub entry by the redaction's event", () => {
    expect(redactionScrubKey("e-1")).toBe("redaction:e-1");
  });

  it("refuses with what it could not reach, and an empty id or no options", async () => {
    const { app, register, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await register("bo", "bo@example.com");
    const refused = async (personId: string, options: unknown): Promise<ValidationError> => {
      const error = await app.redact(personId, options as never).catch((caught: unknown) => caught);
      if (!(error instanceof ValidationError)) throw new Error("not refused");
      return error;
    };
    expect((await refused("", { events: [target(registered, ["email"])] })).message).toBe(
      "redact needs the id of the person",
    );
    expect((await refused("ana", undefined)).message).toBe(
      "redact needs the events whose fields to redact",
    );
    const cases: readonly [object, string][] = [
      [{ id: "missing" }, "the store holds no such event"],
      [{ type: "EmailCorrected" }, "it is a CustomerRegistered, not a EmailCorrected"],
    ];
    for (const [changed, why] of cases) {
      const error = await refused("ana", {
        events: [{ ...target(registered, ["email"]), ...changed }],
      });
      const id = (changed as { id?: string }).id ?? registered.id;
      expect(error.message).toBe(`redact cannot reach the event ${id}: ${why}`);
      expect(error.issues).toEqual([{ path: ["events"], message: why }]);
    }
    const other = await refused("bo", { events: [target(registered, ["email"])] });
    expect(other.message).toBe(
      `redact cannot reach the event ${registered.id}: it does not name the person bo`,
    );
  });

  it("refuses an event the store no longer holds when it commits, as it refused it before", async () => {
    const base = memory();
    // The events a transaction no longer finds, as after a restore under the running app.
    const vanished = new Set<string>();
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          transact: (work) =>
            storage.transact((transaction) =>
              work({
                ...transaction,
                eventStore: {
                  ...transaction.eventStore,
                  readOne: async (args) =>
                    vanished.has(args.eventId) ? null : transaction.eventStore.readOne(args),
                },
              }),
            ),
        };
      },
    };
    const { app, register, target, redactions } = await setUp(undefined, adapter);
    const registered = await register("ana", "ana@old.example");
    vanished.add(registered.id);
    await expect(app.redact("ana", { events: [target(registered, ["email"])] })).rejects.toThrow(
      `redact cannot reach the event ${registered.id}: the store holds no such event`,
    );
    expect(await redactions()).toEqual([]);
  });

  describe("withdraws in the forget ledger a redaction its transaction refused, which nothing applies then", () => {
    // What a transaction reads of the event, as another instance or a restore under the running
    // app changed it between the check and the commit.
    const seen = new Map<string, (event: StoredEvent) => StoredEvent | null>();
    const changing = (): Adapter => {
      const base = memory();
      return {
        ...base,
        createStorage: async () => {
          const storage = await base.createStorage();
          return {
            ...storage,
            transact: (work) =>
              storage.transact((transaction) =>
                work({
                  ...transaction,
                  eventStore: {
                    ...transaction.eventStore,
                    readOne: async (args) => {
                      const event = await transaction.eventStore.readOne(args);
                      const change = seen.get(args.eventId);
                      return event === null || change === undefined ? event : change(event);
                    },
                  },
                }),
              ),
          };
        },
      };
    };
    const ledgerOf = async (source: Adapter) =>
      source.createForgetLedger?.({ tenant: DEFAULT_TENANT });
    // Moves the app's clock through each wait between the withdrawal's attempts, once the attempt
    // before it was made, until `pending` settles: exactly as long as each wait is. An attempt is
    // waited for as long as the test lasts, however many turns it takes: a clock moved before the
    // wait began leaves the wait standing for good.
    const throughWaits = async (
      clock: FixedClock,
      pending: Promise<unknown>,
      attempts: () => number,
      signal: AbortSignal,
    ): Promise<void> => {
      let settled = false;
      const done = pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let attempt = 1; attempt < WITHDRAWAL_ATTEMPTS && !settled; attempt += 1) {
        while (!settled && !signal.aborted && attempts() < attempt) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (!settled) clock.advance(WITHDRAWAL_BACKOFF_MS * 2 ** (attempt - 1));
      }
      await done;
    };

    it.each([
      ["an event the store no longer holds", () => null, "the store holds no such event"],
      [
        "an event that no longer names the person",
        (event: StoredEvent) => ({ ...event, person: "bo" }),
        "it does not name the person ana",
      ],
      [
        "an event that no longer holds fields",
        (event: StoredEvent) => ({ ...event, payload: "gone" }),
        "it holds no fields",
      ],
    ] as const)("%s", async (_, change, why) => {
      seen.clear();
      const source = memory();
      const { app, clock, register, target, redactions } = await setUp(
        undefined,
        changing(),
        source,
      );
      const registered = await register("ana", "ana@old.example");
      seen.set(registered.id, change);

      await expect(app.redact("ana", { events: [target(registered, ["email"])] })).rejects.toThrow(
        `redact cannot reach the event ${registered.id}: ${why}`,
      );

      const held = (await (await ledgerOf(source))?.read({ limit: 10 })) ?? [];
      const [intention, withdrawal] = held;
      expect(held).toHaveLength(2);
      expect(intention).toMatchObject({
        personId: "ana",
        committed: false,
        redaction: { events: [target(registered, ["email"])] },
      });
      expect(withdrawal).toMatchObject({
        personId: "ana",
        eventId: `${intention?.eventId}:refused`,
        forgottenAt: new Date(Date.parse(intention?.forgottenAt ?? "") + 1).toISOString(),
        committed: false,
        redaction: { events: [] },
      });
      // Within the grace its commit is waited for, where the reconciliation stops, refused by hand
      // all the same, though its list holds no withdrawal.
      expect(await app.applyAgain(held.slice(0, 1))).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
      ]);
      // The event reads as it did, and no reconciliation, nor a hand, applies what was refused.
      seen.clear();
      clock.advance(10 * 60_000);
      await app.runUntilIdle();
      expect(await redactions()).toEqual([]);
      expect(await app.applyAgain(held)).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
        expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
      ]);
      // Listed without its withdrawal, which the ledger in force holds.
      expect(await app.applyAgain(held.slice(0, 1))).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
      ]);
      expect(await redactions()).toEqual([]);
      // The refusal is the one redaction's: another, asked anew, applies.
      await app.redact("ana", { events: [target(registered, ["email"])] });
      expect(await redactions()).toHaveLength(1);
    });

    it("applies by hand no intention a list holds the withdrawal of, though the ledger in force holds neither", async () => {
      const { app, register, target, redactions } = await setUp();
      const registered = await register("ana", "ana@old.example");
      // As a store the ledger moved away from kept the two.
      const intention: ForgetLedgerEntry = {
        personId: "ana",
        categories: null,
        eventId: "kept-1",
        forgottenAt: new Date().toISOString(),
        reason: "requested",
        redaction: { events: [target(registered, ["email"])] },
        committed: false,
      };
      const withdrawal = { ...withdrawalOf(intention), committed: false as const };

      expect(await app.applyAgain([intention, withdrawal])).toEqual([
        expect.objectContaining({ eventId: "kept-1", outcome: "inapplicable" }),
        expect.objectContaining({ eventId: "kept-1:refused", outcome: "inapplicable" }),
      ]);
      expect(await redactions()).toEqual([]);
      // Listed without it, the intention applies.
      expect(await app.applyAgain([intention])).toEqual([
        expect.objectContaining({ eventId: "kept-1", outcome: "applied" }),
      ]);
      expect(await redactions()).toHaveLength(1);
    });

    it("refuses an id that ends as a withdrawal's, which the forget ledger would read as one", async () => {
      const started = (async () => {
        const app = await createApp({
          registry,
          config: {
            storage: memory(),
            runtime: { personalData: { forgetLedger: { store: memory() } } },
          },
          ids: { next: () => "c-1:refused" },
        });
        stops.push(() => app.stop());
        await (
          app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
        ).registerCustomer?.({ customerId: "ana", email: "ana@example.com", plan: "pro" });
      })();
      await expect(started).rejects.toThrow(
        'The id generator gave "c-1:refused", which ends with ":refused", as the forget ledger names the withdrawal of a refused redaction: give ids that never end with it',
      );
    });

    it("tells a refusal whose withdrawal the ledger never took, after its attempts, apart from one it did, and applies it no more while the database stands", async ({
      signal,
    }) => {
      seen.clear();
      const source = memory();
      let withdrawals = 0;
      // When each attempt came, on the app's clock.
      const attempts: number[] = [];
      let now = (): number => 0;
      const refusing = defineForgetLedger(async (args) => {
        const inner = await source.createForgetLedger?.(args);
        if (inner === undefined) throw new Error("the memory adapter keeps a ledger");
        return {
          ...inner,
          append: async (entries, options) => {
            if (entries.some(({ eventId }) => eventId.endsWith(":refused"))) {
              withdrawals += 1;
              attempts.push(now());
              throw new Error("ledger down");
            }
            return inner.append(entries, options);
          },
        };
      });
      const { app, clock, register, target, redactions, logged } = await setUp(
        undefined,
        changing(),
        refusing,
      );
      const registered = await register("ana", "ana@old.example");
      seen.set(registered.id, () => null);

      now = () => clock.now().getTime();
      const refused = app.redact("ana", { events: [target(registered, ["email"])] });
      await throughWaits(clock, refused, () => withdrawals, signal);
      await expect(refused).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
      // Waiting longer each time, a backoff apart, then twice as long.
      expect(attempts.map((at) => at - (attempts[0] ?? 0))).toEqual([
        0,
        WITHDRAWAL_BACKOFF_MS,
        3 * WITHDRAWAL_BACKOFF_MS,
      ]);
      await expect(refused).rejects.toMatchObject({
        refusal: `redact cannot reach the event ${registered.id}: the store holds no such event`,
      });
      // Why the ledger failed, as it failed.
      await expect(refused).rejects.toHaveProperty(
        "cause",
        expect.objectContaining({ message: "ledger down" }),
      );
      await expect(refused).rejects.toThrow(
        `did not take its withdrawal: it stays refused while the database stands, a reconciliation after a restore from a backup taken before it may apply it, and calling redact again does not withdraw it. The refusal: redact cannot reach the event ${registered.id}: the store holds no such event`,
      );
      expect(withdrawals).toBe(WITHDRAWAL_ATTEMPTS);
      expect(logged).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "a redaction was refused but the forget ledger did not take the refusal",
          fields: expect.objectContaining({ personId: "ana", eventId: expect.any(String) }),
        }),
      );
      seen.clear();
      clock.advance(10 * 60_000);
      await app.runUntilIdle();
      expect(await redactions()).toEqual([]);
    });

    it("withdraws nothing, and commits no refusal, when its transaction fails for another reason", async () => {
      seen.clear();
      const source = memory();
      const { app, register, target, redactions } = await setUp(undefined, changing(), source);
      const registered = await register("ana", "ana@old.example");
      seen.set(registered.id, () => {
        throw new Error("store is down");
      });

      await expect(app.redact("ana", { events: [target(registered, ["email"])] })).rejects.toThrow(
        "store is down",
      );
      const held = (await (await ledgerOf(source))?.read({ limit: 10 })) ?? [];
      expect(held.some(({ eventId }) => eventId.endsWith(":refused"))).toBe(false);
      // Nothing in the database holds it back either: asked again, it applies.
      seen.clear();
      await app.redact("ana", { events: [target(registered, ["email"])] });
      expect(await redactions()).toHaveLength(1);
    });

    it("tells as the refusal's cause a freeze the withdrawal met", async ({ signal }) => {
      seen.clear();
      const source = memory();
      const frozen = new TenantFrozenError(DEFAULT_TENANT, "2026-01-01T00:00:00.000Z");
      let met = 0;
      const freezing = defineForgetLedger(async (args) => {
        const inner = await source.createForgetLedger?.(args);
        if (inner === undefined) throw new Error("the memory adapter keeps a ledger");
        return {
          ...inner,
          append: async (entries, options) => {
            if (entries.some(({ eventId }) => eventId.endsWith(":refused"))) {
              met += 1;
              throw frozen;
            }
            return inner.append(entries, options);
          },
        };
      });
      const { app, clock, register, target } = await setUp(undefined, changing(), freezing);
      const registered = await register("ana", "ana@old.example");
      seen.set(registered.id, () => null);

      const refused = app.redact("ana", { events: [target(registered, ["email"])] });
      await throughWaits(clock, refused, () => met, signal);
      await expect(refused).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
      await expect(refused).rejects.toHaveProperty("cause", frozen);
    });

    it("commits no refusal row where no forget ledger keeps the intention, which nothing could apply then", async () => {
      const storage = await memory().createStorage();
      const at = "2026-01-01T00:00:00.000Z";
      const refused = (kept: boolean) =>
        storage.transact((transaction) =>
          redactWithin({
            transaction,
            keys: testWrapping().over(transaction.personalKeys),
            aggregates: buildAggregates({ registry, ports: {} }),
            processes: { byName: {} },
            ids: { next: () => "id" },
            clock: { now: () => new Date(at), after: () => () => undefined },
            personId: "ana",
            targets: [
              {
                id: "gone",
                aggregateType: "customer",
                aggregateId: "ana",
                type: "CustomerRegistered",
                fields: ["email"],
              },
            ],
            identity: { id: "r-1", timestamp: at },
            context: { correlationId: "c", causationId: "c", depth: 0 } as never,
            strict: true,
            kept,
            addressOf: (address) => address,
            rewrites: async () => false,
          }),
        );

      await expect(refused(false)).rejects.toThrow(
        "redact cannot reach the event gone: the store holds no such event",
      );
      expect(await storage.checkpointStore.get(refusalRowOf("r-1"))).toBe(0);
      expect(await refused(true)).toMatchObject({ refused: expect.any(ValidationError) });
      expect(await storage.checkpointStore.get(refusalRowOf("r-1"))).toBe(Date.parse(at));
    });

    it("withdraws a refused redaction the ledger takes on a later attempt, and tells the refusal", async ({
      signal,
    }) => {
      seen.clear();
      const source = memory();
      let withdrawals = 0;
      const flaky = defineForgetLedger(async (args) => {
        const inner = await source.createForgetLedger?.(args);
        if (inner === undefined) throw new Error("the memory adapter keeps a ledger");
        return {
          ...inner,
          append: async (entries, options) => {
            if (entries.some(({ eventId }) => eventId.endsWith(":refused"))) {
              withdrawals += 1;
              if (withdrawals < WITHDRAWAL_ATTEMPTS) throw new Error("ledger down");
            }
            return inner.append(entries, options);
          },
        };
      });
      const { app, clock, register, target } = await setUp(undefined, changing(), flaky);
      const registered = await register("ana", "ana@old.example");
      seen.set(registered.id, () => null);

      const refused = app.redact("ana", { events: [target(registered, ["email"])] });
      await throughWaits(clock, refused, () => withdrawals, signal);
      await expect(refused).rejects.toBeInstanceOf(ValidationError);
      expect(withdrawals).toBe(WITHDRAWAL_ATTEMPTS);
      const held =
        (await (
          await source.createForgetLedger?.({ tenant: DEFAULT_TENANT })
        )?.read({
          limit: 10,
        })) ?? [];
      expect(held.map(({ eventId }) => eventId.endsWith(":refused"))).toEqual([false, true]);
    });

    describe("against a reconciliation of the same intention on another instance", () => {
      // A wait the test opens: `arrived` once something reached it, which goes on once `release`d.
      const gate = () => {
        let arrive = (): void => undefined;
        let release = (): void => undefined;
        const arrived = new Promise<void>((resolve) => {
          arrive = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { arrived, released, arrive, release };
      };
      type Gate = ReturnType<typeof gate>;
      const passing = async (held: Gate | null): Promise<void> => {
        if (held === null) return;
        held.arrive();
        await held.released;
      };

      // Instance a, whose transactions read the event `seen` says and wait at a gate when told to,
      // and instance b, a reconciliation past the grace away, over the same store and ledger.
      const instances = async () => {
        seen.clear();
        const base = memory();
        const ledger = memory();
        const holds: { transaction: Gate | null; withdrawal: Gate | null } = {
          transaction: null,
          withdrawal: null,
        };
        const adapter: Adapter = {
          ...base,
          createStorage: async () => {
            const storage = await base.createStorage();
            return {
              ...storage,
              transact: async (work) => {
                const held = holds.transaction;
                holds.transaction = null;
                await passing(held);
                return storage.transact((transaction) =>
                  work({
                    ...transaction,
                    eventStore: {
                      ...transaction.eventStore,
                      readOne: async (args) => {
                        const event = await transaction.eventStore.readOne(args);
                        const change = seen.get(args.eventId);
                        return event === null || change === undefined ? event : change(event);
                      },
                    },
                  }),
                );
              },
            };
          },
        };
        const withdrawing = defineForgetLedger(async (args) => {
          const inner = await ledger.createForgetLedger({ tenant: args.tenant });
          return {
            ...inner,
            append: async (entries, options) => {
              if (entries.some(({ eventId }) => eventId.endsWith(":refused"))) {
                const held = holds.withdrawal;
                holds.withdrawal = null;
                await passing(held);
              }
              return inner.append(entries, options);
            },
          };
        });
        const started = async (over: Adapter, store: ForgetLedgerSource | Adapter) => {
          const { app, clock } = await createTestApp({
            registry,
            adapter: over,
            config: { runtime: { personalData: { forgetLedger: { store } } } },
          });
          stops.push(() => app.stop());
          return { app, clock };
        };
        const a = await started(adapter, withdrawing);
        const b = await started(base, ledger);
        await (
          a.app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
        ).registerCustomer?.({ customerId: "ana", email: "ana@old.example", plan: "pro" });
        const [registered] = await a.app.events.read({ limit: 10 });
        if (registered === undefined) throw new Error("not registered");
        const redactions = async () =>
          (await a.app.events.read({ limit: 100 })).filter(
            ({ type }) => type === "PersonalDataRedacted",
          );
        const held = async () =>
          (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 10 });
        // The other instance reconciles past the grace an intention whose commit never came gets.
        const reconciled = async (): Promise<void> => {
          b.clock.advance(10 * 60_000);
          await b.app.runUntilIdle();
        };
        const redact = () =>
          a.app.redact("ana", {
            events: [
              {
                aggregateType: registered.aggregateType,
                aggregateId: registered.aggregateId,
                type: registered.type,
                id: registered.id,
                fields: ["email"],
              },
            ],
          });
        return { holds, registered, redactions, held, reconciled, redact };
      };

      it("applies nothing of a refusal committed first, though the withdrawal was not in the ledger when the reconciliation read it", async () => {
        const { holds, registered, redactions, held, reconciled, redact } = await instances();
        const withdrawal = gate();
        holds.withdrawal = withdrawal;
        seen.set(registered.id, () => null);

        const redacting = redact();
        await withdrawal.arrived;
        await reconciled();
        withdrawal.release();

        await expect(redacting).rejects.toThrow(
          `redact cannot reach the event ${registered.id}: the store holds no such event`,
        );
        expect(await redactions()).toEqual([]);
        expect((await held()).map(({ eventId }) => eventId.endsWith(":refused"))).toEqual([
          false,
          true,
        ]);
        await reconciled();
        expect(await redactions()).toEqual([]);
      });

      it("tells the redaction a reconciliation committed first as applied, withdrawing nothing", async () => {
        const { holds, registered, redactions, held, reconciled, redact } = await instances();
        const transaction = gate();
        holds.transaction = transaction;
        seen.set(registered.id, () => null);

        const redacting = redact();
        await transaction.arrived;
        await reconciled();
        const [applied] = await redactions();
        if (applied === undefined) throw new Error("not reconciled");
        transaction.release();

        expect(await redacting).toMatchObject({ position: applied.position });
        expect(await redactions()).toHaveLength(1);
        expect((await held()).some(({ eventId }) => eventId.endsWith(":refused"))).toBe(false);
      });
    });

    it("lets the withdrawal go after its intention, in a ledger that lets each entry go on its own by its time", async () => {
      seen.clear();
      const source = memory();
      const expiring = defineForgetLedger(async (args) => {
        const inner = await source.createForgetLedger?.(args);
        if (inner === undefined) throw new Error("the memory adapter keeps a ledger");
        const { prune: _, ...rest } = inner;
        return rest;
      });
      const accesses: PersonalDataAccess[] = [];
      const { app } = await createTestApp({
        registry,
        adapter: changing(),
        config: {
          runtime: { personalData: { forgetLedger: { store: expiring, keepFor: "30d" } } },
        },
        onPersonalDataAccess: async ({ access }) => {
          accesses.push(access);
        },
      });
      stops.push(() => app.stop());
      await (
        app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
      ).registerCustomer?.({ customerId: "ana", email: "ana@old.example", plan: "pro" });
      const [registered] = await app.events.read({ limit: 10 });
      if (registered === undefined) throw new Error("not registered");
      seen.set(registered.id, () => null);

      await expect(
        app.redact("ana", {
          events: [
            {
              aggregateType: registered.aggregateType,
              aggregateId: registered.aggregateId,
              type: registered.type,
              id: registered.id,
              fields: ["email"],
            },
          ],
        }),
      ).rejects.toBeInstanceOf(ValidationError);

      const [intention, withdrawal] = (await (await ledgerOf(source))?.read({ limit: 10 })) ?? [];
      if (intention === undefined || withdrawal === undefined) throw new Error("not withdrawn");
      const goes = ({ forgottenAt }: ForgetLedgerEntry) =>
        new Date(Date.parse(forgottenAt) + 30 * 86_400_000).toISOString();
      expect(goes(withdrawal) > goes(intention)).toBe(true);
      expect(
        accesses
          .filter(({ operation }) => operation === "expireForgetLedger")
          .map(({ detail }) => detail),
      ).toEqual([
        { entries: 1, expiresFrom: goes(intention), expiresUntil: goes(intention) },
        { entries: 1, expiresFrom: goes(withdrawal), expiresUntil: goes(withdrawal) },
      ]);
    });
  });

  it("rejects with the freeze its transaction meets where nothing committed its intention first", async () => {
    // A freeze raised once the intention is in the forget ledger, which its drain did not commit.
    let frozen = false;
    const base = memory();
    const freezing: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          transact: (work) =>
            frozen
              ? Promise.reject(new TenantFrozenError(DEFAULT_TENANT, "2026-01-01T00:00:00.000Z"))
              : storage.transact(work),
        };
      },
    };
    const { app, register, target, redactions } = await setUp(undefined, freezing);
    const registered = await register("ana", "ana@old.example");
    frozen = true;

    await expect(
      app.redact("ana", { events: [target(registered, ["email"])] }),
    ).rejects.toBeInstanceOf(TenantFrozenError);
    frozen = false;
    expect(await redactions()).toEqual([]);
  });

  it("answers a redaction with nothing left as a command with no events, at the stream's version", async () => {
    const { app, register, appendRaw, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    // A marked field that holds null leaves nothing to seal.
    const blank = await appendRaw("ana", "ana", null);
    expect(await app.redact("ana", { events: [target(blank, ["email"])] })).toEqual({
      scheduled: false,
      aggregateType: "bounda",
      aggregateId: "ana",
      version: 0,
      eventIds: [],
      eventTypes: [],
      position: 0,
    });
    const first = await app.redact("ana", { events: [target(registered, ["email"])] });
    expect(first).toMatchObject({ scheduled: false, eventTypes: ["PersonalDataRedacted"] });
    expect(await app.redact("ana", { events: [target(registered, ["email"])] })).toEqual({
      ...first,
      eventIds: [],
      eventTypes: [],
      position: 0,
    });
  });

  it("keeps the rest of the payload, names what it reached and logs counts alone", async () => {
    const { app, register, appendRaw, target, redactions, events, logged } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await app.runUntilIdle();
    const blank = await appendRaw("ana", "ana", null);
    const moved = await app.redact("ana", {
      events: [target(registered, ["email"]), target(blank, ["email"])],
    });
    const [stored] = (await events()).filter(({ id }) => id === registered.id);
    expect(stored?.payload).toMatchObject({ plan: "pro" });
    expect(isSealed((stored?.payload as { email?: unknown } | undefined)?.email)).toBe(true);
    expect((await redactions()).map(({ payload }) => payload)).toEqual([
      {
        personId: "ana",
        events: [{ ...target(registered, ["email"]), schemaVersion: 1 }],
        categories: ["default"],
        cancelledCommands: [],
        removedDeadLetters: [],
      },
    ]);
    expect(logged.filter(({ message }) => message === "personal data redacted")).toEqual([
      {
        level: "info",
        message: "personal data redacted",
        fields: {
          personId: "ana",
          events: 1,
          fields: 1,
          categories: ["default"],
          cancelledCommands: 0,
          removedDeadLetters: 0,
        },
      },
    ]);
    expect(moved.eventIds).toHaveLength(1);
  });

  it("records the redaction in the ledger before it commits, and nothing more when nothing was written after it", async () => {
    const {
      app,
      clock,
      commands,
      register,
      appendRaw,
      target,
      ledgerRedactions,
      appendsOf,
      logged,
    } = await setUp();
    const registered = await register("ana", "ana@old.example");
    const blank = await appendRaw("ana", "ana", null);
    const redacted = await app.redact("ana", {
      events: [target(registered, ["email"]), target(blank, ["email"])],
    });
    await commands.correctEmail?.({ customerId: "ana", email: "ana@new.example" });
    await app.runUntilIdle();
    // The intention asked for both events; its commit copied what the event says it reached.
    const [intention, copy] = appendsOf(redacted.eventIds[0]);
    expect(intention).toEqual({
      personId: "ana",
      categories: null,
      eventId: redacted.eventIds[0],
      forgottenAt: expect.any(String),
      reason: "requested",
      redaction: {
        events: [
          { ...target(registered, ["email"]), schemaVersion: 1 },
          { ...target(blank, ["email"]), schemaVersion: 1 },
        ],
      },
      committed: false,
      reached: { position: 2, generation: 0 },
    });
    expect(copy?.redaction).toEqual({
      events: [{ ...target(registered, ["email"]), schemaVersion: 1 }],
    });
    // A later round reads the entry again and finds the store holds it: nothing is committed.
    clock.advance(10 * 60_000);
    await app.runUntilIdle();
    expect(logged.filter(({ message }) => message.startsWith("redaction committed"))).toEqual([]);
    expect((await app.status()).restoresFound).toBe(0);
    expect(ledgerRedactions()).toEqual([
      {
        personId: "ana",
        categories: null,
        eventId: redacted.eventIds[0],
        forgottenAt: expect.any(String),
        reason: "requested",
        redaction: { events: [{ ...target(registered, ["email"]), schemaVersion: 1 }] },
      },
    ]);
  });

  it("seals a value held in the clear, and keeps it for the read models only under a key the person holds, beside one under the key the event held it under", async () => {
    const adapter = memory();
    const { app, register, appendRaw, target, scrubs } = await setUp(undefined, adapter);
    const registered = await register("ana", "ana@old.example");
    const clear = await appendRaw("ana", "ana", "ana@clear.example");
    await app.redact("ana", { events: [target(registered, ["email"]), target(clear, ["email"])] });
    const [entry, ...others] = await scrubs();
    if (entry === undefined) throw new Error("no scrub");
    expect(others).toEqual([]);
    const { values } = entry.command.payload as RedactionScrubPayload;
    const { email } = registered.payload as { readonly email: SealedValue };
    expect(values).toHaveLength(2);
    for (const { $personal } of values) {
      expect($personal).toMatchObject({ person: "ana", key: email.$personal.key });
      expect($personal).not.toHaveProperty("redacted");
    }
    const open = openSealedWith(await appKeys({ adapter }));
    const places = scrubPlaces({ dedupeKey: entry.dedupeKey, personId: "ana" });
    const kept = await Promise.all(
      values.map((sealed, index) => open(sealed, places("values", index))),
    );
    expect(kept.map((opened) => opened?.value)).toEqual(["ana@old.example", "ana@clear.example"]);
    await app.runUntilIdle();
    const exported = await app.exportPersonalData("ana");
    expect(exported.events.find(({ id }) => id === clear.id)).toMatchObject({
      data: { email: null },
      redacted: ["email"],
    });
    await expectRedacted(app, "ana", { values: ["ana@clear.example"] });

    const keyless = await appendRaw("zed", "zed", "zed@clear.example");
    const nothingKept = await app.redact("zed", { events: [target(keyless, ["email"])] });
    expect(nothingKept.eventTypes).toEqual(["PersonalDataRedacted"]);
    // Still an entry, for the read models to rebuild from after it.
    expect((await scrubs()).map(({ command }) => command.payload)).toEqual([
      {
        personId: "zed",
        position: nothingKept.position,
        values: [],
        types: ["customer.CustomerRegistered"],
      },
    ]);
    await app.runUntilIdle();
    expect(await scrubs()).toEqual([]);
  });

  it("refuses a value sealed for another person, or a field the event does not hold, and leaves a null as it is", async () => {
    const { app, storage, register, appendRaw, target } = await setUp();
    const bo = await register("bo", "bo@example.com");
    const borrowed = await appendRaw("ana", "ana", (bo.payload as { email: unknown }).email);
    await expect(app.redact("ana", { events: [target(borrowed, ["email"])] })).rejects.toThrow(
      `redact cannot reach the event ${borrowed.id}: it holds "email" sealed for another person`,
    );
    await expect(app.redact("ana", { events: [target(borrowed, ["note"])] })).rejects.toThrow(
      `redact cannot reach the event ${borrowed.id}: it holds no "note"`,
    );
    const blank = await appendRaw("cy", "cy", null);
    expect((await app.redact("cy", { events: [target(blank, ["email"])] })).eventIds).toEqual([]);
    expect(
      await storage.eventStore.readOne({
        aggregateType: borrowed.aggregateType,
        aggregateId: borrowed.aggregateId,
        eventId: borrowed.id,
      }),
    ).toMatchObject({
      payload: { email: (bo.payload as { email: unknown }).email },
    });
  });

  it("removes the snapshot of every stream it redacted", async () => {
    const { app, storage, register, appendRaw, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    const elsewhere = await appendRaw("ana-2", "ana", "ana@old.example");
    for (const aggregateId of ["ana", "ana-2"]) {
      await storage.snapshotStore.put({
        aggregateType: "customer",
        aggregateId,
        version: 1,
        state: { email: "ana@old.example" },
        fingerprint: "f",
        persons: [],
      } as never);
    }
    await app.redact("ana", {
      events: [target(registered, ["email"]), target(elsewhere, ["email"])],
    });
    for (const aggregateId of ["ana", "ana-2"]) {
      expect(
        await storage.snapshotStore.get({ aggregateType: "customer", aggregateId }),
      ).toBeNull();
    }
  });

  it("rebuilds a read model that projects a redacted event, so a copy within a value reads as the event now does", async () => {
    const { app, commands, register, target, events } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await commands.correctEmail?.({ customerId: "ana", email: "ana@mid.example" });
    const corrected = (await events()).find(({ type }) => type === "EmailCorrected");
    if (corrected === undefined) throw new Error("not corrected");
    await app.runUntilIdle();
    await app.redact("ana", {
      events: [target(registered, ["email"]), target(corrected, ["email"])],
    });
    await app.runUntilIdle();
    expect(
      await (app.queries as unknown as Record<string, (p: unknown) => Promise<unknown>>).contact?.({
        customerId: "ana",
      }),
    ).toEqual({ customerId: "ana", profile: { contact: null, plan: "pro" } });
  });

  it("cancels a command one of whose fields holds an old value, naming it by its id", async () => {
    const { app, storage, commands, register, target, redactions } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await commands.remindCustomer?.(
      { customerId: "ana", email: "ana@new.example", note: "call ana@old.example" },
      { delay: "1d" },
    );
    await commands.remindCustomer?.(
      { customerId: "ana", email: "ana@new.example", note: "call later" },
      { delay: "2d" },
    );
    const [kept, untouched] = await storage.scheduler.list();
    // A command the app no longer has, and its letter: nothing marks what they hold.
    await storage.scheduler.schedule({
      dedupeKey: "command:gone",
      command: { type: "Gone", aggregateId: "ana", payload: { email: "ana@old.example" } },
      executeAt: new Date("2030-01-01T00:00:00.000Z"),
      scheduledAt: new Date("2030-01-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
      persons: [{ person: "ana", fingerprint: null }],
    });
    await storage.deadLetterStore.add({
      id: "gone-letter",
      kind: "scheduled",
      handler: "Gone",
      eventId: "e-0",
      eventType: "Gone",
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons: [{ person: "ana", fingerprint: null }],
      payload: { email: "ana@old.example" },
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "refused",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });
    await app.redact("ana", { events: [target(registered, ["email"])] });
    expect(await storage.deadLetterStore.get("gone-letter")).toMatchObject({
      payload: { email: "ana@old.example" },
      errorMessage: "refused",
    });
    expect((await redactions())[0]?.payload).toMatchObject({
      cancelledCommands: [
        { commandId: scheduledCommandId(kept?.dedupeKey ?? ""), type: "RemindCustomer" },
      ],
    });
    expect(
      (await storage.scheduler.list())
        .map(({ dedupeKey }) => dedupeKey)
        .filter((key) => key.startsWith("command:")),
    ).toEqual([untouched?.dedupeKey, "command:gone"]);
  });

  it("cancels a command, and removes a letter, that holds an old value sealed for the person, though no mark names the field or the app no longer has the command, or in the clear where it marks it", async () => {
    const adapter = memory();
    const { app, storage, commands, register, target, redactions } = await setUp(
      undefined,
      adapter,
    );
    const registered = await register("ana", "ana@old.example");
    await commands.remindCustomer?.(
      { customerId: "ana", email: "ana@old.example", note: "n" },
      { delay: "1d" },
    );
    await commands.remindCustomer?.(
      { customerId: "ana", email: "ana@new.example", note: "n" },
      { delay: "2d" },
    );
    const [old, current] = await storage.scheduler.list();
    if (old === undefined || current === undefined) throw new Error("not scheduled");
    const persons = old.persons ?? [];
    const keys = await appKeys({ adapter });
    // What one of them holds sealed, as the command another is filed as holds the same.
    const sealedAs = async (
      { dedupeKey, type }: { readonly dedupeKey: string; readonly type: string },
      entry: ScheduledCommand,
      named: (field: string) => string = (field) => field,
    ): Promise<Record<string, unknown>> => {
      const from = commandPlaces(scheduledCommandOf(entry));
      const to = commandPlaces({ dedupeKey, type, aggregateId: "ana" });
      return Object.fromEntries(
        await Promise.all(
          Object.entries(entry.command.payload as object).map(async ([field, value]) => [
            named(field),
            isSealed(value)
              ? await sealedTo(keys, value, from(field), to(named(field)))
              : (value as unknown),
          ]),
        ),
      );
    };
    const scheduled = (dedupeKey: string, type: string, payload: unknown) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type, aggregateId: "ana", payload },
        executeAt: new Date("2030-01-01T00:00:00.000Z"),
        scheduledAt: new Date("2030-01-01T00:00:00.000Z"),
        context: { correlationId: "c", causationId: "c", depth: 0 },
        persons,
      });
    // Sealed by code that had the command, or that marked one more field.
    const gone = { dedupeKey: "command:gone", type: "Gone" };
    await scheduled(gone.dedupeKey, gone.type, await sealedAs(gone, old));
    const former = { dedupeKey: "command:former", type: "RemindCustomer" };
    await scheduled(former.dedupeKey, former.type, {
      ...(await sealedAs(former, old, (field) => (field === "email" ? "formerEmail" : field))),
      ...(await sealedAs(former, current)),
    });
    // Held in the clear where the command marks it, as code before the mark wrote it.
    const clear = { customerId: "ana", email: "ana@old.example", note: "n" };
    await scheduled("command:clear", "RemindCustomer", clear);
    // Under a key that names no command's id, as an entry of the runtime's own: named by its key.
    await scheduled("deferred:clear", "RemindCustomer", clear);
    await storage.deadLetterStore.add({
      id: "clear-letter",
      kind: "scheduled",
      handler: "RemindCustomer",
      eventId: "e-0",
      eventType: "RemindCustomer",
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons,
      payload: clear,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "refused",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });
    await storage.deadLetterStore.add({
      id: "gone-letter",
      kind: "scheduled",
      handler: "Gone",
      eventId: gone.dedupeKey,
      eventType: "Gone",
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons,
      payload: await sealedAs(gone, old),
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "refused",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });

    await app.redact("ana", { events: [target(registered, ["email"])] });

    expect(await storage.deadLetterStore.get("gone-letter")).toBeNull();
    expect(await storage.deadLetterStore.get("clear-letter")).toBeNull();
    const { cancelledCommands = [] } = ((await redactions())[0]?.payload ?? {}) as {
      readonly cancelledCommands?: readonly { readonly commandId: string }[];
    };
    expect(cancelledCommands.map(({ commandId }) => commandId).toSorted()).toEqual(
      [scheduledCommandId(old.dedupeKey), "gone", "former", "clear", "deferred:clear"].toSorted(),
    );
    expect(
      (await storage.scheduler.list())
        .map(({ dedupeKey }) => dedupeKey)
        .filter((key) => key.startsWith("command:")),
    ).toEqual([current.dedupeKey]);
  });

  it("keeps the letter of an event's handler whose payload holds an old value, which only a scheduled command's letter loses", async () => {
    const { app, storage, register, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await storage.deadLetterStore.add({
      id: "policy-letter",
      kind: "policy",
      handler: "welcomeCustomer",
      eventId: registered.id,
      eventType: registered.type,
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons: [{ person: "ana", fingerprint: null }],
      payload: registered.payload,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "refused",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });

    await app.redact("ana", { events: [target(registered, ["email"])] });

    expect(await storage.deadLetterStore.get("policy-letter")).toMatchObject({
      payload: registered.payload,
      errorMessage: "refused",
    });
  });

  it("seals for good a letter's text that quotes an old value, its message or its stack, and keeps the rest of it", async () => {
    const { app, storage, register, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    const letter = (id: string, text: { errorMessage: string; errorStack?: string }) => ({
      id,
      kind: "scheduled" as const,
      handler: "RemindCustomer",
      eventId: "e-0",
      eventType: "RemindCustomer",
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons: [{ person: "ana", fingerprint: null }],
      payload: { customerId: "ana", email: "ana@new.example", note: "n" },
      errorType: "terminal" as const,
      errorName: "Error",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
      ...text,
    });
    await storage.deadLetterStore.add(letter("l-1", { errorMessage: "refused ana@old.example" }));
    await storage.deadLetterStore.add(
      letter("l-2", { errorMessage: "refused", errorStack: "at ana@old.example" }),
    );
    await storage.deadLetterStore.add(
      letter("l-3", { errorMessage: "refused", errorStack: "at nowhere" }),
    );
    await app.redact("ana", { events: [target(registered, ["email"])] });
    const [first, second, third] = await Promise.all(
      ["l-1", "l-2", "l-3"].map((id) => storage.deadLetterStore.get(id)),
    );
    expect(isSealed(first?.errorMessage)).toBe(true);
    expect(first?.errorStack).toBeUndefined();
    expect(first).toMatchObject({
      payload: letter("l-1", { errorMessage: "" }).payload,
      persons: letter("l-1", { errorMessage: "" }).persons,
    });
    expect(isSealed(second?.errorMessage)).toBe(true);
    expect(isSealed(second?.errorStack)).toBe(true);
    for (const text of [first?.errorMessage, second?.errorMessage, second?.errorStack]) {
      expect(text).toMatchObject({ $personal: { redacted: true } });
    }
    expect(third).toMatchObject({ errorMessage: "refused", errorStack: "at nowhere" });
  });

  it("settles what work running at the redaction wrote after it, across pages, and nothing it wrote anew", async () => {
    const { app, commands, register, target, redactions, ledgerRedactions, logged, appendsOf } =
      await setUp(2);
    const registered = await register("ana", "ana@old.example");
    // Read models that hold the old value, so the scrub waits for their rebuild while the process
    // handles what came after the redaction.
    await app.catchUpReadModels();
    await app.redact("ana", { events: [target(registered, ["email"])] });
    // As commands decided on what was read before the redaction committed would.
    await commands.correctEmail?.({ customerId: "ana", email: "ana@other.example" });
    await commands.correctEmail?.({ customerId: "ana", email: "ana@old.example" });
    // One whose personal field the payload leaves out, and another late one on the next page.
    await commands.registerCustomer?.({ customerId: "ana", email: "ana@new.example", plan: "pro" });
    await commands.correctEmail?.({ customerId: "ana", email: "ana@old.example" });
    // An event of the person that marks nothing, after the redaction.
    await app.forget("ana", { categories: ["profile"] });
    await app.runUntilIdle();
    const [, followUp] = await redactions();
    // Its intention, its commit and the stream's copy.
    expect(appendsOf(followUp?.id)).toHaveLength(3);
    const reached =
      (followUp?.payload as { events: readonly RedactedFields[] } | undefined)?.events ?? [];
    // The process carried the old value into its state from the late correction on.
    expect(reached.map(({ type, fields }) => [type, fields])).toEqual([
      ["EmailCorrected", ["email"]],
      ["EmailCorrected", ["email"]],
      ["ProcessHandled", ["contact"]],
      ["ProcessHandled", ["contact"]],
      ["ProcessHandled", ["contact"]],
    ]);
    expect(ledgerRedactions()).toHaveLength(2);
    const exported = await app.exportPersonalData("ana");
    expect(
      exported.events.filter(({ type }) => type === "EmailCorrected").map(({ data }) => data),
    ).toEqual([{ email: "ana@other.example" }, { email: null }, { email: null }]);
    expect(logged.filter(({ level }) => level === "warn")).toEqual([]);
  });

  it("settles an old value an instance of earlier code wrote after the redaction in a stream of an aggregate this code no longer has", async () => {
    const adapter = memory();
    const mailing = (
      id: string,
      version: number,
      person: string,
      email: unknown,
      payload: unknown = { email },
    ) => ({
      aggregateType: "mailing",
      aggregateId: "m-1",
      expectedVersion: version - 1,
      events: [
        pendingEvent({
          aggregateType: "mailing",
          aggregateId: "m-1",
          version,
          type: "RecipientAdded",
          payload,
          id,
          person,
        }),
      ],
    });
    // Earlier code wrote the kind, and recorded its marks, before this code started, so this code
    // reads it as stored.
    const earlier = await adapter.createStorage();
    await earlier.eventStore.append(mailing("mailing-1", 1, "bob", "b"));
    await earlier.eventStore.recordMarks({
      marks: [
        {
          aggregateType: "mailing",
          type: "RecipientAdded",
          fingerprint: "earlier",
          marks: { person: null, fields: ["email"], categories: { email: "profile" } },
        },
      ],
      at: "2026-01-01T00:00:00.000Z",
    });
    const { app, storage, register, target, redactions } = await setUp(undefined, adapter);
    const registered = await register("ana", "ana@old.example");
    const stored = await storage.eventStore.readOne({
      aggregateType: "customer",
      aggregateId: "ana",
      eventId: registered.id,
    });
    const old = (stored?.payload as { readonly email: unknown } | undefined)?.email;
    expect(isSealed(old)).toBe(true);
    await app.redact("ana", { events: [target(registered, ["email"])] });
    const email = (event: Pick<StoredEvent, "id" | "aggregateType" | "aggregateId" | "type">) =>
      eventPlaces({ storedStream: (type) => type }, { ...event, person: "ana" })("email");
    const there = await sealedTo(
      await appKeys({ adapter }),
      old,
      email(registered),
      email({
        id: "mailing-2",
        aggregateType: "mailing",
        aggregateId: "m-1",
        type: "RecipientAdded",
      }),
    );
    await storage.eventStore.append(mailing("mailing-2", 2, "ana", there));
    // One that holds no fields, passed over.
    await storage.eventStore.append(mailing("mailing-3", 3, "ana", old, "a note"));
    await app.runUntilIdle();
    const [, followUp] = await redactions();
    const reached =
      (followUp?.payload as { events: readonly RedactedFields[] } | undefined)?.events ?? [];
    expect(reached.map(({ aggregateType, type, fields }) => [aggregateType, type, fields])).toEqual(
      [["mailing", "RecipientAdded", ["email"]]],
    );
    const copied = await storage.eventStore.readOne({
      aggregateType: "mailing",
      aggregateId: "m-1",
      eventId: "mailing-2",
    });
    expect((copied?.payload as { readonly email: unknown } | undefined)?.email).not.toEqual(there);
  });

  it("cancels, and logs by id, a command holding an old value that work running at the redaction scheduled after it", async () => {
    const { app, storage, commands, register, target, logged, redactions } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await app.redact("ana", { events: [target(registered, ["email"])] });
    await commands.remindCustomer?.(
      { customerId: "ana", email: "ana@old.example", note: "n" },
      { delay: "1d" },
    );
    const late = (await storage.scheduler.list()).find(({ dedupeKey }) =>
      dedupeKey.startsWith("command:"),
    );
    await storage.deadLetterStore.add({
      id: "late-letter",
      kind: "scheduled",
      handler: "RemindCustomer",
      eventId: "e-0",
      eventType: "RemindCustomer",
      aggregateType: "customer",
      aggregateId: "ana",
      person: "ana",
      persons: [{ person: "ana", fingerprint: null }],
      payload: { customerId: "ana", email: "ana@old.example", note: "n" },
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "refused",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });
    await app.runUntilIdle();
    expect(await redactions()).toHaveLength(1);
    expect(
      (await storage.scheduler.list()).filter(
        ({ command }) => command.type !== "bounda.ProcessDeadline",
      ),
    ).toEqual([]);
    expect(logged.filter(({ level }) => level === "warn")).toEqual([
      {
        level: "warn",
        message: "work running at a redaction stored an old value; it is gone",
        fields: {
          personId: "ana",
          cancelledCommands: [scheduledCommandId(late?.dedupeKey ?? "")],
          removedDeadLetters: ["late-letter"],
        },
      },
    ]);
  });

  it("settles what a process step wrote of an old value after the redaction", async () => {
    const { app, commands, register, target, redactions } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await app.runUntilIdle();
    await app.redact("ana", { events: [target(registered, ["email"])] });
    await commands.correctEmail?.({ customerId: "ana", email: "ana@old.example" });
    await app.runUntilIdle();
    const [, followUp] = await redactions();
    const reached =
      (followUp?.payload as { events: readonly RedactedFields[] } | undefined)?.events ?? [];
    expect(reached.map(({ type, fields }) => [type, fields])).toEqual([
      ["EmailCorrected", ["email"]],
      ["ProcessHandled", ["contact"]],
    ]);
    await expectRedacted(app, "ana");
  });

  it("compares nothing it can no longer open when it settles", async () => {
    const { app, commands, register, target, redactions } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await app.redact("ana", { events: [target(registered, ["email"])] });
    // The aggregate reads the redacted email as null, sealed under the profile key.
    await commands.echoEmail?.({ customerId: "ana" });
    await app.forget("ana", { categories: ["default"] });
    await app.runUntilIdle();
    expect(await redactions()).toHaveLength(1);
  });

  it("skips, on a restore, a redaction whose events the copy does not hold", async () => {
    const { app, clock, register, target, entries, redactions, appendsOf } = await setUp();
    const registered = await register("ana", "ana@old.example");
    const at = new Date(clock.now().getTime() - 120_000).toISOString();
    entries.set("lost", {
      personId: "ana",
      categories: null,
      eventId: "lost",
      forgottenAt: at,
      reason: "requested",
      redaction: { events: [{ ...target(registered, ["email"]), id: "not-in-the-copy" }] },
    });
    await app.restored();
    await app.runUntilIdle();
    expect(await redactions()).toEqual([]);
    expect((await app.getLag()).forgetLedger).toEqual({ reconciled: true });
    expect(appendsOf("lost")).toEqual([]);
  });

  it("redacts again only what an entry names that its event marks personal", async () => {
    const { app, clock, register, target, entries, redactions, events } = await setUp();
    const registered = await register("ana", "ana@old.example");
    const own = await app.redact("ana", { events: [target(registered, ["email"])] });
    const [redaction] = await redactions();
    if (redaction === undefined) throw new Error("not redacted");
    const at = new Date(clock.now().getTime() - 120_000).toISOString();
    entries.set("odd", {
      personId: "ana",
      categories: null,
      eventId: "odd",
      forgottenAt: at,
      reason: "requested",
      redaction: {
        events: [target(registered, ["plan"]), { ...target(redaction, ["personId"]) }],
      },
    });
    await app.restored();
    await app.runUntilIdle();
    expect((await redactions()).map(({ id }) => id)).toEqual(own.eventIds);
    expect((await app.getLag()).forgetLedger).toEqual({ reconciled: true });
    expect((await events()).find(({ id }) => id === registered.id)?.payload).toMatchObject({
      plan: "pro",
    });
  });

  it("commits again a redaction the ledger holds and the store does not, and counts it as a restore", async () => {
    const { app, clock, register, target, entries, redactions, logged } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await app.runUntilIdle();
    entries.set("re-1", {
      personId: "ana",
      categories: null,
      eventId: "re-1",
      forgottenAt: new Date(clock.now().getTime() - 120_000).toISOString(),
      reason: "requested",
      redaction: { events: [target(registered, ["email"])] },
    });
    clock.advance(10 * 60_000);
    await app.runUntilIdle();
    expect((await redactions()).map(({ id }) => id)).toEqual(["re-1"]);
    expect(logged.filter(({ message }) => message.startsWith("redaction committed"))).toEqual([
      {
        level: "info",
        message: "redaction committed again from the forget ledger",
        fields: { personId: "ana", eventId: "re-1" },
      },
    ]);
    expect((await app.status()).restoresFound).toBe(1);
  });

  it("tries a redaction it could not settle again, a poll later", async () => {
    const base = memory();
    let failing = false;
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          subscriberFailures: {
            ...storage.subscriberFailures,
            list: async () => {
              if (failing) {
                failing = false;
                throw new Error("failures are down");
              }
              return storage.subscriberFailures.list();
            },
          },
        };
      },
    };
    const { app, clock, register, target, logged, scrubs } = await setUp(undefined, adapter);
    const registered = await register("ana", "ana@old.example");
    // A pass first, after which the purge of subscriber failures reads nothing for a while.
    await app.runUntilIdle();
    failing = true;
    await app.redact("ana", { events: [target(registered, ["email"])] });
    await app.runUntilIdle();
    expect(logged.filter(({ level }) => level === "error")).toEqual([
      expect.objectContaining({
        message: "a redaction could not be settled; the worker tries again",
        fields: expect.objectContaining({
          dedupeKey: expect.stringMatching(/^redaction:/),
          errorName: "Error",
        }),
      }),
    ]);
    expect(await scrubs()).toHaveLength(1);
    clock.advance(60_000);
    await app.runUntilIdle();
    expect(await scrubs()).toEqual([]);
  });

  it("lists no redaction for an event of the app's own that bears the runtime's name", async () => {
    const { app, commands, register } = await setUp();
    await register("ana", "ana@old.example");
    await commands.logRedaction?.({ customerId: "ana" });
    const exported = await app.exportPersonalData("ana");
    expect(exported.redactions).toEqual([]);
    expect(exported.events.map(({ type }) => type)).toContain("PersonalDataRedacted");
  });

  it("says redacted of every field its event holds sealed, one it no longer marks included", async () => {
    const adapter = memory();
    const before = await createTestApp({ registry, adapter });
    await (
      before.app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
    ).registerCustomer?.({ customerId: "ana", email: "ana@old.example", note: "n", plan: "pro" });
    const [registered] = (await before.app.exportPersonalData("ana")).events;
    if (registered === undefined) throw new Error("not registered");
    await before.app.redact("ana", {
      events: [{ ...registered, fields: ["email", "note"] }] as never,
    });
    await before.app.stop();
    const customer = (registry.aggregates as unknown as Record<string, Record<string, unknown>>)
      .customer;
    const events = customer?.events as Record<string, object>;
    const unmarked = {
      ...registry,
      aggregates: {
        customer: {
          ...customer,
          events: {
            ...events,
            customerRegistered: {
              ...events.customerRegistered,
              payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
                z.object({
                  email: personal(z.string()),
                  note: notPersonal(z.string().optional()),
                  plan: notPersonal(z.string()),
                }),
            },
          },
        },
      },
    } as unknown as Registry;
    const after = await createTestApp({ registry: unmarked, adapter });
    stops.push(() => after.app.stop());
    expect((await after.app.exportPersonalData("ana")).events[0]).toMatchObject({
      data: { email: null, note: null },
      categories: { email: "default", note: "default" },
      redacted: ["email", "note"],
    });
  });

  it("reaches a field sealed under an earlier mark, of a type that marks it, or nothing, no more, and refuses one held in the clear", async () => {
    const adapter = memory();
    const before = await createTestApp({ registry, adapter });
    await (
      before.app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
    ).registerCustomer?.({ customerId: "ana", email: "ana@old.example", note: "n", plan: "pro" });
    const [registered] = (await before.app.exportPersonalData("ana")).events;
    if (registered === undefined) throw new Error("not registered");
    await before.app.stop();
    const customer = (registry.aggregates as unknown as Record<string, Record<string, unknown>>)
      .customer;
    const events = customer?.events as Record<string, object>;
    const marking = (marked: boolean) =>
      ({
        ...registry,
        aggregates: {
          customer: {
            ...customer,
            events: {
              ...events,
              customerRegistered: {
                ...events.customerRegistered,
                payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
                  z.object({
                    email: marked ? personal(z.string()) : notPersonal(z.string()),
                    note: notPersonal(z.string().optional()),
                    plan: notPersonal(z.string()),
                  }),
              },
            },
          },
        },
      }) as unknown as Registry;
    const target = { ...registered, fields: ["note"] } as never;
    for (const marked of [true, false]) {
      const after = await createTestApp({ registry: marking(marked), adapter });
      await expect(
        after.app.redact("ana", { events: [{ ...registered, fields: ["plan"] }] as never }),
      ).rejects.toThrow(
        `redact cannot reach the event ${registered.id}: it holds "plan" in the clear`,
      );
      if (marked) {
        expect((await after.app.redact("ana", { events: [target] })).eventTypes).toEqual([
          "PersonalDataRedacted",
        ]);
      } else {
        // Nothing marks the type now: its email, sealed under the mark it had, is reached too.
        const redacted = await after.app.redact("ana", {
          events: [{ ...registered, fields: ["email", "note"] }] as never,
        });
        expect(redacted.eventTypes).toEqual(["PersonalDataRedacted"]);
      }
      await after.app.runUntilIdle();
      expect((await after.app.exportPersonalData("ana")).events[0]).toMatchObject({
        data: { email: marked ? "ana@old.example" : null, note: null },
        redacted: marked ? ["note"] : ["email", "note"],
      });
      await after.app.stop();
    }
  });

  it("hides the person in a rebuild that began before the redaction, then rebuilds once more", async () => {
    const { app, register, target, scrubs, logged } = await setUp(1);
    const registered = await register("ana", "ana@old.example");
    await register("bo", "bo@example.com");
    await app.runUntilIdle();
    expect(await app.rebuildReadModel("contacts", { maxEvents: 1 })).toMatchObject({
      done: false,
    });
    const redacted = await app.redact("ana", { events: [target(registered, ["email"])] });
    await app.catchUpReadModels({ through: redacted });
    const contact = () =>
      (app.queries as unknown as Record<string, (p: unknown) => Promise<unknown>>).contact?.({
        customerId: "ana",
      });
    // The shadow copied the profile before the redaction: it reads nothing of the person's.
    expect(await app.rebuildReadModel("contacts")).toMatchObject({ done: true });
    expect(await contact()).toEqual({ customerId: "ana" });
    expect(await scrubs()).toHaveLength(1);
    await app.runUntilIdle();
    expect(await scrubs()).toEqual([]);
    expect(await contact()).toEqual({ customerId: "ana", profile: { contact: null, plan: "pro" } });
    expect(
      logged.filter(
        ({ message, fields }) =>
          message === "read model rebuilt" && fields?.readModel === "contacts",
      ),
    ).toHaveLength(2);
  });

  it("records nothing of a redaction it refuses, so no reconciliation applies part of it", async () => {
    const { app, clock, register, target, ledgerRedactions, redactions } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await expect(
      app.redact("ana", {
        events: [target(registered, ["email"]), { ...target(registered, ["email"]), id: "nope" }],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(ledgerRedactions()).toEqual([]);
    clock.advance(10 * 60_000);
    await app.runUntilIdle();
    expect(await redactions()).toEqual([]);
  });

  it("drops a row whose field kept in the clear cannot hold null, its key among them", async () => {
    const { app, register, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    await register("bo", "bo@example.com");
    await app.runUntilIdle();
    await app.redact("ana", { events: [target(registered, ["email"])] });
    await app.runUntilIdle();
    expect(
      await (app.queries as unknown as Record<string, () => Promise<unknown>>).listed?.(),
    ).toEqual([{ email: "bo@example.com", customerId: "bo", label: "customer bo" }]);
  });

  it("forgets nobody again for an entry that records a redaction", async () => {
    const { app, register, target } = await setUp();
    const registered = await register("ana", "ana@old.example");
    expect(
      await app.forgetAgain([
        {
          personId: "ana",
          categories: null,
          eventId: "d-1",
          forgottenAt: "2026-01-01T00:00:00.000Z",
          reason: "requested",
          redaction: { events: [target(registered, ["email"])] },
        },
        {
          personId: "ana",
          categories: null,
          eventId: "r-1",
          forgottenAt: "2026-01-01T00:00:00.000Z",
          reason: "requested",
          restriction: { type: "ProcessingRestricted" },
        },
      ]),
    ).toEqual([]);
    expect((await app.exportPersonalData("ana")).events[0]?.data).toMatchObject({
      email: "ana@old.example",
    });
  });
});
