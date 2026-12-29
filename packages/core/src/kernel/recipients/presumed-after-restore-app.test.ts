import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { createTestKeys } from "../../testing/index.ts";
import type { BoundaApp } from "../app.ts";
import { outside, type StartArgs, start } from "./mailers.test-support.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

type Deploy = Omit<StartArgs, "world" | "adapter" | "personalData">;

// A ledger whose marks and reads fail while it is told to.
const faulty = () => {
  const store = memory();
  const state = { down: false, refuses: (_mark: string): boolean => false };
  const adapter: Adapter = {
    ...store,
    createForgetLedger: async (args) => {
      const ledger = await store.createForgetLedger(args);
      const up = <Call extends (...given: never[]) => Promise<unknown>>(call: Call): Call =>
        (async (...given: Parameters<Call>) => {
          if (state.down) throw new Error("the ledger is down");
          return call(...given);
        }) as unknown as Call;
      const failing: ForgetLedger = {
        ...ledger,
        readMark: up(ledger.readMark),
        readLanded: up(ledger.readLanded),
        raiseMark: async (name, mark) => {
          if (state.refuses(name)) throw new Error("the ledger took no mark");
          await ledger.raiseMark(name, mark);
        },
      };
      return failing;
    },
  };
  return { adapter, state };
};

// A database in a file, copied and put back as a backup tool does, and a ledger apart from it.
const database = (ledger: Adapter = memory()) => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-presumed-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "store.db");
  const world = outside();
  const keys = createTestKeys();
  // Left open by the apps that stopped.
  const opened: { close(): void }[] = [];
  const open = () => {
    const connection = createNodeSqliteAdapter(file);
    opened.push(connection.db);
    return connection;
  };
  const close = (): void => {
    for (const db of opened.splice(0)) db.close();
  };
  cleanups.push(close);
  return {
    world,
    copy: (name: string) => {
      open().db.exec(`VACUUM INTO '${join(directory, name)}'`);
    },
    // With no app open on it.
    restore: (name: string) => {
      close();
      for (const suffix of ["-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
      copyFileSync(join(directory, name), file);
    },
    tenantForgotten: async () => {
      const storage = await open().adapter.createStorage();
      const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 100 });
      return events.find(({ type }) => type === "TenantForgotten")?.payload;
    },
    // With the apps on it still open, as SQLite's own backup writes it.
    restoreUnder: async (name: string) => {
      const source = new DatabaseSync(join(directory, name));
      await backup(source, file);
      source.close();
    },
    start: (deploy: Deploy, kept: { readonly in?: Adapter; readonly formers?: Adapter[] } = {}) =>
      start({
        world,
        adapter: open().adapter,
        personalData: {
          ...keys,
          forgetLedger: { store: kept.in ?? ledger },
          formerForgetLedgers: kept.formers ?? [],
        },
        ...deploy,
      }),
  };
};

type Database = ReturnType<typeof database>;

const visit = async (
  db: Database,
  deploy: Deploy,
  work: (app: BoundaApp) => Promise<unknown> = async () => undefined,
): Promise<void> => {
  const { app } = await db.start(deploy);
  await work(app);
  await app.runUntilIdle();
  await app.stop();
};

// c-1 and c-2 registered before the app has a mailer, c-2 forgotten, and copied then.
const copiedBefore = async (ledger?: Adapter): Promise<Database> => {
  const db = database(ledger);
  const before = await db.start({ mailer: null });
  await before.register("c-1");
  await before.register("c-2");
  await before.app.forget("c-2");
  await before.app.stop();
  db.copy("before.db");
  return db;
};

const holding = async (app: BoundaApp): Promise<unknown> =>
  (await app.recipientsOf("c-1")).map(({ implementation, status }) => [implementation, status]);

const letters = async (app: BoundaApp): Promise<unknown> =>
  (await app.deadLetters.list())
    .map(({ handler, aggregateId }) => `${handler} ${aggregateId}`)
    .sort();

const FIRST_THEN_CHOSEN = [
  ["mailchimp", "presumed"],
  ["brevo", "declared"],
];

