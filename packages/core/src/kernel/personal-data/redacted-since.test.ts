import { expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import { markUnread } from "../aggregate/unread.ts";
import { refuseRedactedSince } from "./redacted-since.ts";
import { RedactedSinceReadError } from "./redacted-states.ts";

const held = (redacted: boolean): StoredEvent => ({
  id: "e-1",
  aggregateType: "customer",
  aggregateId: "c-1",
  version: 1,
  position: 1,
  type: "Ordered",
  payload: {
    address: {
      $personal: {
        person: "c-1",
        key: "key",
        iv: "iv",
        data: "data",
        ...(redacted ? { redacted: true } : {}),
      },
    },
  },
  timestamp: new Date(0).toISOString(),
  metadata: { correlationId: "r-1", causationId: "r-1", depth: 0, schemaVersion: 1, system: false },
  person: "c-1",
});

const check = (event: StoredEvent, stored: StoredEvent | null): Promise<void> =>
  refuseRedactedSince({
    eventStore: { readOne: async () => stored },
    given: [{ event, stream: { aggregateType: "customer", aggregateId: "c-1" } }],
  });

it("refuses an event a redaction reached since it was read, and no other", async () => {
  await expect(check(held(false), held(true))).rejects.toThrow(RedactedSinceReadError);
  await check(held(false), held(false));
  await check(held(false), null);
});

it("lets the run fail on its own on an event that could not be read", async () => {
  await check(markUnread(held(true), { error: new Error("sealed elsewhere") }), held(true));
});
