import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, ReadModelStorage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import {
  type DeployArgs,
  type Marks,
  markedLaterWorld,
} from "../../adapter/testing/marked-later.ts";
import { expectForgotten } from "../../testing/index.ts";
import { ON_DISK_TIMEOUT_MS } from "../test-support.ts";
import { SOURCED, sourcedMark } from "./sourced-columns.ts";

const unmarked: Marks = { name: "sealed", referrer: "none" };
const sealed: Marks = { name: "sealed", referrer: "sealed" };
const clear: Marks = { name: "sealed", referrer: "clear" };
const without: Marks = { name: "sealed", referrer: null };
const nothing: Marks = { name: "none", referrer: "none" };

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const world = () => {
  const { adapter, db } = createNodeSqliteAdapter();
  const { deploy, stopAll } = markedLaterWorld(adapter);
  stops.push(stopAll);
  return {
    db,
    adapter,
    deploy,
    // What the code before left: Ana, and Bo whom Ana referred.
    leave: async (args: DeployArgs, ...persons: readonly string[]) => {
      const former = await deploy(args);
      for (const person of ["ana", "bo", ...persons]) await former.register(person);
      await former.work();
      return former;
    },
    row: (subscriber: string): number =>
      Number(
        db.prepare("SELECT position FROM bounda_checkpoints WHERE subscriber = ?").get(subscriber)
          ?.position ?? 0,
      ),
    stored: (): string => JSON.stringify(db.prepare("SELECT * FROM bounda_rm_people").all()),
  };
};

const referrerMark = sourcedMark("people", "referrer");
const named = { ana: ["ana Example", null], bo: ["bo Example", "ana Example"] };

describe("a column marked personal later", () => {
  it("has its read model rebuilt once, whatever starts on it later", async () => {
    const { leave, deploy, row } = world();
    await (await leave({ marks: unmarked })).app.stop();
    const first = await deploy({ marks: sealed });
    expect(row(referrerMark)).toBeGreaterThan(SOURCED);
    expect(first.settledInPlace()).toBe(0);
    await first.work();
    expect(await first.people()).toEqual(named);
    expect(first.rebuilt()).toBe(1);
    expect(row(referrerMark)).toBe(SOURCED);
    await first.app.stop();
    const next = await deploy({ marks: sealed });
    await next.work();
    expect(await next.people()).toEqual(named);
    expect([next.rebuilt(), next.settledInPlace()]).toEqual([0, 0]);
  });

  it("serves nothing until the rebuild is done, which goes on where a process that died left it", async () => {
    const { leave, deploy } = world();
    const persons = Array.from({ length: 40 }, (_, index) => `p-${10 + index}`);
    await (await leave({ marks: unmarked }, ...persons)).app.stop();
    const first = await deploy({ marks: sealed, batchSize: 1 });
    await expect(first.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    await expect(first.app.exportPersonalData("bo")).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
    });
    await first.app.stop();
    expect(first.rebuilt()).toBe(0);
    const next = await deploy({ marks: sealed, batchSize: 1 });
    await next.work();
    expect(Object.keys(await next.people())).toHaveLength(42);
    expect(next.rebuilt()).toBe(1);
  });

  it("is rebuilt once by several instances that start at once", async () => {
    const { leave, deploy } = world();
    await (await leave({ marks: unmarked })).app.stop();
    const all = await Promise.all([1, 2, 3].map(() => deploy({ marks: sealed })));
    await Promise.all(all.map(({ work }) => work()));
    for (const { people } of all) expect(await people()).toEqual(named);
    expect(all.reduce((sum, { rebuilt }) => sum + rebuilt(), 0)).toBe(1);
  });

  it("waits, refusing its reads, for the backfill of an event marked by the same deploy", async () => {
    const { leave, deploy } = world();
    await (await leave({ marks: nothing })).app.stop();
    const marked = await deploy({ marks: sealed });
    await expect(marked.people()).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    expect(marked.rebuilt()).toBe(0);
    await marked.work();
    expect(marked.rebuilt()).toBe(1);
    expect(await marked.people()).toEqual(named);
  });

  it("serves a frozen tenant without what the column held, and rebuilds once it is unfrozen", async () => {
    const { leave, deploy } = world();
    const former = await leave({ marks: unmarked });
    await former.app.freezeTenant("default");
    await former.app.stop();
    const next = await deploy({ marks: sealed });
    expect(await next.people()).toEqual({ ...named, bo: ["bo Example", null] });
    await next.app.unfreezeTenant("default");
    await next.work();
    expect(next.rebuilt()).toBe(1);
    expect(await next.people()).toEqual(named);
  });

  it.each<[string, Marks]>([
    ["a personal column the view did not have", without],
    ["one that held no value", unmarked],
  ])("rebuilds nothing for %s", async (_, marks) => {
    const { deploy } = world();
    const former = await deploy({ marks });
    await former.register("ana", "nobody");
    await former.work();
    await former.app.stop();
    const next = await deploy({ marks: sealed });
    await next.work();
    expect(await next.people()).toEqual({ ana: ["ana Example", null] });
    expect([next.rebuilt(), next.settledInPlace()]).toEqual([0, 1]);
  });

  it("seals where they are the rows the app writes itself, which no rebuild would bring back", async () => {
    const { db, deploy } = world();
    const former = await deploy({ marks: unmarked, projects: false });
    await former.register("bo");
    await former.work();
    await former.app.stop();
    db.exec("INSERT INTO bounda_rm_people (customer_id, referrer) VALUES ('bo', 'someone')");
    const next = await deploy({ marks: sealed, projects: false });
    await next.work();
    expect(await next.people()).toEqual({ bo: [null, "someone"] });
    expect([next.rebuilt(), next.settledInPlace()]).toEqual([0, 1]);
  });

  it("goes on settling where a process that died left it", async () => {
    const { adapter, deploy, leave, row, stored } = world();
    await (await leave({ marks: { name: "sealed", referrer: "clear" } })).app.stop();
    let left = 1;
    const dying: Adapter = {
      ...adapter,
      createReadModel: async <Row extends object>(
        args: Parameters<Adapter["createReadModel"]>[0],
      ) => {
        const storage = await adapter.createReadModel<Row>(args);
        return {
          ...storage,
          transact: async (transaction) => {
            if (left === 0) throw new Error("killed");
            left -= 1;
            return storage.transact(transaction);
          },
        } satisfies ReadModelStorage<Row>;
      },
    };
    await expect(deploy({ marks: sealed, storage: dying })).rejects.toThrow("killed");
    expect(stored()).toContain("ana Example");
    const next = await deploy({ marks: sealed });
    expect(next.settledInPlace()).toBe(1);
    expect(stored()).not.toContain("ana Example");
    expect(row(referrerMark)).toBe(SOURCED);
    expect(await next.people()).toEqual(named);
  });
});