describe("a copy from before a port was first declared", () => {
  it("presumes the implementation it was first declared with, whichever is chosen now", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    await visit(db, { mailer: "brevo" });
    db.restore("before.db");
    db.world.told.length = 0;
    const after = await db.start({ mailer: "brevo" });
    expect(await holding(after.app)).toEqual([
      ["mailchimp", "presumed"],
      ["brevo", "declared"],
    ]);
    await after.app.forget("c-1");
    await after.app.runUntilIdle();
    const forgotten = { type: "PersonalDataForgotten", through: "mailchimp", presumed: true };
    expect(db.world.told).toEqual([
      { ...forgotten, person: "c-2" },
      { ...forgotten, person: "c-1" },
    ]);
    await after.app.stop();
  });

  it("presumes none when the port first sent nothing out of the app", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "memory" });
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    const after = await db.start({ mailer: "mailchimp" });
    expect(await holding(after.app)).toEqual([["mailchimp", "declared"]]);
    await after.app.stop();
  });

  it("presumes it still when nothing leaves the app through the one chosen now", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    const after = await db.start({ mailer: "memory" });
    expect(await holding(after.app)).toEqual([["mailchimp", "presumed"]]);
    await after.app.stop();
  });

  it("presumes it under the name its file has now", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    const after = await db.start({ mailer: "brevo", implementations: ["brevo", "mailchimp-eu"] });
    expect(await holding(after.app)).toEqual([
      ["mailchimp-eu", "presumed"],
      ["brevo", "declared"],
    ]);
    await after.app.stop();
  });

  it("files all it is to be told when the app has its file no more", async () => {
    const db = await copiedBefore();
    const deploy = { mailer: "brevo", implementations: ["brevo"] };
    await visit(db, { mailer: "mailchimp" });
    await visit(db, deploy);
    db.restore("before.db");
    await visit(db, deploy, async (app) => {
      await app.forget("c-1");
      await app.runUntilIdle();
      expect(await letters(app)).toEqual([
        "customer.mailer.mailchimp c-1",
        "customer.mailer.mailchimp c-2",
      ]);
    });
  });

  it.each([
    ["told what came before", true],
    ["stopped before it was told", false],
  ])(
    "runs code without the port, and tells it of all that happened meanwhile once the port is back, %s",
    async (_, told) => {
      const db = await copiedBefore();
      const first = await db.start({ mailer: "mailchimp" });
      if (told) await first.app.runUntilIdle();
      await first.app.stop();
      db.restore("before.db");
      await visit(db, { mailer: null }, (app) => app.forget("c-1"));
      db.world.told.length = 0;
      await visit(db, { mailer: "brevo" });
      expect(db.world.told.map(({ person, through }) => [person, through])).toEqual([
        ["c-2", "mailchimp"],
        ["c-1", "mailchimp"],
      ]);
    },
  );

  it("files what it was not told while the port was away, when the port is back without its file", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    await visit(db, { mailer: null }, (app) => app.forget("c-1"));
    await visit(db, { mailer: "brevo", implementations: ["brevo"] }, async (app) => {
      await app.runUntilIdle();
      expect(await letters(app)).toEqual([
        "customer.mailer.mailchimp c-1",
        "customer.mailer.mailchimp c-2",
      ]);
    });
  });

  it("names it in the tenant's forgetting asked of code without the port", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    const { app } = await db.start({ mailer: null });
    await app.forgetTenant("default", { despiteLegalObligations: true });
    expect(await db.tenantForgotten()).toMatchObject({
      recipients: [{ port: "customer.mailer", implementation: "mailchimp", presumed: true }],
    });
    await app.stop();
  });

  it("keeps an instance from before the port at work when the copy is restored under it", async () => {
    const db = await copiedBefore();
    const old = await db.start({ mailer: null });
    await visit(db, { mailer: "mailchimp" });
    await old.app.runUntilIdle();
    await db.restoreUnder("before.db");
    await old.app.restored();
    await old.app.forget("c-1");
    await old.register("c-9");
    await old.app.runUntilIdle();
    await old.app.stop();
  });

  it("presumes it after another copy, from before any event, was restored and started first", async () => {
    const db = database();
    await visit(db, { mailer: null });
    db.copy("empty.db");
    const before = await db.start({ mailer: null });
    await before.register("c-1");
    await before.app.stop();
    db.copy("before.db");
    db.restore("empty.db");
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    await visit(db, { mailer: "brevo" }, async (app) => {
      expect(await holding(app)).toEqual(FIRST_THEN_CHOSEN);
    });
  });

  it.each(["at the start", "under the app"])(
    "presumes it alone when a start on the frozen tenant chose another, and the copy is restored %s before the thaw",
    async (restored) => {
      const db = await copiedBefore();
      await visit(db, { mailer: "mailchimp" }, (app) => app.freezeTenant("default"));
      let running = await db.start({ mailer: "brevo" });
      if (restored === "under the app") {
        await db.restoreUnder("before.db");
      } else {
        await running.app.stop();
        db.restore("before.db");
        running = await db.start({ mailer: "brevo" });
      }
      await running.app.unfreezeTenant("default");
      await running.app.runUntilIdle();
      // Found late, once the thaw wrote what waited for it.
      if (restored === "under the app") await running.app.restored();
      expect(await holding(running.app)).toEqual(FIRST_THEN_CHOSEN);
      await running.app.stop();
    },
  );

  it("presumes it once a tenant frozen since thaws, and lists it before", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" }, (app) => app.freezeTenant("default"));
    db.restore("before.db");
    const expected = [
      ["mailchimp", "presumed"],
      ["brevo", "declared"],
    ];
    const frozen = await db.start({ mailer: "brevo" });
    expect(await holding(frozen.app)).toEqual(expected);
    await frozen.app.unfreezeTenant("default");
    await frozen.app.runUntilIdle();
    expect(await holding(frozen.app)).toEqual(expected);
    await frozen.app.stop();
    // What the thaw recorded, a copy from before then takes as well.
    db.restore("before.db");
    const after = await db.start({ mailer: "brevo" });
    expect(await holding(after.app)).toEqual(expected);
    await after.app.stop();
  });

  it("tells it of the tenant's forgetting", async () => {
    const db = await copiedBefore();
    await visit(db, { mailer: "mailchimp" });
    const last = await db.start({ mailer: "brevo" });
    await last.app.forgetTenant("default", { despiteLegalObligations: true });
    // Stopped before its notices went out.
    await last.app.stop();
    db.restore("before.db");
    db.world.told.length = 0;
    await visit(db, { mailer: "brevo" });
    expect(db.world.told).toEqual([
      {
        type: "TenantForgotten",
        person: "default",
        through: "mailchimp",
        presumed: true,
        persons: [],
      },
    ]);
  });

  it("presumes it from the store the ledger was kept in before, and from the one it moved to from then on", async () => {
    const former = memory();
    const moved = memory();
    const db = await copiedBefore(former);
    await visit(db, { mailer: "mailchimp" });
    const expected = [
      ["mailchimp", "presumed"],
      ["brevo", "declared"],
    ];
    db.restore("before.db");
    const first = await db.start({ mailer: "brevo" }, { in: moved, formers: [former] });
    expect(await holding(first.app)).toEqual(expected);
    await first.app.stop();
    db.restore("before.db");
    const second = await db.start({ mailer: "brevo" }, { in: moved });
    expect(await holding(second.app)).toEqual(expected);
    await second.app.stop();
  });

  it("presumes none while the ledger is down, and it once a start reads it", async () => {
    const { adapter, state } = faulty();
    const db = await copiedBefore(adapter);
    await visit(db, { mailer: "mailchimp" });
    db.restore("before.db");
    state.down = true;
    await expect(db.start({ mailer: "brevo" })).rejects.toThrow(ForgetLedgerUnreconciledError);
    state.down = false;
    const after = await db.start({ mailer: "brevo" });
    expect(await holding(after.app)).toEqual([
      ["mailchimp", "presumed"],
      ["brevo", "declared"],
    ]);
    await after.app.stop();
  });

  it.each([
    ["none of the list", (mark: string) => mark.startsWith("personal-data:recipients")],
    ["part of the list", (mark: string) => mark === "personal-data:recipients"],
  ])(
    "presumes it when the ledger took %s at first, once a later start wrote it",
    async (_, refuses) => {
      const { adapter, state } = faulty();
      const db = await copiedBefore(adapter);
      state.refuses = refuses;
      await visit(db, { mailer: "mailchimp" });
      state.refuses = () => false;
      await visit(db, { mailer: "brevo" });
      db.restore("before.db");
      const after = await db.start({ mailer: "brevo" });
      expect(await holding(after.app)).toEqual([
        ["mailchimp", "presumed"],
        ["brevo", "declared"],
      ]);
      await after.app.stop();
    },
  );
});
