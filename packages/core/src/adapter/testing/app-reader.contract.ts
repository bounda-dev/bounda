import { afterEach, describe, expect, it } from "vitest";
import { systemClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  ReadOnlyError,
  RestoreUnreconciledError,
  TenantForgottenError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createApp } from "../../kernel/app.ts";
import { type AppReader, createAppReader } from "../../kernel/app-reader.ts";
import { masterKey } from "../../kernel/personal-data/master-key.ts";
import { unreadableParts } from "../../kernel/status.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { InspectedTable } from "../storage/inspection.ts";
import type { Table } from "../storage/table.ts";

export interface AppReaderContractArgs {
  /**
   * A fresh, empty database.
   */
  readonly create: () => Promise<Adapter>;
  /**
   * Whether a database no app started on reads as an empty one, as one in the process's memory
   * does, instead of being refused. Defaults to `false`.
   */
  readonly readsUnstarted?: boolean;
}

export interface AppReaderContractFunction {
  (args: AppReaderContractArgs): void;
}

// What the code of a deploy changes against the one before it.
interface Code {
  // The event under another name.
  readonly renamed?: true;
  // A field of the event personal since.
  readonly marked?: true;
  // A field more in the read model.
  readonly field?: true;
  // A read model more.
  readonly readModel?: true;
}

const MEMBER = "ada";
const DEPLOYED: Code = {};
const NEWER: readonly (readonly [string, Code])[] = [
  ["renames an event", { renamed: true }],
  ["marks a field personal", { marked: true }],
  ["adds a field to a read model", { field: true }],
  ["adds a read model", { readModel: true }],
  ["changes nothing", DEPLOYED],
];

const registryOf = ({ renamed, marked, field, readModel }: Code): Registry => {
  const event = renamed === true ? "memberWrote" : "memberNoted";
  const view = (extra: boolean) => ({
    fields: ({ f }: FieldsArgs) => ({
      noteId: f.string().primaryKey().notPersonal(),
      memberId: f.string().person(),
      note: f.string().optional().personal(),
      ...(extra ? { stars: f.number().optional().notPersonal() } : {}),
    }),
  });
  const projections = {
    member: {
      [event]: {
        project: ({
          event: noted,
          table,
        }: {
          event: StoredEvent<string, { note: string | null }>;
          table: Table<{ noteId: string; memberId: string; note: string | null }>;
        }) =>
          table.upsert({
            noteId: noted.id,
            memberId: noted.aggregateId,
            note: noted.payload.note,
          }),
      },
    },
  };
  return stamped({
    aggregates: {
      member: {
        stateFingerprint: "app-reader-contract",
        state: { initialState: {} },
        events: {
          [event]: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                note: personal(z.string()),
                topic: marked === true ? personal(z.string()) : notPersonal(z.string()),
              }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        ...(renamed === true ? { upcasts: { memberWrote: { formerly: ["MemberNoted"] } } } : {}),
        commands: {
          noteMember: {
            module: {
              payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
                z.object({ memberId: notPersonal(z.string()), note: personal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { note: string } };
                events: Readonly<Record<string, (payload: unknown) => unknown>>;
              }) => [events[event]?.({ note: command.payload.note, topic: "general" })],
            },
          },
        },
        policies: {
          greet: {
            module: {
              on: renamed === true ? "MemberWrote" : "MemberNoted",
              handler: async () => {
                throw new Error("mailbox full");
              },
            },
          },
        },
        processes: {},
      },
    },
    readModels: {
      notes: { view: view(field === true), projections, queries: {} },
      ...(readModel === true ? { others: { view: view(false), projections, queries: {} } } : {}),
    },
  } as unknown as Registry);
};

interface Stores {
  readonly storage: Adapter;
  readonly ledger: Adapter;
  readonly keys: Adapter;
}

const configOf = ({ storage, ledger, keys }: Stores) => ({
  storage,
  runtime: {
    policies: { retry: { strategy: "fixed", baseDelay: "1ms", maxAttempts: 1 } },
    personalData: {
      keyWrapper: masterKey({ from: "MASTER" }),
      tenantKeys: keys,
      forgetLedger: { store: ledger },
    },
  },
});

const env = { MASTER: btoa("k".repeat(32)) };

