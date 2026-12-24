import { describe, expect, it } from "vitest";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { LineageName } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { CommandAheadError } from "../../contracts/errors.ts";
import type { CommandUpcastContext } from "../../modules/upcast.ts";
import type { AggregatesRuntime, CommandOf } from "../aggregate/runtime.ts";
import {
  createStoredCommands,
  letterCommandOf,
  scheduledCommandOf,
  upcastCommand,
} from "./stored-commands.ts";

// `PayOrder` was `SettleOrder`, and takes `amount` where version 1 took `total`.
const payOrder = {
  aggregate: { name: "order" },
  command: {
    type: "PayOrder",
    identity: "SettleOrder",
    schemaVersion: 2,
    upcasts: [
      (payload: { readonly total: number }, context: CommandUpcastContext) => ({
        amount: payload.total,
        from: context,
      }),
    ],
  },
} as unknown as CommandOf;

const aggregates = {
  commandLineage: new Map([
    ["SettleOrder", payOrder],
    ["PayOrder", payOrder],
  ]),
} as unknown as Pick<AggregatesRuntime, "commandLineage">;

const name = (name: string, identity: string, kind = "command"): LineageName => ({
  kind,
  scope: "",
  name,
  identity,
  role: name === identity ? "current" : "former",
});

const stored = (type: string, schemaVersion = 1) => ({
  dedupeKey: "command:c",
  persons: [],
  type,
  schemaVersion,
  aggregateId: "o-1",
  timestamp: "2026-01-01T00:00:00.000Z",
});

const storedCommands = (started: readonly LineageName[], now: readonly LineageName[]) => {
  let reads = 0;
  const commands = createStoredCommands({
    aggregates,
    eventStore: {
      lineageNames: async () => {
        reads += 1;
        return now;
      },
    },
    started,
  });
  return { commands, reads: () => reads };
};

describe("createStoredCommands", () => {
  it("runs a command stored under any of its names, up to its schema version, without reading the store", async () => {
    const { commands, reads } = storedCommands([], []);
    expect(await commands.of(stored("PayOrder", 2))).toBe(payOrder);
    expect(await commands.of(stored("SettleOrder"))).toBe(payOrder);
    expect(reads()).toBe(0);
  });

  it("waits for newer code on a version past its own", async () => {
    const { commands } = storedCommands([], []);
    const ahead = await commands.of(stored("SettleOrder", 3)).catch((error: unknown) => error);
    expect(ahead).toBeInstanceOf(CommandAheadError);
    expect(ahead).toMatchObject({ command: "SettleOrder", schemaVersion: 3, known: 2 });
  });

  it("waits for newer code on a name the store recorded for a lineage it declares, or since it started", async () => {
    const renamed = storedCommands([], [name("ChargeOrder", "SettleOrder")]);
    await expect(renamed.commands.of(stored("ChargeOrder", 4))).rejects.toThrow(
      new CommandAheadError({ command: "ChargeOrder", schemaVersion: 4, known: null }),
    );
    const renamedBefore = storedCommands([name("ChargeOrder", "SettleOrder")], []);
    await expect(renamedBefore.commands.of(stored("ChargeOrder"))).rejects.toBeInstanceOf(
      CommandAheadError,
    );
    expect(renamedBefore.reads()).toBe(0);
    const added = storedCommands(
      [name("ArchiveOrder", "ArchiveOrder", "event")],
      [name("ArchiveOrder", "ArchiveOrder")],
    );
    await expect(added.commands.of(stored("ArchiveOrder"))).rejects.toBeInstanceOf(
      CommandAheadError,
    );
  });

  it("runs nothing for a name the store never recorded, or one of a command removed before it started", async () => {
    const never = storedCommands([], [name("ArchiveOrder", "ArchiveOrder", "event")]);
    expect(await never.commands.of(stored("ArchiveOrder"))).toBeUndefined();
    const removed = storedCommands(
      [name("ArchiveOrder", "ArchiveOrder")],
      [name("ArchiveOrder", "ArchiveOrder")],
    );
    expect(await removed.commands.of(stored("ArchiveOrder"))).toBeUndefined();
    expect(removed.reads()).toBe(0);
  });

  it("reads the store only for a name of a command it did not hold at its start, never for the runtime's own", async () => {
    const { commands, reads } = storedCommands([], [name("bounda.ProcessDeadline", "x")]);
    expect(await commands.of(stored("bounda.ProcessDeadline"))).toBeUndefined();
    expect(reads()).toBe(0);
    expect(await commands.of(stored("ArchiveOrder"))).toBeUndefined();
    expect(reads()).toBe(1);
  });
});

describe("upcastCommand", () => {
  it("brings a payload from the version it was stored in, each step given the stored command", () => {
    const context = {
      type: "SettleOrder",
      aggregateId: "o-1",
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    expect(
      upcastCommand({ of: payOrder, stored: stored("SettleOrder"), payload: { total: 5 } }),
    ).toEqual({ amount: 5, from: context });
    const current = { amount: 5 };
    expect(upcastCommand({ of: payOrder, stored: stored("PayOrder", 2), payload: current })).toBe(
      current,
    );
  });
});

describe("the stored command of an entry and of a letter", () => {
  it("takes when it was scheduled, else when it was due, or for a letter when it was filed", () => {
    const entry = {
      dedupeKey: "command:c",
      persons: [{ person: "ana", fingerprint: "f" }],
      command: { type: "SettleOrder", aggregateId: "o-1", payload: {} },
      executeAt: "2026-01-02T00:00:00.000Z",
      schemaVersion: 1,
    } as unknown as ScheduledCommand;
    expect(scheduledCommandOf(entry)).toEqual({
      type: "SettleOrder",
      aggregateId: "o-1",
      timestamp: "2026-01-02T00:00:00.000Z",
      schemaVersion: 1,
      dedupeKey: "command:c",
      persons: [{ person: "ana", fingerprint: "f" }],
    });
    expect(scheduledCommandOf({ ...entry, scheduledAt: "2026-01-01T00:00:00.000Z" })).toEqual(
      expect.objectContaining({ timestamp: "2026-01-01T00:00:00.000Z" }),
    );
    const letter = {
      // A letter keeps what its command was scheduled under as its event's id.
      eventId: "command:c",
      eventType: "SettleOrder",
      aggregateId: "o-1",
      firstFailedAt: "2026-01-03T00:00:00.000Z",
    } as unknown as StoredDeadLetter;
    expect(letterCommandOf(letter)).toEqual({
      type: "SettleOrder",
      aggregateId: "o-1",
      timestamp: "2026-01-03T00:00:00.000Z",
      schemaVersion: 1,
      dedupeKey: "command:c",
      persons: [],
    });
    expect(
      letterCommandOf({ ...letter, scheduledAt: "2026-01-01T00:00:00.000Z", schemaVersion: 2 }),
    ).toEqual(expect.objectContaining({ timestamp: "2026-01-01T00:00:00.000Z", schemaVersion: 2 }));
  });
});
