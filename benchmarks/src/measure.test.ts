import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answersOf, READ_MODELS } from "./answers.ts";
import { planHistory, type Step, streamOf } from "./dataset.ts";
import { measure } from "./measure.ts";
import { seed } from "./seed.ts";
import { configOf, createMasterKey, envOf, type Target } from "./target.ts";

const EVENTS = 400;

describe("planHistory", () => {
  it("gives the same commands each time, as many as asked for", () => {
    const first = [...planHistory(EVENTS)];
    expect(first).toHaveLength(EVENTS);
    expect([...planHistory(EVENTS)]).toEqual(first);
  });

  it("places an order before anything else happens to it, and holds every command", () => {
    const history = [...planHistory(20_000)];
    const firsts = new Map<string, Step>();
    for (const step of history) {
      if (!firsts.has(streamOf(step))) firsts.set(streamOf(step), step);
    }
    const opened = [...firsts.values()].filter(({ payload }) => "orderId" in payload);
    expect(new Set(opened.map(({ command }) => command))).toEqual(new Set(["placeOrder"]));
    expect(new Set(history.map(({ command }) => command)).size).toBe(10);
  });
});

describe("measure", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it.each(["memory", "sqlite"] as const)(
    "times a rebuild of every read model on %s, twice, and checks what it holds",
    async (adapter) => {
      dir = await mkdtemp(join(tmpdir(), "bounda-benchmark-"));
      const target: Target = { adapter, dir, masterKey: createMasterKey() };
      const config = configOf(target);
      const env = envOf(target);
      const answers = answersOf(planHistory(EVENTS));
      await seed({ config, env, events: EVENTS, concurrency: 4 });
      for (const readModel of [...READ_MODELS, ...READ_MODELS]) {
        expect(await measure({ config, env, readModel, events: EVENTS, answers })).toBeGreaterThan(
          0,
        );
      }
      const wrong = { ...answers, returns: { rows: -1 } };
      await expect(
        measure({ config, env, readModel: "returns", events: EVENTS, answers: wrong }),
      ).rejects.toThrow("after its rebuild");
    },
    30_000,
  );
});