describe("a copy from before a column was marked", () => {
  it(
    "shows nobody forgotten since, restored under the code that marks it",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "bounda-marked-later-"));
      const { adapter, db } = createNodeSqliteAdapter(join(directory, "store.db"));
      const { deploy, stopAll } = markedLaterWorld(adapter);
      stops.push(async () => {
        await stopAll();
        db.close();
        await rm(directory, { recursive: true, force: true });
      });
      const former = await deploy({ marks: unmarked });
      for (const person of ["ana", "bo"]) await former.register(person);
      await former.work();
      await former.app.stop();
      const copy = join(directory, "copy.db");
      db.exec(`VACUUM INTO '${copy}'`);
      const next = await deploy({ marks: sealed });
      await next.work();
      await next.app.forget("ana");
      await next.work();
      await adapter.restore?.({ copy });
      const met = await next.people().catch(() => null);
      expect(JSON.stringify(met)).not.toContain("ana Example");
      await next.work();
      expect(await next.people()).toEqual({ bo: ["bo Example", null] });
      await expectForgotten(adapter, "ana", { values: ["ana Example"] });
    },
    ON_DISK_TIMEOUT_MS,
  );
});

describe("code that does not mark a column, beside code that does", () => {
  it.each([
    ["sealed", sealed],
    ["in the clear", clear],
  ])(
    "has the read model rebuilt again for what it projects after the rebuild (%s)",
    async (_, marks) => {
      const { adapter, leave, deploy } = world();
      const former = await leave({ marks: unmarked });
      const next = await deploy({ marks });
      await next.work();
      expect(next.rebuilt()).toBe(1);
      // Over a row that said whom it was of, and into a new one.
      await former.register("bo", "bo");
      await former.register("cy");
      await former.app.runUntilIdle();
      await former.app.stop();
      await next.work();
      expect(next.rebuilt()).toBe(2);
      await next.app.forget("bo");
      await next.app.forget("ana");
      await next.work();
      expect(await next.people()).toEqual({ cy: ["cy Example", null] });
      for (const person of ["ana", "bo"]) {
        await expectForgotten(adapter, person, { values: [`${person} Example`] });
      }
    },
  );

  it.each([
    ["does not mark", unmarked],
    ["does not have", without],
  ])(
    "has it rebuilt again for a forgetting it projects, which did not reach a column it %s",
    async (_, marks) => {
      const { adapter, leave, deploy } = world();
      const former = await leave({ marks });
      const next = await deploy({ marks: clear });
      await next.app.rebuildReadModel("people");
      expect((await next.people()).bo).toEqual(["bo Example", "ana Example"]);
      await next.app.forget("ana");
      await former.app.runUntilIdle();
      await former.app.stop();
      await next.work();
      expect((await next.people()).bo).toEqual(["bo Example", null]);
      await expectForgotten(adapter, "ana", { values: ["ana Example"] });
    },
  );

  it("rebuilds nothing for what it projects into a table with a column it does not have", async () => {
    const { leave, deploy } = world();
    const former = await leave({ marks: without });
    const next = await deploy({ marks: sealed });
    await former.register("cy");
    await former.app.runUntilIdle();
    await next.work();
    expect(Object.keys(await next.people())).toEqual(["ana", "bo", "cy"]);
    expect(next.rebuilt()).toBe(0);
  });

  it("has it rebuilt again when it puts in place a table of its own", async () => {
    const { leave, deploy, row } = world();
    const former = await leave({ marks: unmarked });
    const next = await deploy({ marks: sealed });
    await next.work();
    await former.app.rebuildReadModel("people");
    expect(row(referrerMark)).toBeGreaterThan(SOURCED);
    // It serves what it does not mark, and rebuilds nothing.
    await former.app.runUntilIdle();
    expect(await former.people()).toEqual(named);
    expect(former.rebuilt()).toBe(1);
    await former.app.stop();
    await next.work();
    expect(row(referrerMark)).toBe(SOURCED);
    expect(await next.people()).toEqual(named);
  });

  it("puts in place no table it was filling when the code that marks the column started", async () => {
    const { leave, deploy, row } = world();
    const persons = Array.from({ length: 5 }, (_, index) => `p-${index}`);
    const former = await leave({ marks: unmarked, batchSize: 1 }, ...persons);
    const paused = await former.app.rebuildReadModel("people", { maxEvents: 2 });
    expect(paused.done).toBe(false);
    const next = await deploy({ marks: sealed });
    await next.work();
    expect(row(referrerMark)).toBe(SOURCED);
    expect((await former.app.rebuildReadModel("people")).done).toBe(true);
    expect(row(referrerMark)).toBeGreaterThan(SOURCED);
  });
});
