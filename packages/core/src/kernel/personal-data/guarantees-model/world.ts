import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Adapter } from "../../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../../contracts/clock.ts";
import { ProcessingRestrictedError, ReadModelRestoringError } from "../../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../../contracts/ids.ts";
import type { Logger } from "../../../contracts/logger.ts";
import { memory } from "../../../memory/index.ts";
import type { Registry } from "../../../modules/registry.ts";
import { type BoundaApp, createApp } from "../../app.ts";
import { askedUnder } from "../../test-support.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "../backfill.ts";
import { createEphemeralKeys } from "../ephemeral-keys.ts";
import { HELD_RECHECK_MS } from "../held-text.ts";
import type { Searched } from "./expected.ts";
import { type Declaration, lawsLeft, registryOf } from "./registry.ts";
import type { Basis, Person, ReadModel, Step, Value, Written } from "./state.ts";

// The app the model is checked against: what a step does to it, and what each way of reading it
// answers.

export const ADAPTERS = ["memory", "sqlite"] as const;

export type AdapterName = (typeof ADAPTERS)[number];

export const START = Date.parse("2026-03-01T00:00:00.000Z");

// Less than what a restriction holds is read again after, which falls due for as long as it holds.
export const MOMENT_MS = HELD_RECHECK_MS / 2;

const MAX_ROUNDS = 50;

export interface Copy {
  readonly schema: readonly string[];
  readonly rows: ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;
}

// What a backup tool copies of the database: every table, and the counter behind the positions.
export const copyOf = (db: DatabaseSync): Copy => {
  const objects = db
    .prepare(`SELECT "type", "name", "sql" FROM sqlite_master WHERE "sql" IS NOT NULL`)
    .all() as unknown as readonly { type: string; name: string; sql: string }[];
  const own = objects.filter(({ name }) => !name.startsWith("sqlite_"));
  const tables = objects.filter(({ type }) => type === "table").map(({ name }) => name);
  return {
    // Tables before the indexes on them.
    schema: [
      ...own.filter(({ type }) => type === "table"),
      ...own.filter(({ type }) => type !== "table"),
    ].map(({ sql }) => sql),
    rows: new Map(
      tables.map((name) => [
        name,
        db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, SQLInputValue>[],
      ]),
    ),
  };
};

