import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { PROCESSING_RESTRICTED_EVENT } from "../../modules/bounda-events.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { createEphemeralKeys } from "./ephemeral-keys.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(START.getTime() + hours * HOUR);

const registry = stamped({ aggregates: {}, readModels: {} } as unknown as Registry);

type Copy = ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;

// The Bounda tables as they are now, and putting them back while the app runs: what restoring a
// backup in place does to the instances still connected.
const copyOf = (db: DatabaseSync): Copy =>
  new Map(
    (
      db
        .prepare(
          `SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`,
        )
        .all() as { name: string }[]
    ).map(({ name }) => [
      name,
      db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, SQLInputValue>[],
    ]),
  );

const restore = (db: DatabaseSync, copy: Copy): void => {
  db.exec("BEGIN IMMEDIATE");
  for (const table of copy.keys()) db.exec(`DELETE FROM "${table}"`);
  for (const [table, rows] of copy) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT OR IGNORE INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  db.exec("COMMIT");
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

const keys = createEphemeralKeys();

const start = async (
  storage: Adapter,
  forgetLedger: ForgetLedgerSource,
  formerForgetLedgers: readonly ForgetLedgerSource[],
  now: Date,
): Promise<{ readonly app: BoundaApp<Registry>; readonly clock: FixedClock }> => {
  starts += 1;
  const clock = createFixedClock(now);
  const app = await createApp<Registry>({
    registry,
    config: {
      storage,
      runtime: {
        personalData: {
          keyWrapper: keys.keyWrapper,
          tenantKeys: keys.tenantKeys,
          forgetLedger: { store: forgetLedger },
          ...(formerForgetLedgers.length === 0 ? {} : { formerForgetLedgers }),
        },
      },
    },
    env: {},
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, clock };
};

describe("a lift come due on a copy restored while a former store does not answer", () => {
  // The copy holds r0 (legal-claims, the person as a whole), r1 (accuracy-contested) and a1, r1's
  // lift announced. On the database that went on, A announced r0's lift, then the ledger moved to
  // another store, where it holds R (legal-claims, `default`) only as it was asked: R's commit
  // called A off, and the database that held it was lost.
  it("waits for the store, unrestrict rejecting meanwhile, and commits A before R, which keeps r0 restricted at A's time", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const former = memory();
    const inForce = memory();
    let down = false;
    const failing = async <T>(read: () => Promise<T>): Promise<T> => {
      if (down) throw new Error("the former store is down");
      return read();
    };
    const flaky = defineForgetLedger(async ({ tenant }) => {
      const inner = await former.createForgetLedger({ tenant });
      return {
        ...inner,
        read: (args) => failing(() => inner.read(args)),
        readLanded: (args) => failing(() => inner.readLanded(args)),
      };
    });

    const before = await start(adapter, flaky, [], at(0));
    await before.app.restrict("c-1", { ground: "accuracy-contested" });
    await before.app.unrestrict("c-1", { ground: "accuracy-contested", notice: "2d" });
    await before.app.restrict("c-1", { ground: "legal-claims" });
    await before.app.runUntilIdle();
    const copy = copyOf(db);
    before.clock.advance(HOUR);
    await before.app.unrestrict("c-1", { ground: "legal-claims", notice: "7d" });
    await before.app.runUntilIdle();
    await before.app.stop();

    const { app, clock } = await start(adapter, inForce, [flaky], at(2));
    const asked: ForgetLedgerEntry = {
      personId: "c-1",
      categories: null,
      eventId: "r",
      forgottenAt: at(1.5).toISOString(),
      reason: "requested",
      committed: false,
      restriction: {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: ["default"],
          callsOff: [],
          restrictions: [
            { ground: "legal-claims", categories: ["default"], since: at(1.5).toISOString() },
          ],
        },
      },
    };
    await (await inForce.createForgetLedger({ tenant: DEFAULT_TENANT })).append([asked]);
    const { persons, eventStore } = await adapter.createStorage();
    const standing = async () =>
      (await persons.restrictions("c-1")).map(({ ground, category }) => [ground, category]).sort();

    down = true;
    restore(db, copy);
    clock.set(at(48));
    await app.runUntilIdle();
    await expect(
      app.unrestrict("c-1", { ground: "accuracy-contested", notice: "given" }),
    ).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    expect(
      await eventStore.readOne({ aggregateType: "bounda", aggregateId: "c-1", eventId: "r" }),
    ).toBeNull();
    expect(await standing()).toEqual([
      ["accuracy-contested", null],
      ["legal-claims", null],
    ]);

    down = false;
    clock.set(at(49));
    await app.runUntilIdle();
    expect(
      await eventStore.readOne({ aggregateType: "bounda", aggregateId: "c-1", eventId: "r" }),
    ).toMatchObject({ payload: { callsOff: [expect.any(String)] } });
    expect(await standing()).toEqual([
      ["legal-claims", null],
      ["legal-claims", "default"],
    ]);

    clock.set(at(1 + 7 * 24 + 1));
    await app.runUntilIdle();
    expect(await standing()).toEqual([
      ["legal-claims", null],
      ["legal-claims", "default"],
    ]);
  });
});
