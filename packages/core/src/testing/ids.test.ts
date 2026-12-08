import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import {
  pendingEvent,
  testCommand,
  testContext,
  testDeadLetter,
  testMetadata,
} from "../adapter/testing/fixtures.ts";
import { orderRegistry } from "../kernel/test-support.ts";
import { memory } from "../memory/index.ts";
import { testIdsOf } from "./ids.ts";
import { createTestApp, createTestKeys } from "./index.ts";

const ports = { order: { notifier: "silent" } } as const;

const AT = new Date("2026-01-01T00:00:00.000Z");

describe("the ids of a test app", () => {
  it("start at id-1 over an empty store", async () => {
    const { app, ids } = await createTestApp({ registry: orderRegistry, ports });
    expect(ids.next()).toBe("id-1");
    await app.stop();
  });

  it("continue past the highest id-<n> the store holds, in its events, scheduled commands or dead letters", async () => {
    const holding = async (store: (adapter: ReturnType<typeof memory>) => Promise<void>) => {
      const adapter = memory();
      await store(adapter);
      const ids = testIdsOf(adapter);
      await ids.continueAfter(await adapter.createStorage());
      return ids.next();
    };
    const event = (id: string, metadata = testMetadata) => ({
      ...pendingEvent({ aggregateId: "o-1", version: 1, id }),
      metadata,
    });
    expect(
      await holding(async (adapter) => {
        await (await adapter.createStorage()).eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [
            event("id-3", { ...testMetadata, correlationId: "id-9", causationId: "id-10x" }),
          ],
        });
      }),
    ).toBe("id-10");
    expect(
      await holding(async (adapter) => {
        await (await adapter.createStorage()).scheduler.schedule({
          dedupeKey: "id-12",
          command: testCommand("o-1"),
          executeAt: AT,
          scheduledAt: AT,
          context: testContext,
        });
      }),
    ).toBe("id-13");
    expect(
      await holding(async (adapter) => {
        await (await adapter.createStorage()).deadLetterStore.add(testDeadLetter("id-20"));
      }),
    ).toBe("id-21");
    expect(
      await holding(async (adapter) => {
        await (await adapter.createStorage()).eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [event("seed-4"), { ...event("order-5"), version: 2 }],
        });
      }),
    ).toBe("id-1");
  });

  it("go on from one app to the next over a file store reopened through another adapter", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-ids-"));
    const file = join(directory, "store.db");
    // Keys that outlive each adapter, as the store does.
    const personalData = createTestKeys();
    const boot = async () => {
      const sqlite = createNodeSqliteAdapter(file);
      const { app, ids } = await createTestApp({
        registry: orderRegistry,
        adapter: sqlite.adapter,
        config: { runtime: { personalData } },
        ports,
      });
      return {
        app,
        ids,
        stored: async () =>
          (
            await (
              await sqlite.adapter.createStorage()
            ).eventStore.readAll({ afterPosition: 0, limit: 10 })
          ).map(({ id }) => id),
        stop: async () => {
          await app.stop();
          sqlite.db.close();
        },
      };
    };
    try {
      const first = await boot();
      await first.app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
      const before = await first.stored();
      await first.stop();
      const again = await boot();
      await again.app.commands.placeOrder?.({ orderId: "o-2", total: 20 });
      const after = await again.stored();
      expect(after).toHaveLength(before.length + 1);
      expect(new Set(after).size).toBe(after.length);
      expect(after.slice(0, before.length)).toEqual(before);
      await again.stop();
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it("are one sequence for every app over one adapter, side by side or one after the other", async () => {
    const adapter = memory();
    const first = await createTestApp({ registry: orderRegistry, adapter, ports });
    const second = await createTestApp({ registry: orderRegistry, adapter, ports });
    await first.app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await second.app.commands.placeOrder?.({ orderId: "o-2", total: 20 });
    await first.app.commands.placeOrder?.({ orderId: "o-3", total: 30 });
    expect([first.ids.next(), second.ids.next()]).toEqual(["id-7", "id-8"]);
    await first.app.stop();
    await second.app.stop();
    const third = await createTestApp({ registry: orderRegistry, adapter, ports });
    expect(third.ids.next()).toBe("id-9");
    const ids = (
      await (
        await adapter.createStorage()
      ).eventStore.readAll({
        afterPosition: 0,
        limit: 10,
      })
    ).map(({ id }) => id);
    expect(new Set(ids).size).toBe(3);
    await third.app.stop();
  });
});