export const restoredFrom = ({ schema, rows }: Copy) => {
  const { adapter, db } = createNodeSqliteAdapter();
  for (const sql of schema) db.exec(sql);
  for (const [table, kept] of rows) {
    db.exec(`DELETE FROM "${table}"`);
    for (const row of kept) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  return { adapter, db };
};

type Call = (payload?: unknown, options?: unknown) => Promise<unknown>;

export interface World {
  now(): number;
  /**
   * Takes a step, and says which event it wrote; `refused` for a write the app refuses as its
   * person's data is restricted.
   */
  take(
    step: Step,
    texts: Written["texts"],
    redacted: Value | null,
    // How long a step that waits does.
    wait: number,
  ): Promise<{ readonly refused: boolean; readonly event: string }>;
  /**
   * Since when the app says that work is due that running it never does; `null` for none.
   */
  stuck(): string | null;
  /**
   * Without the rows of `mirrors`, where the person's hold what is someone else's.
   */
  exported(person: string): Promise<unknown>;
  rows(readModel: ReadModel, basis: Basis): Promise<readonly Readonly<Record<string, unknown>>[]>;
  /**
   * The entries a search by a value finds.
   */
  search(by: Searched, text: string, basis: Basis): Promise<readonly unknown[]>;
  /**
   * The state a command is given, or `null` when it is refused.
   */
  state(person: string): Promise<unknown>;
  /**
   * The states the process was handed in the last step.
   */
  stepped(): readonly unknown[];
  letters(): Promise<readonly unknown[]>;
  /**
   * The subscribers whose last run failed, each with why; `null` while a restriction withholds it.
   */
  failures(): Promise<readonly { readonly subscriber: string; readonly why: string | null }[]>;
  /**
   * When the app says it has work next, `null` for never.
   */
  nextDueAt(): Promise<number | null>;
  /**
   * When the app says the next retention of each category ends.
   */
  ends(): Promise<ReadonlyMap<string, number>>;
  rebuild(readModel: ReadModel): Promise<void>;
  /**
   * Everything the database holds, as stored.
   */
  stored(): Promise<unknown>;
  close(): Promise<void>;
}

export const createWorld = async (
  name: AdapterName,
  declaration: Declaration,
  logger: Logger,
): Promise<World> => {
  const clock = createFixedClock(new Date(START));
  const still = clock.now;
  // Time passes while the app works, as it does outside a test.
  clock.now = () => {
    clock.advance(1);
    return still();
  };
  const keys = createEphemeralKeys();
  // Outside the database, as a restore does not take it back.
  const ledger = memory();
  const sqlite = name === "sqlite" ? createNodeSqliteAdapter() : null;
  let adapter: Adapter = sqlite?.adapter ?? memory();
  let db = sqlite?.db ?? null;
  let copy: Copy | null = null;
  let declared = declaration;
  let heard: unknown = null;
  let stepped: readonly unknown[] = [];
  let starts = 0;
  const start = (): Promise<BoundaApp<Registry>> => {
    starts += 1;
    return createApp({
      registry: registryOf(
        declared,
        (state) => {
          heard = state;
        },
        (state) => {
          stepped = [...stepped, state];
        },
      ),
      config: {
        storage: adapter,
        runtime: {
          personalData: {
            // This repository's own types are under the GDPR alone.
            laws: (() => (declared.left === null ? undefined : lawsLeft(declared))) as never,
            keyWrapper: keys.keyWrapper,
            tenantKeys: keys.tenantKeys,
            ...(declared.idle === null ? {} : { retention: declared.idle }),
            forgetLedger: { store: ledger },
          },
          policies: { retry: { strategy: "none" } },
          overrides: { customer: { snapshot: { every: 2 } } },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `start-${starts}` }),
      clock,
      logger,
    });
  };
  let app = await start();
  const firstTaxIds = new Map<Person, string>();
  let stuckAt: string | null = null;

  const command = async (
    which: string,
    payload: Readonly<Record<string, unknown>>,
    options?: object,
  ) => {
    const call = (app.commands as unknown as Record<string, Call>)[which] as Call;
    try {
      const { eventIds } = (await call(payload, options)) as {
        readonly eventIds?: readonly string[];
      };
      return { refused: false, event: eventIds?.[0] ?? "" };
    } catch (error) {
      if (error instanceof ProcessingRestrictedError) return { refused: true, event: "" };
      throw error;
    }
  };
  const query = (which: string, payload: unknown, basis: Basis): Promise<readonly never[]> => {
    const call = (app.queries as unknown as Record<string, Call>)[which] as Call;
    return call(payload, basis === null ? {} : { includeRestricted: basis }) as never;
  };
  const restart = async (change: () => void): Promise<void> => {
    await app.stop();
    change();
    app = await start();
  };

  const none = { refused: false, event: "" };
  const taking: World["take"] = async (step, texts, redacted, wait) => {
    switch (step.do) {
      case "register":
      case "invoice":
      case "file": {
        if (texts.taxId !== undefined && !firstTaxIds.has(step.who)) {
          firstTaxIds.set(step.who, texts.taxId);
        }
        return command(step.do, { customerId: step.who, ...texts });
      }
      // Says the person's first tax id in capitals: the app takes it for the same text, which is
      // nobody's there and gives nothing again, and no check for a value of the person's.
      case "visit": {
        const said = firstTaxIds.get(step.who)?.toUpperCase() ?? "";
        return command("visit", { customerId: step.who, said });
      }
      case "remind":
      case "greet":
        return command(step.do, { customerId: step.who, ...texts }, { delay: "12h" });
      case "forget":
        await app.forget(step.who, {
          ...(step.only === null ? {} : { categories: step.only as never }),
          ...(step.objection ? { objection: true } : {}),
        });
        return none;
      case "restrict":
        await app.restrict(
          step.who,
          (step.only === null
            ? { ground: "legal-claims" }
            : { ground: "accuracy-contested", categories: [step.only] }) as never,
        );
        return none;
      case "lift":
        await app.unrestrict(step.who, { notice: "given" });
        return none;
      case "redact": {
        if (redacted === null) throw new Error("No value to redact was named");
        const { person: aggregateId, event: id, type, field } = redacted;
        await app.redact(step.who, {
          events: [{ aggregateType: "customer", aggregateId, id, type, fields: [field] } as never],
        });
        return none;
      }
      case "rebuild":
        await app.rebuildReadModel(step.readModel);
        return none;
      case "deploy":
        if (step.over !== undefined) {
          const address = step.over;
          await restart(() => {
            declared = { ...declared, address };
          });
        }
        await restart(() => {
          declared = { ...declared, ...step.change };
        });
        return none;
      case "accept":
        await app.acceptPersonalDataChanges();
        return none;
      case "wait":
      case "near":
        clock.advance(wait);
        return none;
      case "backUp":
        copy = copyOf(db as DatabaseSync);
        return none;
      case "restore":
        await restart(() => {
          db?.close();
          const restored = restoredFrom(copy as Copy);
          adapter = restored.adapter;
          db = restored.db;
        });
        return none;
    }
  };

  // Runs what falls due, and what waits for a moment after: the retention leaves for half a minute
  // whom it has just forgotten something of.
  const idle = async (): Promise<void> => {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      await app.runUntilIdle();
      const due = (await app.nextDueAt())?.getTime() ?? Number.POSITIVE_INFINITY;
      const wait = due - still().getTime();
      if (wait > MOMENT_MS) return;
      clock.advance(Math.max(wait, 0) + 1);
    }
    stuckAt = (await app.nextDueAt())?.toISOString() ?? null;
  };

  // Several read models to rebuild for what the backfill sealed are rebuilt one at a time, and a
  // read of one whose turn has not come is refused until then, so whoever reads tries again.
  const served = async (): Promise<void> => {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      try {
        await app.exportPersonalData("ana", askedUnder(...lawsLeft(declared)));
        return;
      } catch (error) {
        if (!(error instanceof ReadModelRestoringError)) throw error;
        await idle();
      }
    }
  };

  // The backfill rests between two walks, so what a step leaves it to move waits for the next.
  const settle = async (step: Step): Promise<void> => {
    await idle();
    if (step.do !== "deploy" && step.do !== "accept" && step.do !== "restore") return;
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await idle();
    await served();
  };

  await idle();
  return {
    stuck: () => stuckAt,
    now: () => still().getTime(),
    take: async (step, texts, redacted, wait) => {
      stepped = [];
      const taken = await taking(step, texts, redacted, wait);
      await settle(step);
      return taken;
    },
    exported: async (person) => {
      const exported = await app.exportPersonalData(person, askedUnder(...lawsLeft(declared)));
      return { ...exported, readModels: { ...exported.readModels, mirrors: [] } };
    },
    rows: (readModel, basis) => query(readModel, undefined, basis),
    search: (by, text, basis) =>
      query(by === "email" ? "entriesByEmail" : "entriesByTaxId", { [by]: text }, basis),
    state: async (person) => {
      heard = null;
      await command("peek", { customerId: person });
      return heard;
    },
    stepped: () => stepped,
    letters: () => app.deadLetters.list(),
    failures: async () =>
      (await app.subscriberFailures.list()).map(({ subscriber, errorMessage }) => ({
        subscriber,
        why: errorMessage,
      })),
    nextDueAt: async () => (await app.nextDueAt())?.getTime() ?? null,
    ends: async () => {
      const { retention } = await app.status();
      if (retention === null) return new Map();
      if (!("categories" in retention)) throw new Error("The retention could not be read");
      return new Map(
        retention.categories.flatMap(({ category, nextDueAt }) =>
          nextDueAt === null ? [] : [[category, Date.parse(nextDueAt)]],
        ),
      );
    },
    rebuild: async (readModel) => {
      await app.rebuildReadModel(readModel);
    },
    stored: () => adapter.inspect(),
    close: async () => {
      await app.stop();
      db?.close();
    },
  };
};
