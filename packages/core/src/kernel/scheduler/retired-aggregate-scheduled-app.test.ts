import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

const DAY_MS = 86_400_000;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const earlier: Registry = stamped({
  aggregates: {
    reminder: {
      state: { initialState: {} },
      events: {
        reminderSent: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ text: notPersonal(z.string()) }),
          evolve: ({ state }: { state: object }) => state,
        },
      },
      commands: {
        sendReminder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ reminderId: notPersonal(z.string()), text: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { text: string } };
              events: Record<string, (payload: unknown) => unknown>;
            }) => [events.reminderSent?.({ text: command.payload.text })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
});

const retired: Registry = stamped({
  retiredAggregates: { reminder: { state: { retired: true }, literals: {} } },
  aggregates: {},
  readModels: {},
});

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)(
  "a command scheduled for an aggregate the app retired since, on %s",
  (_name, adapterOf) => {
    it("ends, once due, in a scheduled dead letter, as a deleted command does, and appends nothing", async () => {
      const adapter = adapterOf();
      const before = await createTestApp({ registry: earlier, adapter });
      const commands = before.app.commands as unknown as Record<
        string,
        (payload: unknown, options?: unknown) => Promise<unknown>
      >;
      await commands.sendReminder?.({ reminderId: "r-1", text: "pay" }, { delay: "1d" });
      await before.app.stop();
      const { app, clock } = await createTestApp({ registry: retired, adapter });
      stops.push(() => app.stop());
      clock.advance(DAY_MS);
      await app.runUntilIdle();
      expect(await app.deadLetters.list()).toMatchObject([
        // No code knows the command's type any more, so nothing tells which aggregate it was for:
        // a command is never retired, but deleted with its aggregate.
        {
          kind: "scheduled",
          handler: "SendReminder",
          aggregateType: "",
          errorCode: "NOT_FOUND",
          errorType: "terminal",
          payload: { reminderId: "r-1", text: "pay" },
        },
      ]);
      expect(await adapter.createStorage().then((storage) => storage.eventStore.types())).toEqual(
        [],
      );
    });
  },
);
