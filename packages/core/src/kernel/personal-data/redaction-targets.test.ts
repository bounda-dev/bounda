import { describe, expect, it } from "vitest";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { SchemaAheadError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_REDACTED_EVENT } from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { PROCESS_EVENTS } from "../process/lifecycle.ts";
import { renamedCommandRegistry } from "../test-support.ts";
import { checkReachable, redactionSeals } from "./redaction.ts";
import {
  checkRedactionTargets,
  entryUnderCurrentNames,
  handedOut,
  handedOutEntry,
  handedOutPayload,
  redactionReach,
  targetUnderCurrentName,
  unsealedFor,
} from "./redaction-targets.ts";

const registry = {
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string()),
              phone: personal(z.string()),
              plan: z.string(),
            }),
          evolve: () => ({}),
        },
        customerPaid: {
          payload: ({ z }: EventPayloadArgs) => z.object({ total: z.number() }),
          evolve: () => ({}),
        },
        customerMoved: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ address: personal(z.string()) }),
          evolve: () => ({}),
        },
        customerReferred: {
          payload: ({ z, person }: EventPayloadArgs) => z.object({ referrer: person(z.string()) }),
          evolve: () => ({}),
        },
      },
      retired: { customerNoted: { retired: true } },
      // `CustomerMoved` was `CustomerRelocated`; `CustomerNoted` was `CustomerCommented`.
      upcasts: {
        customerMoved: { formerly: ["CustomerRelocated"] },
        customerNoted: { formerly: ["CustomerCommented"] },
      },
      commands: {},
      policies: {},
      processes: {},
    },
    member: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry;

const aggregates = buildAggregates({ registry, ports: {} });
const contact = { person: null, fields: ["contact"], categories: {} };
const processes = {
  byName: { "customer.onboarding": { personal: contact }, "customer.reminder": { personal: null } },
} as never;

const registered = {
  aggregateType: "customer",
  aggregateId: "c-1",
  type: "CustomerRegistered",
  id: "e-1",
  fields: ["email"],
};

