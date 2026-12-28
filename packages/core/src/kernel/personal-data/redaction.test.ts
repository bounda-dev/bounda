import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import {
  pendingEvent,
  testMetadata,
  testPersonalKey,
  testSealedValue,
} from "../../adapter/testing/fixtures.ts";
import type { EventMetadata } from "../../contracts/metadata.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { processAggregateType } from "../process/lifecycle.ts";
import { testWrapping } from "../test-support.ts";
import { redactedMatcher, redactionSeals, redactWithin } from "./redaction.ts";
import { blockedRowOf } from "./redaction-parts.ts";

// `customer.ContactSet`: its address is personal, its floor is not.
const aggregates = buildAggregates({
  registry: {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactSet: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({ address: personal(z.string()), floor: notPersonal(z.number()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const at = "2026-01-01T00:00:00.000Z";

interface Appended {
  readonly aggregateType?: string;
  readonly aggregateId?: string;
  readonly type?: string;
  readonly id: string;
  readonly payload: unknown;
  readonly metadata?: Partial<EventMetadata>;
}

// Each event in a stream of its own, by default named after it, about `c-1`.
const storageOf = async (events: readonly Appended[]): Promise<Storage> => {
  const storage = await memory().createStorage();
  for (const {
    id,
    aggregateType = "customer",
    aggregateId = id,
    type = "ContactSet",
    payload,
    metadata,
  } of events) {
    await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: 0,
      events: [
        {
          ...pendingEvent({
            aggregateType,
            aggregateId,
            version: 1,
            type,
            id,
            person: "c-1",
            payload,
          }),
          metadata: { ...testMetadata, ...metadata },
        },
      ],
    });
  }
  return storage;
};

const contact = (id: string): RedactedEvent => ({
  aggregateType: "customer",
  aggregateId: id,
  type: "ContactSet",
  id,
  fields: ["address"],
});

// The first part of the redaction `r-1`, as it recorded the targets it applied.
const firstPart = (covered: readonly RedactedEvent[]): Appended => ({
  aggregateType: BOUNDA_AGGREGATE,
  aggregateId: "c-1",
  type: "PersonalDataRedacted",
  id: "r-1",
  payload: {
    personId: "c-1",
    events: covered,
    categories: [],
    cancelledCommands: [],
    removedDeadLetters: [],
  } satisfies PersonalDataRedactedPayload,
  metadata: { system: true },
});

const applied = (storage: Storage, targets: readonly RedactedEvent[]) =>
  storage.transact((transaction) =>
    redactWithin({
      transaction,
      keys: testWrapping().over(transaction.personalKeys),
      aggregates,
      processes: { byName: {} },
      ids: { next: () => "id" },
      clock: { now: () => new Date(at), after: () => () => undefined },
      personId: "c-1",
      targets,
      identity: { id: "r-1", timestamp: at },
      context: { correlationId: "c", causationId: "c", depth: 0 } as never,
      strict: false,
      kept: true,
      addressOf: (address) => address,
      rewrites: async () => true,
    }),
  );

const addressOf = async (storage: Storage, id: string): Promise<unknown> =>
  (
    (await storage.eventStore.readOne({ aggregateType: "customer", aggregateId: id, eventId: id }))
      ?.payload as { address?: unknown } | undefined
  )?.address;

describe("redactWithin, applied again", () => {
  it("answers with its first part once that part applied it whole, though a target it passed over holds a value now", async () => {
    const storage = await storageOf([
      { id: "e-1", payload: { address: "Bilbao", floor: 2 } },
      { id: "e-2", payload: { address: "Getxo", floor: 1 } },
      firstPart([contact("e-1")]),
    ]);

    expect(await applied(storage, [contact("e-1"), contact("e-2")])).toEqual({
      held: expect.objectContaining({ id: "r-1" }),
    });
    expect(await addressOf(storage, "e-2")).toBe("Getxo");
  });

  it("applies, in a later part, only the targets no part covers yet", async () => {
    const storage = await storageOf([
      { id: "e-1", payload: { address: "Bilbao", floor: 2 } },
      { id: "e-2", payload: { address: "Getxo", floor: 1 } },
      firstPart([contact("e-1")]),
    ]);
    // The first part left a target this code could never apply.
    await storage.checkpointStore.set(blockedRowOf("r-1"), Date.parse(at));

    expect(await applied(storage, [contact("e-1"), contact("e-2")])).toMatchObject({
      event: { id: "r-1:2" },
      payload: { events: [{ id: "e-2", fields: ["address"] }] },
    });
    expect(await addressOf(storage, "e-1")).toBe("Bilbao");
    expect(await addressOf(storage, "e-2")).toMatchObject({ $personal: { redacted: true } });
    expect(await storage.checkpointStore.get(blockedRowOf("r-1"))).toBe(0);
  });
});

describe("redactionSeals of a process's lifecycle event", () => {
  const started = (state: Record<string, unknown>): Appended => ({
    aggregateType: processAggregateType("gone"),
    type: "ProcessStarted",
    id: "p-1",
    payload: { state, eventId: "e-0", timeoutAt: null },
    metadata: { schemaVersion: 2, system: true },
  });
  const seals = async (state: Record<string, unknown>) =>
    redactionSeals({
      eventStore: (await storageOf([started(state)])).eventStore,
      keys: {
        find: async (_person, fingerprint) =>
          (fingerprint === testPersonalKey("k-1").fingerprint ? {} : null) as never,
      },
      aggregates,
      processes: { byName: {} },
      personId: "c-1",
      redaction: "r-1",
      targets: [
        {
          aggregateType: processAggregateType("gone"),
          aggregateId: "p-1",
          type: "ProcessStarted",
          id: "p-1",
          fields: ["contact"],
          schemaVersion: 1,
        },
      ],
    });

  it("reads one of a process this code has no state of as stored, whatever schema version a target names it in", async () => {
    expect(await seals({ contact: testSealedValue("c-1", "k-1") })).toBe(true);
    // Nothing marks it, as no marks are read for a lifecycle event this code has no state of.
    expect(await seals({ contact: "Bilbao" })).toBe(false);
  });
});

describe("redactedMatcher", () => {
  const matcher = redactedMatcher("c-1", [
    { category: "default", value: "ana@old.example", key: null },
    { category: "default", value: "Bilbao", key: null },
  ]);

  it("finds one value redacted wherever a text or a value holds it, beside anything else", () => {
    expect(matcher.quotedIn("refused ana@old.example")).toBe(true);
    expect(matcher.holds({ to: "ana@old.example", plan: "pro" })).toBe(true);
    expect(matcher.holds({ to: "bo@example.com", plan: "pro" })).toBe(false);
    expect(matcher.quotedIn(null)).toBe(false);
  });

  it("finds a JSON document redacted as text inside a value that holds it, and not by a word in it", () => {
    const text = JSON.stringify({ number: "J7654321", issued: "Spain" });
    const passport = redactedMatcher("c-1", [{ category: "default", value: text, key: null }]);
    expect(passport.holds({ copies: [text] })).toBe(true);
    expect(passport.quotedIn(JSON.stringify({ copies: [text] }))).toBe(true);
    expect(passport.holds({ country: "Spain" })).toBe(false);
  });
});
