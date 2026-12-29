import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import {
  type DeployArgs,
  type Marks,
  markedLaterWorld,
} from "../../adapter/testing/marked-later.ts";
import { expectForgotten } from "../../testing/index.ts";
import { RESEAL_SWITCH_MS } from "../personal-data/reseal.ts";
import { ON_DISK_TIMEOUT_MS } from "../test-support.ts";
import { SOURCED, sourcedMark } from "./sourced-columns.ts";

const nothing: Marks = { name: "none", referrer: "none" };
const unmarked: Marks = { name: "sealed", referrer: "none" };
const sealed: Marks = { name: "sealed", referrer: "sealed" };

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const world = (file?: string) => {
  const { adapter, db } = createNodeSqliteAdapter(file);
  const { stopAll, ...rest } = markedLaterWorld(adapter);
  stops.push(async () => {
    await stopAll();
    db.close();
  });
  return {
    adapter,
    db,
    ...rest,
    // What the code before left: Ana, and Bo with Ana's name as an event of Ana's gave it.
    leave: async (args: DeployArgs) => {
      const former = await rest.deploy(args);
      await former.register("ana", "nobody");
      await former.register("bo", "nobody");
      await former.refer("bo", "ana");
      await former.work();
      return former;
    },
    row: (subscriber: string): number =>
      Number(
        db.prepare("SELECT position FROM bounda_checkpoints WHERE subscriber = ?").get(subscriber)
          ?.position ?? 0,
      ),
    tables: (): string =>
      JSON.stringify(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bounda_rm_%'",
          )
          .all()
          .map(({ name }) => db.prepare(`SELECT * FROM "${String(name)}"`).all()),
      ),
  };
};

const referrerMark = sourcedMark("people", "referrer");
const copied = { ana: ["ana Example", null], bo: ["bo Example", "ana Example"] };

type World = ReturnType<typeof world>;
type Deployed = Awaited<ReturnType<World["deploy"]>>;

// The copy names Ana, and goes with Ana.
const expectForgets = async ({ adapter }: World, { app, work, people }: Deployed) => {
  await work();
  expect(await people()).toEqual(copied);
  await app.forget("ana");
  await work();
  expect(await people()).toEqual({ bo: ["bo Example", null] });
  await expectForgotten(adapter, "ana", { values: ["ana Example"] });
};

