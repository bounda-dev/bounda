import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { PERSONAL_DATA_REDACTED_EVENT } from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import {
  newStoredKey,
  openedKey,
  testMaster,
  testTenantKeys,
  withoutLedger,
} from "../test-support.ts";
import { seal } from "./crypto.ts";
import { type Redactions, redactPersonalData } from "./redact.ts";
import { NO_STORED_MARKS } from "./stored-marks.ts";
import { createPersonalKeyWrapping } from "./wrapped-keys.ts";

const aggregates = {
  byName: {
    customer: {
      name: "customer",
      snapshot: null,
      retired: new Set(),
      lineage: new Map(),
      eventsByType: {
        CustomerRegistered: {
          schemaVersion: 1,
          upcasts: [],
          personal: { person: null, fields: ["email"], categories: {} },
        },
      },
    },
  },
  commandsByType: {},
  storedMarks: NO_STORED_MARKS,
  categories: new Set(["default"]),
} as unknown as AggregatesRuntime;

const stream = { aggregateType: "customer", aggregateId: "c-1" };

// The storage, and its keys telling whether each was unwrapped inside a transaction or ahead of it.
const unwrapping = (storage: Storage) => {
  let inside = false;
  const unwrapped: string[] = [];
  const watched: Storage = {
    ...storage,
    transact: (work) =>
      storage.transact(async (transaction) => {
        inside = true;
        try {
          return await work(transaction);
        } finally {
          inside = false;
        }
      }),
  };
  const wrapping = createPersonalKeyWrapping({
    tenantKeys: {
      ...testTenantKeys,
      keyOf: (kid) => {
        unwrapped.push(inside ? "inside" : "ahead");
        return testTenantKeys.keyOf(kid);
      },
    },
    master: testMaster,
    clock: createFixedClock(),
  });
  return { storage: watched, wrapping, unwrapped };
};

const redactionsOver = (storage: Storage, wrapping: Redactions["wrapping"]): Redactions => {
  const ids = createSequentialIdGenerator({ prefix: "r" });
  const clock = createFixedClock();
  return {
    storage,
    wrapping,
    intentions: withoutLedger({ ids, clock }),
    aggregates,
    processes: { byName: {} },
    ids,
    clock,
    logger: silentLogger,
    concurrencyRetries: 0,
    portOf: (port) => port,
    ledgered: false,
    rewrites: async () => false,
  };
};

describe("redact", () => {
  it("unwraps ahead of its transaction a key a reseal superseded and has not destroyed, which a value it redacts is still sealed under", async () => {
    const storage: Storage = await memory().createStorage();
    const old = await newStoredKey();
    await storage.personalKeys.add("c-1", "default", old);
    await storage.eventStore.append({
      ...stream,
      expectedVersion: 0,
      events: [
        {
          ...stream,
          id: "e-1",
          version: 1,
          type: "CustomerRegistered",
          payload: {
            email: await seal({
              key: await openedKey(old),
              person: "c-1",
              category: "default",
              value: "ada@example.com",
            }),
          },
          timestamp: "2026-01-01T00:00:00.000Z",
          metadata: {
            correlationId: "c",
            causationId: "c",
            commandId: "c",
            depth: 0,
            schemaVersion: 1,
            system: false,
          },
          person: "c-1",
        },
      ],
    });
    const next = { ...(await newStoredKey()), at: "2026-01-02T00:00:00.000Z" };
    await storage.transact((transaction) => transaction.personalKeys.supersede("c-1", old, next));
    const watched = unwrapping(storage);

    const dispatch = await redactPersonalData({
      redactions: redactionsOver(watched.storage, watched.wrapping),
      personId: "c-1",
      options: {
        events: [{ ...stream, id: "e-1", type: "CustomerRegistered", fields: ["email"] }],
      },
      report: { changing: () => undefined, changed: () => undefined },
    });

    expect(dispatch.eventTypes).toEqual([PERSONAL_DATA_REDACTED_EVENT]);
    const held = await storage.eventStore.readOne({ ...stream, eventId: "e-1" });
    expect(held?.payload).toMatchObject({ email: { $personal: { redacted: true } } });
    expect(watched.unwrapped).toEqual(["ahead", "ahead"]);
  });
});
