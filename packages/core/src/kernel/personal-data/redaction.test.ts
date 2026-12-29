import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import {
  pendingEvent,
  testDeadLetter,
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
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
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
          hosted: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({ guest: person(z.string()), street: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          noted: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ note: notPersonal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          titled: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({ guest: person(z.string()), name: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          labelled: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ text: notPersonal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          visited: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({ host: person(z.string()), address: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        upcasts: {
          titled: {
            upcasts: [
              ({ guest, f, l }: Readonly<Record<string, string>>) => ({ guest, first: f, last: l }),
              ({ guest, first, last }: Readonly<Record<string, string>>) => ({
                guest,
                name: `${first} ${last}`,
              }),
            ],
          },
          labelled: { upcasts: [({ note }: { note: string }) => ({ text: note })] },
          hosted: {
            upcasts: [
              ({ host, address }: { host: string; address: { street: string } }) => ({
                guest: host,
                street: address.street,
              }),
            ],
          },
        },
        commands: {
          remind: {
            module: {
              payload: ({ z, person, personal }: CommandPayloadArgs) =>
                z.object({ guest: person(z.string()), street: personal(z.string()) }),
              handler: () => [],
            },
            upcasts: {
              upcasts: [
                ({ host, address }: { host: string; address: { street: string } }) => ({
                  guest: host,
                  street: address.street,
                }),
              ],
            },
          },
        },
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
  readonly person?: string | null;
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
    person = "c-1",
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
            person,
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

const applied = (
  storage: Storage,
  targets: readonly RedactedEvent[],
  strict = false,
  storesWalked = false,
) =>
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
      strict,
      kept: true,
      addressOf: (address) => address,
      rewrites: async () => true,
      storesWalked: async () => storesWalked,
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

describe("redactWithin, of an event that names nobody yet", () => {
  const visit = (host: unknown): Appended => ({
    id: "v-1",
    type: "Visited",
    person: null,
    payload: { host, address: "Bilbao" },
  });
  const target: RedactedEvent = { ...contact("v-1"), type: "Visited" };

  it("seals what the marks of now give the person, whom the event names from then on", async () => {
    const storage = await storageOf([visit("c-1")]);
    expect(await applied(storage, [target])).toMatchObject({
      payload: { events: [{ id: "v-1", fields: ["address"] }], categories: ["default"] },
    });
    const event = await storage.eventStore.readOne({
      aggregateType: "customer",
      aggregateId: "v-1",
      eventId: "v-1",
    });
    expect(event).toMatchObject({
      person: "c-1",
      payload: { host: "c-1", address: { $personal: { person: "c-1", redacted: true } } },
    });
  });

  it("leaves one the marks give to another person", async () => {
    const storage = await storageOf([visit("c-2")]);
    expect(await applied(storage, [target])).toBeNull();
    expect(await addressOf(storage, "v-1")).toBe("Bilbao");
  });

  it("seals one the marks give to nobody, which was the person's when it was asked", async () => {
    const storage = await storageOf([visit(null)]);
    await applied(storage, [target]);
    expect(await addressOf(storage, "v-1")).toMatchObject({ $personal: { person: "c-1" } });
  });

  it("seals a field named that nothing marks in this code, and leaves one of an event that names its person", async () => {
    const storage = await storageOf([
      { ...visit("c-1"), payload: { host: "c-1", address: "Bilbao", floor: 2 } },
      { ...visit("c-1"), id: "v-2", person: "c-1", payload: { address: "Bilbao", floor: 2 } },
    ]);
    const fields = ["address", "floor"];
    await applied(storage, [
      { ...target, fields },
      { ...target, id: "v-2", aggregateId: "v-2", fields },
    ]);
    const floors = await Promise.all(
      ["v-1", "v-2"].map(async (id) => {
        const event = await storage.eventStore.readOne({
          aggregateType: "customer",
          aggregateId: id,
          eventId: id,
        });
        return (event?.payload as { floor: unknown } | undefined)?.floor;
      }),
    );
    expect(floors).toEqual([{ $personal: expect.objectContaining({ redacted: true }) }, 2]);
  });

  const hosted = (address: unknown): Appended => ({
    ...visit(undefined),
    type: "Hosted",
    payload: { host: "c-1", address },
  });

  it("reads whose it is in the current shape, where its person's field is named so since", async () => {
    const storage = await storageOf([hosted({ street: "Bilbao" })]);
    const named = { ...target, type: "Hosted", fields: ["street"] };
    expect(await applied(storage, [named])).toMatchObject({
      payload: { events: [{ id: "v-1", fields: ["street"], schemaVersion: 2 }] },
    });
  });

  it("leaves one whose upcasts cannot read it, and counts as still to apply", async () => {
    const storage = await storageOf([hosted(undefined)]);
    const named = { ...target, type: "Hosted", fields: ["street"] };
    expect(await applied(storage, [named])).toMatchObject({
      waiting: true,
      blocked: { message: expect.stringContaining("its upcasts cannot read what it holds") },
    });
    const seals = (one: RedactedEvent) =>
      redactionSeals({
        eventStore: storage.eventStore,
        keys: storage.personalKeys,
        aggregates,
        processes: { byName: {} },
        personId: "c-1",
        redaction: "r-1",
        targets: [one],
      });
    expect(await seals(named)).toBe(true);
    expect(await seals({ ...named, aggregateId: "v-2", id: "v-2" })).toBe(false);
  });

  it("counts as still to apply where newer code named its fields and nothing here marks any", async () => {
    const storage = await storageOf([
      { ...visit("c-1"), type: "Noted", payload: { note: "Bilbao" } },
    ]);
    const named = { ...target, type: "Noted", fields: ["text"], schemaVersion: 2 };
    expect(await applied(storage, [named])).toMatchObject({ waiting: true });
    expect(
      await redactionSeals({
        eventStore: storage.eventStore,
        keys: storage.personalKeys,
        aggregates,
        processes: { byName: {} },
        personId: "c-1",
        redaction: "r-1",
        targets: [named],
      }),
    ).toBe(true);
  });

  it("leaves one its upcasts cannot read since what it held of the person is gone", async () => {
    const gone = testSealedValue("c-1", "k-gone");
    const storage = await storageOf([{ ...hosted(gone), person: "c-1" }]);
    const named = { ...target, type: "Hosted", fields: ["street"] };
    expect(await applied(storage, [named])).toBeNull();
  });

  it("seals what gives a field named in a shape between the stored one and the current", async () => {
    const storage = await storageOf([
      { ...visit("c-1"), type: "Titled", payload: { guest: "c-1", f: "Ana", l: "Bilbao" } },
    ]);
    const named = { ...target, type: "Titled", fields: ["first"], schemaVersion: 2 };
    await applied(storage, [named]);
    const event = await storage.eventStore.readOne({
      aggregateType: "customer",
      aggregateId: "v-1",
      eventId: "v-1",
    });
    expect(event?.person).toBe("c-1");
    expect(event?.payload).toMatchObject({ f: { $personal: { redacted: true } } });
  });

  it("keeps to apply one named in the current shape of a type this code marks nothing of", async () => {
    const storage = await storageOf([
      { ...visit("c-1"), type: "Labelled", payload: { note: "Bilbao" } },
    ]);
    const named = { ...target, type: "Labelled", fields: ["text"], schemaVersion: 2 };
    expect(await applied(storage, [named])).toMatchObject({
      waiting: true,
      blocked: { message: expect.stringContaining('nothing marks "text" in this code') },
    });
  });

  it("applies the others beside one whose upcasts cannot read it, which a later part completes", async () => {
    const storage = await storageOf([visit("c-1"), { ...hosted(undefined), id: "v-2" }]);
    const named = {
      ...target,
      id: "v-2",
      aggregateId: "v-2",
      type: "Hosted",
      fields: ["street"],
    };
    expect(await applied(storage, [target, named])).toMatchObject({
      payload: { events: [{ id: "v-1" }] },
      blocked: { message: expect.stringContaining("the event v-2") },
    });
    // Not held as applied whole.
    expect(await applied(storage, [target, named])).toMatchObject({ waiting: true });
  });

  it("seals the text of a letter that names nobody and quotes the value, and leaves any other", async () => {
    const storage = await storageOf([visit("c-1"), { ...visit("c-2"), id: "v-2" }]);
    const letter = (id: string, errorMessage: string, about = "v-1") => ({
      ...testDeadLetter(id),
      aggregateType: "customer",
      aggregateId: about,
      eventId: about,
      person: null,
      errorMessage,
    });
    await storage.deadLetterStore.add(letter("l-1", "no such street: Bilbao"));
    await storage.deadLetterStore.add(letter("l-2", "no such street: Getxo"));
    // About an event the store does not hold, so nothing tells it is another's.
    await storage.deadLetterStore.add(letter("l-5", "no such street: Bilbao", "v-9"));
    // About another person, who said the same.
    await storage.deadLetterStore.add(letter("l-3", "no such street: Bilbao", "v-2"));
    await storage.deadLetterStore.add({
      ...letter("l-4", "no such street: Bilbao"),
      kind: "scheduled",
      eventType: "Remind",
      eventId: "a dedupe key",
      payload: { host: "c-2", address: { street: "Bilbao" } },
    });
    await applied(storage, [target]);
    expect(await storage.deadLetterStore.get("l-5")).toMatchObject({
      errorMessage: { $personal: { redacted: true } },
    });
    for (const id of ["l-3", "l-4"]) {
      expect(await storage.deadLetterStore.get(id)).toMatchObject({
        errorMessage: "no such street: Bilbao",
      });
    }
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      errorMessage: { $personal: { person: "c-1", redacted: true } },
    });
    expect(await storage.deadLetterStore.get("l-2")).toMatchObject({
      errorMessage: "no such street: Getxo",
    });
  });

  it("cancels a command that names nobody and holds the value, one its upcasts cannot read too where a field names the person", async () => {
    const storage = await storageOf([visit("c-1")]);
    const schedule = (dedupeKey: string, payload: unknown) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type: "Remind", aggregateId: "a-1", payload },
        executeAt: new Date(at),
        scheduledAt: new Date(at),
        context: { correlationId: "c", causationId: "c", depth: 0 } as never,
      });
    await schedule("read", { host: "c-1", address: { street: "Bilbao" } });
    await schedule("of another", { host: "c-2", address: { street: "Bilbao" } });
    await schedule("unread", { host: "c-1", street: "Bilbao", address: null });
    await schedule("no record", "Bilbao");
    await schedule("unread of another", { host: "c-2", street: "Bilbao", address: null });
    await applied(storage, [target]);
    const left = await storage.scheduler.scan({ limit: 10 });
    expect(
      left.filter(({ command }) => command.type === "Remind").map(({ dedupeKey }) => dedupeKey),
    ).toEqual(["no record", "of another", "unread of another"]);
  });

  it("reads only what the stores list as the person's once the walk has gone through them", async () => {
    const storage = await storageOf([visit("c-1")]);
    const letter = { ...testDeadLetter("l-1"), errorMessage: "no such street: Bilbao" };
    await storage.deadLetterStore.add(letter);
    await applied(storage, [target], false, true);
    expect(await addressOf(storage, "v-1")).toMatchObject({ $personal: { redacted: true } });
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      errorMessage: letter.errorMessage,
    });
  });

  it("seals the text of a subscriber's failure kept in the clear that quotes the value, and leaves any other", async () => {
    const storage = await storageOf([visit("c-1"), { ...visit("c-2"), id: "v-2" }]);
    const failure = (subscriber: string, errorMessage: string, position = 1) => ({
      subscriber,
      position,
      eventId: `v-${position}`,
      eventType: "Visited",
      person: null,
      errorName: "Error",
      errorMessage,
      failedAt: at,
    });
    await storage.subscriberFailures.record(failure("one", "no such street: Bilbao"));
    await storage.subscriberFailures.record(failure("other", "no such street: Getxo"));
    // On the event of another person, who said the same.
    await storage.subscriberFailures.record(failure("theirs", "no such street: Bilbao", 2));
    await applied(storage, [target]);
    expect(await storage.subscriberFailures.get("one")).toMatchObject({
      errorMessage: { $personal: { person: "c-1", redacted: true } },
    });
    expect(await storage.subscriberFailures.get("theirs")).toMatchObject({
      errorMessage: "no such street: Bilbao",
    });
    expect(await storage.subscriberFailures.get("other")).toMatchObject({
      errorMessage: "no such street: Getxo",
    });
  });

  it("refuses one a client asks for, as any other the event does not name", async () => {
    const storage = await storageOf([visit("c-1")]);
    await expect(applied(storage, [target], true)).resolves.toMatchObject({
      refused: { message: expect.stringContaining("it does not name the person c-1") },
    });
    expect(await addressOf(storage, "v-1")).toBe("Bilbao");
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
