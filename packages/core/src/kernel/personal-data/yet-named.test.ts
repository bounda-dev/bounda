import { describe, expect, it } from "vitest";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createYetNamed } from "./yet-named.ts";

const ASKED = "2026-06-01T00:00:00.000Z";

const stored = (position: number, of: Partial<StoredEvent> & Pick<StoredEvent, "type">) => ({
  ...pendingEvent({ aggregateId: "o-1", version: 1, type: of.type, payload: of.payload }),
  timestamp: "2026-06-02T00:00:00.000Z",
  id: `e-${position}`,
  position,
  ...of,
});

const storeOf = (events: StoredEvent[]) => {
  let read = 0;
  return {
    events,
    read: () => read,
    lastPosition: async () => events.at(-1)?.position ?? 0,
    readAll: async ({ afterPosition, limit }: { afterPosition: number; limit: number }) => {
      const page = events.filter(({ position }) => position > afterPosition).slice(0, limit);
      read += page.length;
      return page;
    },
  };
};

const placed = (customerId: string) => ({ customerId, note: "ring" });

describe("whether an event that is or may be the person's was written since", () => {
  const isSince = (person: string, of: Partial<StoredEvent> & Pick<StoredEvent, "type">) =>
    createYetNamed().isWrittenSince(storeOf([stored(1, of)]), person, ASKED, 10);

  it("goes by whom it names, and where it names nobody, by the ids its stream and what it holds are", async () => {
    const event = { type: "OrderPlaced", payload: placed("c-1") };
    expect(await isSince("c-1", event)).toBe(true);
    expect(await isSince("o-1", event)).toBe(true);
    expect(await isSince("c-2", event)).toBe(false);
    expect(await isSince("c-1", { ...event, timestamp: ASKED })).toBe(false);
    expect(await isSince("c-2", { ...event, person: "c-2" })).toBe(true);
    expect(await isSince("c-1", { ...event, person: "c-2" })).toBe(false);
    expect(await isSince("7", { type: "OrderPaid", payload: { by: { id: 7 }, no: null } })).toBe(
      true,
    );
    expect(await isSince("c-1", { type: "OrderPaid", payload: null })).toBe(false);
  });

  it("goes by no event of the runtime's own", async () => {
    const event = { type: "PersonalDataForgotten", payload: { personId: "c-1" } };
    expect(await isSince("c-1", { ...event, aggregateType: "bounda" })).toBe(false);
  });

  it("reads back to the first written before, each event once, and what was written meanwhile", async () => {
    const before = "2026-05-01T00:00:00.000Z";
    const store = storeOf(
      Array.from({ length: 40 }, (_, at) =>
        stored(at + 1, {
          type: "OrderPlaced",
          payload: placed(at === 22 ? "c-1" : "c-2"),
          ...(at < 20 && { timestamp: before }),
        }),
      ),
    );
    const yet = createYetNamed();
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(true);
    expect(await yet.isWrittenSince(store, "c-3", ASKED, 5)).toBe(false);
    expect(store.read()).toBeLessThan(40);
    const once = store.read();
    yet.release();
    expect(await yet.isWrittenSince(store, "c-3", ASKED, 5)).toBe(false);
    expect(store.read()).toBeGreaterThan(once + 5);
    store.events.push(stored(41, { type: "OrderPlaced", payload: placed("c-3") }));
    expect(await yet.isWrittenSince(store, "c-3", ASKED, 5)).toBe(true);
  });

  it("reads again a database that went back", async () => {
    const store = storeOf([
      stored(1, { type: "OrderPlaced", payload: placed("c-2") }),
      stored(2, { type: "OrderPlaced", payload: placed("c-1") }),
    ]);
    const yet = createYetNamed();
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(true);
    store.events.splice(1, 1, {
      ...stored(2, { type: "OrderPlaced", payload: placed("c-2") }),
      id: "other",
    });
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(false);
    store.events.pop();
    expect(await yet.isWrittenSince(store, "c-2", ASKED, 5)).toBe(true);
  });
});

describe("a stored command that names nobody yet", () => {
  it("may be of whom its aggregate or what it holds names", () => {
    const yet = createYetNamed();
    const payload = { customerId: "c-1", note: "ring" };
    const entry = { command: { aggregateId: "o-1", payload } } as unknown as ScheduledCommand;
    const letter = { aggregateId: "o-1", payload } as unknown as StoredDeadLetter;
    for (const [person, is] of [
      ["c-1", true],
      ["o-1", true],
      ["c-2", false],
    ] as const) {
      expect(yet.scheduled(entry, person)).toBe(is);
      expect(yet.letter(letter, person)).toBe(is);
    }
  });
});
