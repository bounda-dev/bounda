import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answersOf, READ_MODELS } from "./answers.ts";
import { type PlannedEvent, planHistory } from "./dataset.ts";
import { measure } from "./measure.ts";
import { seed } from "./seed.ts";
import { configOf, createMasterKey, envOf, type Target } from "./target.ts";

const EVENTS = 400;

describe("planHistory", () => {
  it("gives the same events each time, as many as asked for", () => {
    const first = [...planHistory(EVENTS)];
    expect(first).toHaveLength(EVENTS);
    expect([...planHistory(EVENTS)]).toEqual(first);
  });

  it("places an order before anything else happens to it, and holds every type", () => {
    const history = [...planHistory(20_000)];
    const firsts = new Map<string, PlannedEvent>();
    for (const event of history) {
      if (event.aggregateType === "order" && !firsts.has(event.aggregateId)) {
        firsts.set(event.aggregateId, event);
      }
    }
    expect(new Set([...firsts.values()].map(({ type }) => type))).toEqual(new Set(["OrderPlaced"]));
    expect(new Set(history.map(({ type }) => type)).size).toBe(10);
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
      await seed({ config, env, events: EVENTS });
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