type Opening = Parameters<typeof createApp>[0];
const openingOf = (stores: Stores, code: Code): Opening =>
  ({ registry: registryOf(code), config: configOf(stores), env }) as unknown as Opening;

/**
 * An app opened only to be read, on the engine the adapter speaks to: whatever it is asked, and
 * whatever code asks it, it leaves every table as the deployed app left it, and that app starts
 * again. What would write is refused.
 */
export const appReaderContract: AppReaderContractFunction = ({
  create,
  readsUnstarted = false,
}) => {
  describe("app reader contract", () => {
    const opened: { stop(): Promise<void> }[] = [];
    afterEach(async () => {
      for (const app of opened.splice(0)) await app.stop();
    });
    const kept = <App extends { stop(): Promise<void> }>(app: App): App => {
      opened.push(app);
      return app;
    };
    const start = async (stores: Stores, code: Code = DEPLOYED) =>
      kept(await createApp(openingOf(stores, code)));
    const read = async (stores: Stores, code: Code = DEPLOYED): Promise<AppReader> =>
      kept((await createAppReader(openingOf(stores, code))) as unknown as AppReader);

    const fresh = async (): Promise<Stores> => ({
      storage: await create(),
      ledger: await create(),
      keys: await create(),
    });
    // What the deployed app left after one note, whose policy gave up.
    const deployed = async (): Promise<Stores> => {
      const stores = await fresh();
      const app = await createApp(openingOf(stores, DEPLOYED));
      const commands = app.commands as unknown as Readonly<
        Record<string, (payload: unknown) => Promise<unknown>>
      >;
      await commands.noteMember?.({ memberId: MEMBER, note: "call me" });
      await app.runUntilIdle();
      await app.stop();
      return stores;
    };
    const tablesOf = async ({
      storage,
      ledger,
      keys,
    }: Stores): Promise<readonly InspectedTable[]> =>
      (await Promise.all([storage, ledger, keys].map((adapter) => adapter.inspect()))).flat();

    it.each(NEWER)(
      "writes nothing with code that %s, and the deployed app starts again",
      async (_, code) => {
        const stores = await deployed();
        const before = await tablesOf(stores);
        const reader = await read(stores, code);
        const [letter, ...others] = await reader.deadLetters.list();
        expect(others).toEqual([]);
        expect(letter).toMatchObject({ errorMessage: "mailbox full", status: "failed" });
        expect(await reader.deadLetters.count()).toBe(1);
        expect(await reader.status()).toMatchObject({ frozenTenant: null });
        await reader.getLag();
        expect(await reader.subscriberFailures.list()).toEqual([]);
        expect(await reader.events.read()).toHaveLength(1);
        expect(await reader.recipientsOf(MEMBER)).toEqual([]);
        await reader.previewPersonalDataChanges();
        expect(await reader.captureReproduction(letter?.id ?? "")).toMatchObject({
          outcome: { status: "repeats" },
        });
        expect((await reader.captureStoredSamples()).events).toHaveLength(1);
        if (code.field === true || code.readModel === true) {
          await expect(reader.exportPersonalData(MEMBER)).rejects.toBeInstanceOf(
            ConfigurationError,
          );
        } else {
          const exported = await reader.as("ops").exportPersonalData(MEMBER);
          expect(JSON.stringify(exported)).toContain("call me");
        }
        await reader.stop();
        expect(await tablesOf(stores)).toEqual(before);

        await (await start(stores)).runUntilIdle();
      },
    );

    it("opens with a read model whose own database no app created yet, refusing its rows alone", async () => {
      const stores = await deployed();
      const own = await create();
      const { registry, config, ...opening } = openingOf(stores, DEPLOYED);
      const moved = { ...config, readModels: { notes: own } };
      const reader = kept(
        (await createAppReader({ ...opening, registry, config: moved })) as unknown as AppReader,
      );
      expect(await reader.deadLetters.count()).toBe(1);
      expect(unreadableParts(await reader.status())).toEqual([]);
      if (readsUnstarted) await reader.exportPersonalData(MEMBER);
      else {
        await expect(reader.exportPersonalData(MEMBER)).rejects.toThrow(/Read model "notes"/);
      }
      await reader.stop();
      expect((await own.inspect()).filter(({ rows }) => rows.length > 0)).toEqual([]);
    });

    it("creates no table in a database no app started on", async () => {
      const stores = await fresh();
      if (readsUnstarted) {
        const { storage } = stores;
        const reader = kept(
          await createAppReader({ registry: registryOf(DEPLOYED), config: { storage } }),
        );
        expect(await reader.deadLetters.list()).toEqual([]);
      } else await expect(read(stores)).rejects.toBeInstanceOf(ConfigurationError);
      expect((await tablesOf(stores)).filter(({ rows }) => rows.length > 0)).toEqual([]);
    });

    it("refuses what a copy restored holds until the app starts on it, and answers its status", async () => {
      const stores = await deployed();
      // What the ledger tells of a forgetting the copy is from before.
      const ledger = await stores.ledger.createForgetLedger({ tenant: "default" });
      await ledger.append([
        {
          personId: MEMBER,
          categories: null,
          eventId: "01990000-0000-7000-8000-000000000001",
          forgottenAt: new Date().toISOString(),
          reason: "requested",
        },
      ]);
      await ledger.close?.();
      const before = await tablesOf(stores);
      const reader = await read(stores);
      await reader.status();
      await expect(reader.exportPersonalData(MEMBER)).rejects.toBeInstanceOf(
        RestoreUnreconciledError,
      );
      await expect(reader.deadLetters.list()).rejects.toThrow(/Start it, then read again/);
      await reader.stop();
      expect(await tablesOf(stores)).toEqual(before);

      await (await start(stores)).stop();
      const settled = await read(stores);
      expect(JSON.stringify(await settled.exportPersonalData(MEMBER))).not.toContain("call me");
    });

    it("reads what is left of a tenant forgotten, before it opened and while it is open", async () => {
      const stores = await deployed();
      let later = 0;
      const clock = { ...systemClock, now: () => new Date(Date.now() + later) };
      const meanwhile = kept(await createAppReader({ ...openingOf(stores, DEPLOYED), clock }));
      expect(await meanwhile.deadLetters.count()).toBe(1);
      const app = await start(stores);
      await app.forgetTenant("default");
      await app.stop();
      const before = await tablesOf(stores);
      const after = await read(stores);
      // Past what an instance waits before it looks again at whether its tenant was forgotten.
      later = 3_600_000;
      for (const reader of [meanwhile, after]) {
        await expect(reader.exportPersonalData(MEMBER)).rejects.toBeInstanceOf(
          TenantForgottenError,
        );
      }
      expect((await after.status()).forgottenTenant).not.toBeNull();
      await after.stop();
      await meanwhile.stop();
      expect(await tablesOf(stores)).toEqual(before);
    });

    it("refuses each write, whatever store takes it", async () => {
      const { storage, ledger, keys } = await deployed();
      const reads = storage.readOnly();
      const stores = await reads.createStorage();
      const now = new Date();
      const at = now.toISOString();
      for (const each of [stores, stores.forgotten()]) {
        for (const write of [
          () => each.checkpointStore.set("x", 1),
          () => each.checkpointStore.compareAndSet("x", 0, 1),
          () => each.eventStore.recordLineage({ kind: "aggregate", names: [] } as never),
          () => each.personalKeys.recordCategories(["x"]),
          () => each.acceptedDeclaration.put({ digest: "x", categories: [] } as never),
          () => each.tenancy.bind({ tenant: "x", store: "", boundAt: at }),
          () => each.fence.set({ state: "frozen", tenant: "x", since: at, token: "t" } as never),
          () => each.transact(async () => undefined),
        ]) {
          await expect(write()).rejects.toBeInstanceOf(ReadOnlyError);
        }
      }
      await stores.close();
      const readLedger = await ledger.readOnly().createForgetLedger({ tenant: "default" });
      await expect(readLedger.raiseMark("x", { value: 1, raisedAt: at })).rejects.toBeInstanceOf(
        ReadOnlyError,
      );
      await readLedger.close?.();
      const readKeys = await keys.readOnly().createTenantKeyStore();
      await expect(readKeys.remove("default", 1)).rejects.toBeInstanceOf(ReadOnlyError);
      await readKeys.close?.();
    });
  });
};
