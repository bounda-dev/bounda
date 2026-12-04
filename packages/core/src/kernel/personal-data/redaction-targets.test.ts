import { describe, expect, it } from "vitest";
import { ValidationError } from "../../contracts/errors.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { checkRedactionTargets, redactionReach, unsealedFor } from "./redaction-targets.ts";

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
    ];
    for (const [changed, named, why] of cases) {
      const message = `cannot reach ${named}: ${why}`;
      const error = refusal([{ ...registered, ...changed }]);
      expect(error.message).toBe(`redact ${message}`);
      expect(error.issues).toEqual([{ path: ["events", 0], message }]);
    }
  });

  it("takes any field of every event type the app has, one that marks nothing now included, which the stored event's envelopes decide", () => {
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
    expect(checkRedactionTargets({ aggregates, processes, events: targets })).toEqual(targets);
  });

  it("takes any field of a retired type, which the stored event's envelopes decide, and refuses one another aggregate retired", () => {
    const noted = { ...registered, type: "CustomerNoted", fields: ["text", "anything"] };
    expect(checkRedactionTargets({ aggregates, processes, events: [noted] })).toEqual([noted]);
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
      { ...registered, fields: ["email", "phone"] },
      { ...registered, id: "e-2" },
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
});