const refusal = (events: unknown): ValidationError => {
  try {
    checkRedactionTargets({ aggregates, processes, events });
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error("not refused");
};

describe("checkRedactionTargets", () => {
  it("refuses no events, saying so where", () => {
    for (const events of [undefined, [], "e-1", { events: [] }]) {
      const error = refusal(events);
      expect(error.message).toBe("redact needs the events whose fields to redact");
      expect(error.issues).toEqual([
        { path: ["events"], message: "needs the events whose fields to redact" },
      ]);
    }
  });

  it("refuses an event that is not one, naming its place", () => {
    const named = "needs each event's aggregateType, aggregateId, type and id";
    const cases = [
      null,
      "e-1",
      { ...registered, id: "" },
      { ...registered, id: 7 },
      { ...registered, aggregateType: "" },
      { ...registered, aggregateId: undefined },
      { ...registered, type: "" },
    ];
    for (const target of cases) {
      const error = refusal([registered, target]);
      expect(error.message).toBe(`redact ${named}`);
      expect(error.issues).toEqual([{ path: ["events", 1], message: named }]);
    }
  });

  it("refuses fields that are none or not names", () => {
    const named = "needs the fields of each event to redact";
    for (const fields of [undefined, [], "email", ["email", ""], ["email", 3]]) {
      const error = refusal([{ ...registered, fields }]);
      expect(error.message).toBe(`redact ${named}`);
      expect(error.issues).toEqual([{ path: ["events", 0, "fields"], message: named }]);
    }
  });

  it("refuses a stream and type the app knows nothing of, saying why", () => {
    const unknown = "the app has no such event type";
    const cases: readonly [Record<string, string>, string, string][] = [
      [{ aggregateType: "order", type: "OrderPlaced" }, "order.OrderPlaced", unknown],
      [{ type: "CustomerGone" }, "customer.CustomerGone", unknown],
      [
        { aggregateType: "process:customer.onboarding", type: "ProcessCompleted" },
        "process:customer.onboarding.ProcessCompleted",
        "it carries no state of the process",
      ],
      [
        { aggregateType: "process:customer.unknown", type: "ProcessHandled" },
        "process:customer.unknown.ProcessHandled",
        "the app runs no such process",
      ],
      [
        { aggregateType: "process:onboarding", type: "ProcessHandled" },
        "process:onboarding.ProcessHandled",
        "the app runs no such process",
      ],
    ];
    for (const [changed, named, why] of cases) {
      const message = `cannot reach ${named}: ${why}`;
      const error = refusal([{ ...registered, ...changed }]);
      expect(error.message).toBe(`redact ${message}`);
      expect(error.issues).toEqual([{ path: ["events", 0], message }]);
    }
  });

  it("takes any field of every event type the app has, one that marks nothing now included, which the stored event's envelopes decide, named in the schema version of an aggregate's type now", () => {
    const targets = [
      { ...registered, fields: ["email", "plan"] },
      { ...registered, id: "e-2", type: "CustomerPaid", fields: ["total"] },
      { ...registered, id: "e-3", type: "CustomerReferred", fields: ["referrer"] },
      {
        ...registered,
        id: "e-4",
        aggregateType: "process:customer.reminder",
        type: "ProcessStarted",
        fields: ["note"],
      },
    ];
    expect(checkRedactionTargets({ aggregates, processes, events: targets })).toEqual([
      ...targets.slice(0, 3).map((target) => ({ ...target, schemaVersion: 1 })),
      targets[3],
    ]);
  });

  it("takes any field of a retired type, which the stored event's envelopes decide, and refuses one another aggregate retired", () => {
    const noted = { ...registered, type: "CustomerNoted", fields: ["text", "anything"] };
    // With no schema version, which no module of this code gives it.
    expect(checkRedactionTargets({ aggregates, processes, events: [noted] })).toStrictEqual([
      noted,
    ]);
    expect(refusal([{ ...noted, aggregateType: "member" }]).message).toBe(
      "redact cannot reach member.CustomerNoted: the app has no such event type",
    );
  });

  it("takes each event once, with its fields once each, and refuses one id named as two events", () => {
    expect(
      checkRedactionTargets({
        aggregates,
        processes,
        events: [
          registered,
          { ...registered, id: "e-2" },
          { ...registered, fields: ["phone", "email", "phone"] },
          {
            aggregateType: "process:customer.onboarding",
            aggregateId: "c-1",
            type: "ProcessHandled",
            id: "e-3",
            fields: ["contact"],
          },
        ],
      }),
    ).toEqual([
      { ...registered, fields: ["email", "phone"], schemaVersion: 1 },
      { ...registered, id: "e-2", schemaVersion: 1 },
      {
        aggregateType: "process:customer.onboarding",
        aggregateId: "c-1",
        type: "ProcessHandled",
        id: "e-3",
        fields: ["contact"],
      },
    ]);
    const message = "names the event e-1 twice, as two different events";
    for (const changed of [
      { aggregateType: "process:customer.onboarding", type: "ProcessHandled", fields: ["contact"] },
      { aggregateId: "c-2" },
      { aggregateType: "member" },
      { type: "CustomerMoved", fields: ["address"] },
    ]) {
      const error = refusal([
        { ...registered, ...changed, fields: changed.fields ?? ["email"] },
        registered,
      ]);
      expect(error.issues).toEqual([{ path: ["events", 1], message }]);
    }
  });
});

describe("checkRedactionTargets of renamed types", () => {
  const moved = {
    aggregateType: "customer",
    aggregateId: "c-1",
    type: "CustomerRelocated",
    id: "e-4",
    fields: ["address"],
  };

  it("names a target under a former name as its event reads now, a retired one's too, and takes it with one named as now as one event", () => {
    const noted = { ...registered, id: "e-5", type: "CustomerCommented", fields: ["text"] };
    expect(
      checkRedactionTargets({
        aggregates,
        processes,
        events: [moved, { ...moved, type: "CustomerMoved", fields: ["address", "street"] }, noted],
      }),
    ).toEqual([
      { ...moved, type: "CustomerMoved", fields: ["address", "street"], schemaVersion: 1 },
      { ...noted, type: "CustomerNoted" },
    ]);
    expect(refusal([{ ...moved, aggregateType: "member" }]).message).toBe(
      "redact cannot reach member.CustomerRelocated: the app has no such event type",
    );
  });

  it("reaches, under a former name, the event a read names as it is now", async () => {
    const storage = await memory().createStorage();
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerMoved",
          id: "e-4",
          person: "ana",
          payload: { address: "Bilbao" },
        }),
      ],
    });
    await expect(
      checkReachable({
        eventStore: storage.eventStore,
        checkpoints: storage.checkpointStore,
        acceptedDeclaration: storage.acceptedDeclaration,
        personalKeys: storage.personalKeys,
        keys: { opened: async () => null },
        rewrites: async () => false,
        aggregates,
        processes,
        personId: "ana",
        targets: [moved],
      }),
    ).resolves.toBeUndefined();
    await expect(
      checkReachable({
        eventStore: storage.eventStore,
        checkpoints: storage.checkpointStore,
        acceptedDeclaration: storage.acceptedDeclaration,
        personalKeys: storage.personalKeys,
        keys: { opened: async () => null },
        rewrites: async () => false,
        aggregates,
        processes,
        personId: "ana",
        targets: [{ ...moved, type: "CustomerRegistered" }],
      }),
    ).rejects.toThrow("it is a CustomerMoved, not a CustomerRegistered");
  });
});

