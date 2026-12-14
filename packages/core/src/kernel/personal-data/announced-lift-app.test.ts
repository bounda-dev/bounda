import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import { PROCESSING_RESTRICTION_LIFTED_EVENT } from "../../modules/bounda-events.ts";
import { createTestApp } from "../../testing/index.ts";
import { createRecordingLogger, orderRegistry } from "../test-support.ts";

const DAY = 86_400_000;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

describe.each<readonly [string, () => Adapter]>([
  ["memory", () => memory()],
  ["SQLite", () => createNodeSqliteAdapter().adapter],
])("an announced lift run to its time on %s", (_, adapterOf) => {
  it("lifts the restriction and settles its entry with no warning", async () => {
    const adapter = adapterOf();
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock } = await createTestApp({
      registry: orderRegistry,
      adapter,
      logger,
      ports: { order: { notifier: "silent" } },
    });
    stops.push(() => app.stop());
    await app.restrict("c-1", { ground: "legal-claims" });
    await app.unrestrict("c-1", { ground: "legal-claims", notice: "1d" });
    clock.advance(DAY);
    await app.runUntilIdle();
    const storage = await adapter.createStorage();
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
    expect(
      (await storage.eventStore.load({ aggregateType: "bounda", aggregateId: "c-1" })).events.map(
        ({ type }) => type,
      ),
    ).toContain(PROCESSING_RESTRICTION_LIFTED_EVENT);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(entries.filter(({ level }) => level === "warn" || level === "error")).toEqual([]);
  });
});