describe("a rebuild before the backfill sealed the events a column marked later copies from", () => {
  it("puts in place a table that is rebuilt again once it did", async () => {
    const here = world();
    await (await here.leave({ marks: nothing })).app.stop();
    const next = await here.deploy({ marks: sealed });
    expect((await next.app.rebuildReadModel("people")).done).toBe(true);
    expect(here.row(referrerMark)).toBeGreaterThan(SOURCED);
    await expect(next.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    await expectForgets(here, next);
    expect(next.rebuilt()).toBe(2);
  });

  it("puts one in place that is rebuilt again though the backfill sealed them once it had read them", async () => {
    const here = world();
    await (await here.leave({ marks: nothing })).app.stop();
    // Walks, and projects nothing of its own.
    const walking = await here.deploy({ marks: sealed, projects: false });
    let walked = false;
    const storage: Adapter = {
      ...here.adapter,
      createStorage: async () => {
        const opened = await here.adapter.createStorage();
        return {
          ...opened,
          eventStore: {
            ...opened.eventStore,
            readAll: async (range) => {
              const read = await opened.eventStore.readAll(range);
              if (!walked) {
                walked = true;
                await walking.work();
              }
              return read;
            },
          },
        };
      },
    };
    expect((await here.rebuild({ marks: sealed, storage })).done).toBe(true);
    expect(walked).toBe(true);
    await walking.app.stop();
    const next = await here.deploy({ marks: sealed });
    await expectForgets(here, next);
    expect(next.rebuilt()).toBe(1);
  });

  it("does not go on after with what it projected before", async () => {
    const here = world();
    await (await here.leave({ marks: nothing })).app.stop();
    const next = await here.deploy({ marks: sealed, batchSize: 1 });
    for (let slices = 0; slices < 2; slices += 1) {
      const slice = await next.app.rebuildReadModel("people", { maxEvents: 1 });
      expect(slice).toMatchObject({ done: false, events: 1, position: slices + 1 });
    }
    await expectForgets(here, next);
    expect(next.rebuilt()).toBe(1);
  });

  it("is told by the database when no app runs it", async () => {
    const here = world();
    await (await here.leave({ marks: nothing })).app.stop();
    expect((await here.rebuild({ marks: sealed })).done).toBe(true);
    expect(here.row(referrerMark)).toBeGreaterThan(SOURCED);
    await expectForgets(here, await here.deploy({ marks: sealed }));
  });

  it("spares the deploy a rebuild when run first and no event is marked anew", async () => {
    const here = world();
    await (await here.leave({ marks: unmarked })).app.stop();
    expect((await here.rebuild({ marks: sealed })).done).toBe(true);
    expect(here.row(referrerMark)).toBe(SOURCED);
    const next = await here.deploy({ marks: sealed });
    expect(await next.people()).toEqual(copied);
    await expectForgets(here, next);
    expect([next.rebuilt(), next.settledInPlace()]).toEqual([0, 0]);
  });

  it("leaves the read model to be rebuilt again after a redaction's", async () => {
    const here = world();
    const former = await here.leave({ marks: nothing });
    await former.register("cy", "nobody");
    await former.work();
    const event = here.db
      .prepare("SELECT id FROM bounda_events WHERE type = 'Registered' AND aggregate_id = 'cy'")
      .get();
    await former.app.stop();
    const next = await here.deploy({ marks: sealed, batchSize: 1 });
    await next.app.redact("cy", {
      events: [
        {
          aggregateType: "customer",
          aggregateId: "cy",
          type: "Registered",
          id: String(event?.id),
          fields: ["name"],
        },
      ],
    } as never);
    await next.work();
    const cy = { cy: [null, null] };
    expect(await next.people()).toEqual({ ...copied, ...cy });
    await next.app.forget("ana");
    await next.work();
    expect(await next.people()).toEqual({ bo: ["bo Example", null], ...cy });
  });
});

describe("an event the previous code writes before its mark, beside the code that marks it", () => {
  it("has the read model rebuilt again when the new code projects it", async () => {
    const here = world();
    const former = await here.deploy({ marks: nothing });
    await former.register("zoe", "nobody");
    await former.refer("zoe", "zoe");
    await former.work();
    const next = await here.deploy({ marks: sealed });
    await next.work();
    expect(next.rebuilt()).toBe(1);
    await former.register("ana", "nobody");
    await former.register("bo", "nobody");
    await former.refer("bo", "ana");
    await next.app.runUntilIdle({ maxPasses: 1 });
    // Served, without what is of someone who holds no key yet.
    expect((await next.people()).bo).toEqual([null, null]);
    await former.app.stop();
    await next.work();
    expect(next.rebuilt()).toBe(2);
    await next.app.forget("ana");
    await next.work();
    expect((await next.people()).bo).toEqual(["bo Example", null]);
    await expectForgotten(here.adapter, "ana", { values: ["ana Example"] });
  });

  it("is refused by the new code alone, though the previous one marks another column", async () => {
    const here = world();
    const former = await here.deploy({
      marks: nothing,
      columns: { name: "sealed", referrer: "none" },
    });
    await former.register("ana", "nobody");
    await former.register("bo", "nobody");
    await former.refer("bo", "ana");
    await former.work();
    const next = await here.deploy({ marks: sealed });
    await former.register("cy", "nobody");
    await next.app.runUntilIdle({ maxPasses: 1 });
    expect(here.row(sourcedMark("people", "name"))).toBe(SOURCED);
    await expect(next.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    expect(Object.keys(await former.people())).toEqual(["ana", "bo", "cy"]);
  });

  it("has it rebuilt again though a rebuild run before the deploy spared it the first", async () => {
    const here = world();
    const former = await here.deploy({ marks: nothing });
    await former.register("zoe", "nobody");
    await former.refer("zoe", "zoe");
    await former.work();
    await here.rebuild({ marks: sealed });
    const next = await here.deploy({ marks: sealed });
    await next.work();
    const rebuilt = next.rebuilt();
    await former.register("ana", "nobody");
    await former.register("bo", "nobody");
    await former.refer("bo", "ana");
    await former.app.stop();
    await next.work();
    expect(next.rebuilt()).toBe(rebuilt + 1);
    await next.app.forget("ana");
    await next.work();
    expect((await next.people()).bo).toEqual(["bo Example", null]);
  });

  it("refuses the read model on neither when the deploy marks the event alone", async () => {
    const here = world();
    const marks = { name: "none", referrer: "none" } as const;
    const former = await here.deploy({ marks, columns: sealed });
    const next = await here.deploy({ marks: sealed });
    await former.register("ana", "nobody");
    await next.app.runUntilIdle({ maxPasses: 1 });
    expect(here.row(referrerMark)).toBe(SOURCED);
    expect(Object.keys(await next.people())).toEqual(["ana"]);
    expect(Object.keys(await former.people())).toEqual(["ana"]);
  });

  it("has it rebuilt again when a rebuild under way projects it", async () => {
    const here = world();
    const former = await here.deploy({ marks: nothing });
    await former.register("ana", "nobody");
    await former.register("bo", "nobody");
    await former.work();
    const next = await here.deploy({ marks: sealed, batchSize: 1 });
    await next.work();
    expect((await next.app.rebuildReadModel("people", { maxEvents: 1 })).done).toBe(false);
    await former.refer("bo", "ana");
    expect((await next.app.rebuildReadModel("people")).done).toBe(true);
    const rebuilt = next.rebuilt();
    await former.app.stop();
    await expectForgets(here, next);
    expect(next.rebuilt()).toBe(rebuilt + 1);
  });
});

describe("a walk that rests short of the head", () => {
  // Events written sealed since its last pass.
  const resting = async (here: World): Promise<void> => {
    const former = await here.leave({ marks: unmarked });
    await former.register("cy", "nobody");
    await former.app.stop();
  };
  const all = { ...copied, cy: ["cy Example", null] };

  it("holds back no rebuild of a column marked alone", async () => {
    const here = world();
    await resting(here);
    const next = await here.deploy({ marks: sealed });
    expect(await next.people()).toMatchObject(copied);
    expect(next.rebuilt()).toBe(1);
  });

  it("does not keep a rebuild run before the deploy from sparing it one", async () => {
    const here = world();
    await resting(here);
    await here.rebuild({ marks: sealed });
    const next = await here.deploy({ marks: sealed });
    await next.work();
    expect(await next.people()).toEqual(all);
    expect(next.rebuilt()).toBe(0);
  });
});

describe("the backfill a column marked later waits for", () => {
  it("is due at once for an event it rests short of", async () => {
    const here = world();
    const former = await here.deploy({ marks: nothing });
    const before = await here.deploy({ marks: sealed, columns: unmarked });
    await before.work();
    await former.register("ana", "nobody");
    await former.app.stop();
    await before.app.stop();
    await here.rebuild({ marks: sealed });
    // Nothing else is due on an instance that starts later, as a Durable Object does for a read.
    const again = await here.deploy({ marks: sealed });
    await expect(again.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    expect(await again.app.nextDueAt()).toEqual(here.clock.now());
    await again.app.runUntilIdle();
    expect(await again.people()).toEqual({ ana: ["ana Example", null] });
  });

  it("is through what was written after a deploy was gone back on, once the same comes again", async () => {
    const here = world();
    const first = await here.deploy({ marks: sealed });
    await first.register("ana", "nobody");
    await first.work();
    await first.app.stop();
    await here.rebuild({ marks: nothing });
    const back = await here.deploy({ marks: nothing });
    await back.register("bo", "nobody");
    await back.refer("bo", "ana");
    await back.work();
    await back.app.stop();
    const again = await here.deploy({ marks: sealed });
    await expect(again.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    await expectForgets(here, again);
  });

  it("does not wait for an event whose upcasts throw", async () => {
    const here = world();
    const former = await here.leave({ marks: nothing, notes: "first" });
    await former.note("bo", "likes tea");
    await former.work();
    await former.app.stop();
    const next = await here.deploy({ marks: sealed, notes: "unread" });
    await next.work();
    expect((await next.app.status()).personalDataBackfill).toMatchObject({ caughtUp: false });
    await expectForgets(here, next);
  });
});

describe("a table settled before its columns had rows of their own", () => {
  it("is rebuilt when a column of it is unmarked, copies more, and is marked again", async () => {
    const here = world();
    const first = await here.deploy({ marks: sealed });
    await first.register("ana", "nobody");
    await first.register("bo", "nobody");
    await first.work();
    await first.app.stop();
    here.db.exec("DELETE FROM bounda_checkpoints WHERE subscriber LIKE 'read-model:sourced:%'");
    const upgraded = await here.deploy({ marks: sealed });
    expect(here.row(referrerMark)).toBe(SOURCED);
    await upgraded.app.stop();
    await here.rebuild({ marks: unmarked });
    const back = await here.deploy({ marks: unmarked });
    await back.refer("bo", "ana");
    await back.work();
    await back.app.stop();
    await expectForgets(here, await here.deploy({ marks: sealed }));
  });
});

describe("a table whose rebuild a column marked later fenced off", () => {
  it("goes when the one in place is settled where it is", async () => {
    const here = world();
    const former = await here.deploy({ marks: unmarked, batchSize: 1 });
    await former.register("ana", "nobody");
    await former.register("bo", "nobody");
    await former.work();
    // Its projection has yet to reach what the rebuild already copied.
    await former.refer("bo", "ana");
    await former.app.rebuildReadModel("people", { maxEvents: 3 });
    await former.app.stop();
    here.db.exec("UPDATE bounda_rm_people SET referrer = NULL");
    expect(here.tables()).toContain('"referrer":"ana Example"');
    const next = await here.deploy({ marks: sealed });
    expect(next.settledInPlace()).toBe(1);
    expect(here.tables()).not.toContain("ana Example");
  });
});

describe("a copy from before a column was marked and the keys changed", () => {
  it(
    "is looked up by a blind index of the key it holds",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "bounda-marked-later-"));
      const here = world(join(directory, "store.db"));
      // After the database is closed: Windows removes no open file.
      stops.push(() => rm(directory, { recursive: true, force: true }));
      const former = await here.deploy({ marks: unmarked, indexed: true });
      await former.register("ana", "nobody");
      await former.work();
      await former.app.stop();
      const copy = join(directory, "copy.db");
      here.db.exec(`VACUUM INTO '${copy}'`);
      const next = await here.deploy({ marks: sealed, indexed: true });
      await next.work();
      await next.app.rotateTenantKey({ reseal: true });
      await next.app.runUntilIdle();
      here.clock.advance(RESEAL_SWITCH_MS);
      await next.work();
      expect(await next.named("ana Example")).toEqual(["ana"]);
      await here.adapter.restore?.({ copy });
      await next.work();
      expect(await next.named("ana Example")).toEqual(["ana"]);
    },
    ON_DISK_TIMEOUT_MS,
  );
});