describe("a redaction of an event newer code wrote", () => {
  // In schema version 2 of its type, which this code reads up to version 1, named in version 1.
  const writtenByNewer = async () => {
    const storage = await memory().createStorage();
    const event = pendingEvent({
      aggregateType: "customer",
      aggregateId: "c-1",
      version: 1,
      type: "CustomerRegistered",
      id: "e-1",
      person: "ana",
      payload: { email: "ana@example.com" },
    });
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [{ ...event, metadata: { ...event.metadata, schemaVersion: 2 } }],
    });
    return { storage, targets: [{ ...registered, schemaVersion: 1 }] };
  };

  it("is refused as that code's to apply, not as naming fields no upcaster reads back", async () => {
    const { storage, targets } = await writtenByNewer();
    const refused = await checkReachable({
      eventStore: storage.eventStore,
      checkpoints: storage.checkpointStore,
      acceptedDeclaration: storage.acceptedDeclaration,
      personalKeys: storage.personalKeys,
      keys: { opened: async () => null },
      rewrites: async () => false,
      aggregates,
      processes,
      personId: "ana",
      targets,
    }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(SchemaAheadError);
    expect((refused as Error).message).toBe(
      "Event e-1 (customer.CustomerRegistered of customer:c-1, position 1) was written with schema version 2 by newer code, and this code reads customer.CustomerRegistered up to schema version 1. Deploy that code on every instance; roll forward, never back",
    );
  });

  it("still applies, as that code decides, rather than being one no code applies", async () => {
    const { storage, targets } = await writtenByNewer();

    expect(
      await redactionSeals({
        eventStore: storage.eventStore,
        keys: storage.personalKeys,
        aggregates,
        processes,
        personId: "ana",
        targets,
        redaction: "r-1",
      }),
    ).toBe(true);
  });
});

describe("redactionReach", () => {
  it("reads an event's marks, a lifecycle event's state's, none for one that marks nothing, and nothing for what it does not know", () => {
    const of = (aggregateType: string, type: string) =>
      redactionReach({ aggregates, processes, aggregateType, type });
    const none = { marks: { person: null, fields: [], categories: {} } };
    expect(of("customer", "CustomerRegistered")?.marks?.fields).toEqual(["email", "phone"]);
    expect(of("customer", "CustomerPaid")).toEqual(none);
    expect(of("customer", "CustomerReferred")).toEqual({
      marks: { person: "referrer", fields: [], categories: {} },
    });
    expect(of("process:customer.reminder", "ProcessHandled")).toEqual(none);
    expect(of("customer", "Unknown")).toBeNull();
    expect(of("order", "OrderPlaced")).toBeNull();
    for (const type of [
      "ProcessStarted",
      "ProcessHandled",
      "ProcessDeadlineReached",
      "ProcessTimedOut",
    ]) {
      expect(of("process:customer.onboarding", type)).toEqual({ marks: contact });
    }
    expect(of("process:customer.onboarding", "ProcessFailed")).toBeNull();
    expect(of("process:customer.other", "ProcessHandled")).toBeNull();
  });

  it("reaches a retired type by its envelopes, and only the aggregate that retired it", () => {
    const of = (aggregateType: string) =>
      redactionReach({ aggregates, processes, aggregateType, type: "CustomerNoted" });
    expect(of("customer")).toEqual({ marks: null });
    expect(of("member")).toBeNull();
    expect(of("process:customer.onboarding")).toBeNull();
  });
});

describe("the targets of a renamed or retired aggregate", () => {
  const lineages = buildAggregates({
    registry: {
      aggregates: {
        client: {
          state: { initialState: {}, aggregateId: "patronId", formerly: ["patron"] },
          events: {
            clientJoined: {
              payload: ({ z, personal }: EventPayloadArgs) =>
                z.object({ email: personal(z.string()) }),
              evolve: () => ({}),
            },
          },
          commands: {},
          policies: {},
          processes: {},
          retiredProcesses: { welcome: { retired: true, formerly: ["greeting"] } },
        },
      },
      retiredAggregates: { mailing: { state: { retired: true, formerly: ["list"] } } },
      readModels: {},
    } as unknown as Registry,
    ports: {},
  });
  const target = (aggregateType: string, type: string) => ({ ...registered, aggregateType, type });

  it("reaches any type of a retired aggregate by its envelopes, under any name it had", () => {
    for (const aggregateType of ["mailing", "list"]) {
      expect(
        redactionReach({ aggregates: lineages, processes, aggregateType, type: "Subscribed" }),
      ).toEqual({ marks: null });
    }
    expect(
      redactionReach({
        aggregates: lineages,
        processes,
        aggregateType: "gone",
        type: "Subscribed",
      }),
    ).toBeNull();
  });

  it("reaches the state of a retired process, or of a retired aggregate's, by its envelopes, under any name it had, and no other lifecycle event of it", () => {
    const of = (aggregateType: string, type: string = PROCESS_EVENTS.handled) =>
      redactionReach({ aggregates: lineages, processes, aggregateType, type });
    for (const process of ["client.welcome", "patron.greeting", "mailing.digest", "list.digest"]) {
      expect(of(`process:${process}`)).toEqual({ marks: null });
      expect(of(`process:${process}`, PROCESS_EVENTS.completed)).toBeNull();
    }
    expect(of("process:client.other")).toBeNull();
    expect(() =>
      checkRedactionTargets({
        aggregates: lineages,
        processes,
        events: [{ ...target("process:client.other", "ProcessHandled"), fields: ["contact"] }],
      }),
    ).toThrow("cannot reach process:client.other.ProcessHandled: the app runs no such process");
    expect(() =>
      checkRedactionTargets({
        aggregates: lineages,
        processes,
        events: [{ ...target("process:client.welcome", "ProcessCompleted"), fields: ["contact"] }],
      }),
    ).toThrow(
      "cannot reach process:client.welcome.ProcessCompleted: it carries no state of the process",
    );
  });

  it("names a target under its aggregate's name of now", () => {
    expect(
      targetUnderCurrentName({ aggregates: lineages }, target("patron", "ClientJoined")),
    ).toEqual(target("client", "ClientJoined"));
    expect(targetUnderCurrentName({ aggregates: lineages }, target("list", "Subscribed"))).toEqual(
      target("mailing", "Subscribed"),
    );
    const now = target("client", "ClientJoined");
    expect(targetUnderCurrentName({ aggregates: lineages }, now)).toBe(now);
  });
});

describe("unsealedFor", () => {
  const sealed = (person: string) => ({ $personal: { person, key: "k", iv: "i", data: "d" } });

  it("finds a field sealed for the person, and says why one held otherwise is not reached", () => {
    const holder = { mine: sealed("c-1"), theirs: sealed("c-2"), clear: "text" };
    expect(unsealedFor(holder, "mine", "c-1")).toBeNull();
    expect(unsealedFor(holder, "theirs", "c-1")).toBe(
      'it holds "theirs" sealed for another person',
    );
    expect(unsealedFor(holder, "clear", "c-1")).toBe('it holds "clear" in the clear');
    expect(unsealedFor(holder, "gone", "c-1")).toBe('it holds no "gone"');
  });

  it("names the field stored with the field asked, where the value comes from a field stored otherwise", () => {
    const holder = { theirs: sealed("c-2"), clear: "text" };
    expect(unsealedFor(holder, "theirs", "c-1", "address")).toBe(
      'it holds "theirs", which "address" comes from, sealed for another person',
    );
    expect(unsealedFor(holder, "clear", "c-1", "address")).toBe(
      'it holds "clear", which "address" comes from, in the clear',
    );
    expect(unsealedFor(holder, "missing", "c-1", "address")).toBe('it holds no "address"');
  });
});

describe("checkReachable", () => {
  it("reaches a retired type's field held in the clear only where a set the store recorded marks it for the person the event names", async () => {
    const storage = await memory().createStorage();
    await storage.eventStore.recordMarks({
      marks: [
        {
          aggregateType: "customer",
          type: "CustomerNoted",
          fingerprint: "f",
          marks: { person: "authorId", fields: ["note"], categories: { note: "default" } },
        },
      ],
      at: "2026-01-01T00:00:00.000Z",
    });
    // Both name ana; the second's author field names bo, so no set marks its note for her.
    for (const [version, authorId] of [
      [1, "ana"],
      [2, "bo"],
    ] as const) {
      await storage.eventStore.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: version - 1,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version,
            type: "CustomerNoted",
            id: `e-${version}`,
            person: "ana",
            payload: { authorId, note: "hi" },
          }),
        ],
      });
    }
    const reach = (id: string) =>
      checkReachable({
        eventStore: storage.eventStore,
        checkpoints: storage.checkpointStore,
        acceptedDeclaration: storage.acceptedDeclaration,
        personalKeys: storage.personalKeys,
        keys: { opened: async () => null },
        rewrites: async () => false,
        aggregates,
        processes,
        personId: "ana",
        targets: [
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "CustomerNoted",
            id,
            fields: ["note"],
          },
        ],
      });
    await expect(reach("e-1")).resolves.toBeUndefined();
    await expect(reach("e-2")).rejects.toThrow(ValidationError);
    await expect(reach("e-2")).rejects.toThrow(
      'redact cannot reach the event e-2: it holds "note" in the clear',
    );
  });
});

type Upcast = (payload: Record<string, unknown>, context: UpcastContext) => unknown;

// A customer's address and phone, each its own event first, merged since into one contact that
// names the value after what it is, then the address after the street it is: `last` the upcast
// from the second shape, `first` the one from the first.
const contactRegistry = (
  first: Upcast = ({ value }, context) =>
    context.type === "AddressSet" ? { address: value } : { phone: value },
  last: Upcast | null = ({ address, ...rest }) => ({ ...rest, street: address }),
) =>
  ({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactSet: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                [last === null ? "address" : "street"]: personal(z.string()).optional(),
                phone: personal(z.string()).optional(),
              }),
            evolve: () => ({}),
          },
        },
        upcasts: {
          contactSet: {
            formerly: ["AddressSet"],
            merged: ["PhoneSet"],
            upcasts: last === null ? [first] : [first, last],
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  }) as unknown as Registry;

const contactBefore = buildAggregates({
  registry: {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          addressSet: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ value: personal(z.string()) }),
            evolve: () => ({}),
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
const contactNow = buildAggregates({ registry: contactRegistry(undefined, null), ports: {} });
const contactLater = buildAggregates({ registry: contactRegistry(), ports: {} });

// The address of `c-1` as code that reads it in its first shape names it.
const addressSet = {
  aggregateType: "customer",
  aggregateId: "c-1",
  type: "AddressSet",
  id: "e-1",
  fields: ["value"],
  schemaVersion: 1,
};

describe("handedOut", () => {
  it("names the fields in the shape this code reads, with the naming a redaction keeps beside them where it reads that version, and as recorded where it reads only theirs", () => {
    const current = { schemaVersion: 2, fields: ["address"] };
    const named = { ...addressSet, type: "ContactSet", fields: ["address"], schemaVersion: 2 };
    expect(handedOut({ aggregates: contactNow }, { ...addressSet, current })).toEqual(named);
    expect(handedOut({ aggregates: contactBefore }, { ...addressSet, current })).toEqual(
      addressSet,
    );
    expect(handedOut({ aggregates: contactBefore }, addressSet)).toBe(addressSet);
    // Already handed out, it is handed out the same.
    expect(handedOut({ aggregates: contactNow }, named)).toBe(named);
  });

  it("carries the fields through the upcasts past the version they are named in, under the name the event is stored under", () => {
    const street = { ...addressSet, type: "ContactSet", fields: ["street"], schemaVersion: 3 };
    expect(handedOut({ aggregates: contactLater }, addressSet)).toEqual(street);
    expect(
      handedOut(
        { aggregates: contactLater },
        {
          ...addressSet,
          current: { schemaVersion: 2, fields: ["address"] },
        },
      ),
    ).toEqual(street);
    expect(handedOut({ aggregates: contactLater }, { ...addressSet, type: "PhoneSet" })).toEqual({
      ...street,
      fields: ["phone"],
    });
    // Named by code that reads it as a contact, whose stored name only one name tells.
    expect(
      handedOut(
        { aggregates: contactLater },
        {
          ...addressSet,
          type: "ContactSet",
          fields: ["address", "phone"],
          schemaVersion: 2,
        },
      ),
    ).toEqual({ ...street, fields: ["phone", "street"] });
    const copied = buildAggregates({
      registry: contactRegistry(undefined, ({ address }) => ({ street: address, copy: address })),
      ports: {},
    });
    expect(handedOut({ aggregates: copied }, addressSet)).toEqual({
      ...street,
      fields: ["street", "copy"],
    });
  });

  it("carries the fields of an event stored under its one name, which its upcasts may read, and of one that marks nothing now", () => {
    const contact = (mark: "personal" | "notPersonal") =>
      buildAggregates({
        registry: {
          aggregates: {
            customer: {
              state: { initialState: {} },
              events: {
                contactSet: {
                  payload: (args: EventPayloadArgs) =>
                    args.z.object({ street: args[mark](args.z.string()).nullable() }),
                  evolve: () => ({}),
                },
                customerNoted: {
                  payload: ({ z, personal }: EventPayloadArgs) =>
                    z.object({ text: personal(z.string()) }),
                  evolve: () => ({}),
                },
              },
              upcasts: {
                contactSet: {
                  upcasts: [
                    ({ address }: Record<string, unknown>, { type }: UpcastContext) => ({
                      street: type === "ContactSet" ? address : null,
                    }),
                  ],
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
    const target = { ...addressSet, type: "ContactSet", fields: ["address"] };
    const street = { ...target, fields: ["street"], schemaVersion: 2 };

    expect(handedOut({ aggregates: contact("personal") }, target)).toEqual(street);
    expect(handedOut({ aggregates: contact("notPersonal") }, target)).toEqual(street);
  });

  it("hands out beside the fields it carries every field the type marks that the upcasts make of them otherwise, and no field it does not mark", () => {
    const joined = buildAggregates({
      registry: {
        aggregates: {
          customer: {
            state: { initialState: {} },
            events: {
              customerJoined: {
                payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
                  z.object({
                    firstName: personal(z.string()).nullable(),
                    lastName: personal(z.string()).nullable(),
                    fullName: personal(z.string()),
                    named: notPersonal(z.boolean()),
                  }),
                evolve: () => ({}),
              },
            },
            upcasts: {
              customerJoined: {
                upcasts: [
                  (payload: { firstName: string | null; lastName: string | null }) => ({
                    ...payload,
                    fullName: `${payload.firstName} ${payload.lastName}`,
                    named: payload.firstName !== null,
                  }),
                ],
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
    const target = {
      ...registered,
      type: "CustomerJoined",
      fields: ["firstName", "lastName"],
      schemaVersion: 1,
    };

    expect(handedOut({ aggregates: joined }, target)).toEqual({
      ...target,
      fields: ["firstName", "lastName", "fullName"],
      schemaVersion: 2,
    });
  });

  it("hands out the latest naming it reads, with its schema version, where the upcasts do not tell where the fields go", () => {
    const later = (last: Upcast) =>
      buildAggregates({ registry: contactRegistry(undefined, last), ports: {} });
    const asRecorded = { ...addressSet, type: "ContactSet" };
    const kept = { ...asRecorded, fields: ["address"], schemaVersion: 2 };
    const current = { schemaVersion: 2, fields: ["address"] };
    // Made of the value, not the value.
    const text = later(({ address }) => ({ street: `${address}` }));
    expect(handedOut({ aggregates: text }, addressSet)).toEqual(asRecorded);
    expect(handedOut({ aggregates: text }, { ...addressSet, current })).toEqual(kept);
    // Where a field goes may turn on what the probe does not know.
    for (const last of [
      ({ address, kind }: Record<string, unknown>) =>
        kind === "home" ? { street: address, kind } : { phone: address, kind },
      ({ address, phone }: Record<string, unknown>) => ({ street: address, phone }),
      ({ address }: Record<string, unknown>, context: UpcastContext) =>
        context.version > 1 ? { street: address } : { phone: address },
      () => {
        throw new Error("unreadable");
      },
      () => "a street",
      // Reads otherwise once it is null: throws, reads another field, or makes no record.
      ({ address, ...rest }: Record<string, unknown>) => ({
        ...rest,
        street: (address as string).trim(),
      }),
      (payload: Record<string, unknown>) =>
        payload.address === null
          ? { street: null }
          : { street: payload.address, kind: payload.kind },
      (payload: Record<string, unknown>) => ({ street: payload.address ?? payload.fallback }),
      ({ address, ...rest }: Record<string, unknown>) =>
        address === null ? "none" : { ...rest, street: address },
      ({ address }: Record<string, unknown>) => [address],
      // Never ends on what it reads of the probe.
      ({ address, ...rest }: Record<string, unknown>) => {
        let street = (address as string | null) ?? "";
        while (street.startsWith("0")) street = street.slice(1);
        return { ...rest, street };
      },
    ]) {
      expect(handedOut({ aggregates: later(last as Upcast) }, { ...addressSet, current })).toEqual(
        kept,
      );
    }
    // Named by code that reads it as a contact, by a name any of its stored names reads as.
    const contact = { ...kept, fields: ["address"], schemaVersion: 2 };
    const byStoredName = later(({ address }, context) =>
      context.type === "AddressSet" ? { street: address } : { phone: address },
    );
    expect(handedOut({ aggregates: byStoredName }, contact)).toEqual(contact);
    expect(handedOut({ aggregates: byStoredName }, { ...contact, type: "AddressSet" })).toEqual({
      ...contact,
      fields: ["street"],
      schemaVersion: 3,
    });
    const none = later(({ address: _, ...rest }) => rest);
    expect(handedOut({ aggregates: none }, { ...addressSet, current })).toEqual(kept);
    // Of two fields, one that only text is made of.
    const both = { schemaVersion: 2, fields: ["address", "phone"] };
    const phoned = later(({ address, phone }) => ({ street: address, phone: `${phone}` }));
    expect(handedOut({ aggregates: phoned }, { ...addressSet, current: both })).toEqual({
      ...asRecorded,
      ...both,
    });
  });

  it("leaves as named a target whose schema version this code does not read, or whose type it has no module for", () => {
    const { schemaVersion: _, ...unversioned } = addressSet;
    expect(handedOut({ aggregates: contactNow }, unversioned)).toEqual({
      ...unversioned,
      type: "ContactSet",
    });
    const ahead = { ...addressSet, type: "ContactSet", schemaVersion: 3, fields: ["street"] };
    expect(handedOut({ aggregates: contactNow }, ahead)).toBe(ahead);
    const newer = { ...addressSet, current: { schemaVersion: 3, fields: ["street"] } };
    expect(handedOut({ aggregates: contactNow }, { ...newer, schemaVersion: 4 })).toEqual({
      ...newer,
      schemaVersion: 4,
      type: "ContactSet",
    });
    const noted = { ...registered, type: "CustomerCommented", fields: ["text"] };
    expect(handedOut({ aggregates }, noted)).toEqual({
      ...noted,
      type: "CustomerNoted",
    });
    const process = {
      ...registered,
      aggregateType: "process:customer.onboarding",
      type: "ProcessStarted",
    };
    expect(handedOut({ aggregates }, process)).toBe(process);
  });
});

describe("handedOutEntry", () => {
  const entry = {
    personId: "c-1",
    categories: null,
    eventId: "r-1",
    forgottenAt: "2026-01-01T00:00:00.000Z",
    reason: "requested" as const,
  };

  it("hands out a ledger's redaction as its targets are handed out, and the entry itself when none changes", () => {
    const current = { schemaVersion: 2, fields: ["address"] };
    expect(
      handedOutEntry(
        { aggregates: contactNow },
        { ...entry, redaction: { events: [{ ...addressSet, current }] } },
      ),
    ).toEqual({
      ...entry,
      redaction: {
        events: [{ ...addressSet, type: "ContactSet", fields: ["address"], schemaVersion: 2 }],
      },
    });
    const named = { ...entry, redaction: { events: [registered] } };
    expect(handedOutEntry({ aggregates }, named)).toBe(named);
    expect(handedOutEntry({ aggregates }, entry)).toBe(entry);
  });
});

describe("handedOutPayload", () => {
  const redacted = (events: unknown) =>
    ({
      id: "r-1",
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      type: PERSONAL_DATA_REDACTED_EVENT,
      payload: { personId: "c-1", events },
    }) as unknown as StoredEvent;

  it("hands out a redaction's targets, keeping its payload when none changes", () => {
    const current = { schemaVersion: 2, fields: ["address"] };
    const event = redacted([{ ...addressSet, current }, registered]);
    expect(handedOutPayload(event, { aggregates: contactNow })).toEqual({
      personId: "c-1",
      events: [
        { ...addressSet, type: "ContactSet", fields: ["address"], schemaVersion: 2 },
        registered,
      ],
    });
    const named = redacted([registered]);
    expect(handedOutPayload(named, { aggregates })).toBe(named.payload);
    const unread = redacted(null);
    expect(handedOutPayload(unread, { aggregates })).toBe(unread.payload);
  });

  it("names a target on a renamed process's stream, and a forget ledger's, by the process's key of now", () => {
    const processes = {
      byName: { "customer.boarding": { name: "customer.onboarding" } },
    } as never;
    const former = { ...registered, aggregateType: "process:customer.boarding" };
    const now = { ...former, aggregateType: "process:customer.onboarding" };
    expect(handedOutPayload(redacted([former]), { aggregates, processes })).toEqual({
      personId: "c-1",
      events: [now],
    });
    const entry = { redaction: { events: [former] } } as unknown as ForgetLedgerEntry;
    expect(entryUnderCurrentNames({ aggregates, processes }, entry)).toEqual({
      redaction: { events: [now] },
    });
    expect(handedOutEntry({ aggregates, processes }, entry)).toEqual({
      redaction: { events: [now] },
    });
    expect(handedOutEntry({ aggregates }, entry)).toBe(entry);
  });

  it("names the commands it cancelled and those whose letters it removed as they run now", () => {
    const renamed = buildAggregates({ registry: renamedCommandRegistry, ports: {} });
    const event = {
      ...redacted([registered]),
      payload: {
        personId: "c-1",
        events: [registered],
        cancelledCommands: [{ commandId: "k-1", type: "SettleOrder" }],
        removedDeadLetters: [{ id: "l-1", commandType: "SettleOrder" }],
      },
    };
    expect(handedOutPayload(event, { aggregates: renamed })).toEqual({
      personId: "c-1",
      events: [registered],
      cancelledCommands: [{ commandId: "k-1", type: "PayOrder" }],
      removedDeadLetters: [{ id: "l-1", commandType: "PayOrder" }],
    });
  });

  it("reads targets only in a redaction the runtime wrote, not in another event of its own or an app's event of that type", () => {
    const renamed = buildAggregates({ registry: renamedCommandRegistry, ports: {} });
    const forgotten = {
      ...redacted([registered]),
      type: "PersonalDataForgotten",
      payload: {
        personId: "c-1",
        cancelledCommands: [{ commandId: "k-1", type: "SettleOrder" }],
        removedDeadLetters: [],
      },
    } as unknown as StoredEvent;
    expect(handedOutPayload(forgotten, { aggregates: renamed })).toMatchObject({
      cancelledCommands: [{ commandId: "k-1", type: "PayOrder" }],
    });
    const ofTheApp = { ...redacted([addressSet]), aggregateType: "customer" };
    expect(handedOutPayload(ofTheApp, { aggregates: contactNow })).toBe(ofTheApp.payload);
  });

  it("names any other event of the runtime's as the lineage does", () => {
    const parked = {
      id: "p-1",
      aggregateType: "process:customer.onboarding",
      aggregateId: "o-1",
      type: PROCESS_EVENTS.eventParked,
      payload: { aggregateType: "customer", eventType: "CustomerRelocated" },
    } as unknown as StoredEvent;
    expect(handedOutPayload(parked, { aggregates })).toEqual({
      aggregateType: "customer",
      eventType: "CustomerMoved",
    });
  });
});

// A customer whose onboarding's state held `email`, `contact` since, with `step` beside it.
const onboardingWith = (
  upcast: (state: { readonly email: string | null }, context: UpcastContext) => unknown,
) =>
  buildAggregates({
    registry: {
      aggregates: {
        customer: {
          state: { initialState: {} },
          events: {},
          commands: {},
          policies: {},
          processes: {
            onboarding: {
              module: {
                config: () => ({ startedBy: [] }),
                state: ({ z, personal, notPersonal }: ProcessStateArgs) =>
                  z.object({
                    contact: personal(z.string()).nullable().default(null),
                    step: notPersonal(z.string()).default("new"),
                  }),
              },
              handlers: {},
              stateUpcasts: { upcasts: [upcast] },
            },
          },
        },
      },
      readModels: {},
    } as unknown as Registry,
    ports: {},
  });

const onboarding = onboardingWith(({ email, ...rest }) => ({ ...rest, contact: email }));

const contactGiven = {
  aggregateType: "process:customer.onboarding",
  aggregateId: "o-1",
  type: PROCESS_EVENTS.handled,
  id: "e-7",
};

describe("redaction targets of a process's state", () => {
  it("are named in the schema version of the state now", () => {
    const target = { ...contactGiven, fields: ["contact"] };
    expect(
      checkRedactionTargets({
        aggregates: onboarding,
        processes: { byName: { "customer.onboarding": { personal: contact } } } as never,
        events: [target],
      }),
    ).toEqual([{ ...target, schemaVersion: 2 }]);
  });

  it("are handed out in the shape of the state this code reads, through its upcasts or the naming a redaction keeps beside them", () => {
    const recorded = { ...contactGiven, fields: ["email"], schemaVersion: 1 };
    const now = { ...contactGiven, fields: ["contact"], schemaVersion: 2 };
    expect(handedOut({ aggregates: onboarding }, recorded)).toEqual(now);
    expect(
      handedOut(
        { aggregates: onboarding },
        { ...recorded, current: { schemaVersion: 2, fields: ["contact"] } },
      ),
    ).toEqual(now);
    expect(handedOut({ aggregates: onboarding }, now)).toBe(now);
    const ahead = { ...now, schemaVersion: 3 };
    expect(handedOut({ aggregates: onboarding }, ahead)).toBe(ahead);
  });

  it("are handed out through upcasts that read the lifecycle event's type, which is never renamed", () => {
    const typed = onboardingWith(({ email, ...rest }, { type }) => ({
      ...rest,
      contact: email,
      step: type === PROCESS_EVENTS.started ? "new" : "going",
    }));
    expect(
      handedOut({ aggregates: typed }, { ...contactGiven, fields: ["email"], schemaVersion: 1 }),
    ).toEqual({
      ...contactGiven,
      fields: ["contact"],
      schemaVersion: 2,
    });
  });
});
