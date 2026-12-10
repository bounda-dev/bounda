import { describe, expect, it } from "vitest";
import { ValidationError } from "../../contracts/errors.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { checkStoredSamples } from "./check.ts";
import { STORED_SAMPLES_FORMAT, STORED_SAMPLES_VERSION } from "./format.ts";

const same = ({ state }: { readonly state: object }) => state;

interface RegistryOptions {
  readonly upcasts?: readonly ((payload: never, context: never) => unknown)[];
  readonly nameRequired?: boolean;
}

// Customers whose `CustomerRegistered` takes an email, a name and, in later versions, whatever
// `upcasts` makes of the older ones; `NoteTaken` is retired and `CustomerSignedUp` its old name.
const registryOf = ({
  upcasts = [(payload: object) => payload],
  nameRequired = true,
}: RegistryOptions = {}) =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                email: personal(z.string()),
                name: nameRequired ? notPersonal(z.string()) : notPersonal(z.string()).optional(),
              }),
            evolve: same,
          },
        },
        upcasts: {
          customerRegistered: { upcasts, formerly: ["CustomerSignedUp"] },
        },
        retired: { noteTaken: { retired: true } },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
    readModels: {},
  } as unknown as Registry);

const file = (events: readonly object[]) => ({
  format: STORED_SAMPLES_FORMAT,
  version: STORED_SAMPLES_VERSION,
  events,
  processStates: [],
  scheduledCommands: [],
});

const sample = (rest: object = {}) => ({
  aggregateType: "customer",
  type: "CustomerRegistered",
  schemaVersion: 1,
  aggregateId: "c-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  version: 1,
  payload: { email: null, name: "Ada" },
  ...rest,
});

const problemsOf = (events: readonly object[], options?: RegistryOptions) =>
  checkStoredSamples({ registry: registryOf(options), samples: file(events) });

describe("checkStoredSamples, events", () => {
  it("finds nothing wrong with samples today's code reads, sealed values included", () => {
    expect(problemsOf([sample(), sample({ type: "CustomerSignedUp" })])).toEqual([]);
  });

  it("reads an old version through the upcasts", () => {
    const upcasts = [(payload: { readonly full: string }) => ({ email: null, name: payload.full })];
    expect(
      problemsOf([sample({ payload: { full: "Ada" } }), sample({ schemaVersion: 2 })], { upcasts }),
    ).toEqual([]);
  });

  it("reports a name no module knows as unknown", () => {
    expect(
      problemsOf([sample({ type: "Gone" }), sample({ aggregateType: "ghost" })]),
    ).toMatchObject([
      { kind: "event", aggregateType: "customer", type: "Gone", reason: "unknown", index: 0 },
      { aggregateType: "ghost", reason: "unknown", index: 1 },
    ]);
  });

  it("leaves a retired event alone", () => {
    expect(problemsOf([sample({ type: "NoteTaken", payload: { anything: 1 } })])).toEqual([]);
  });

  it("leaves the events of a retired aggregate alone", () => {
    expect(
      problemsOf([sample({ aggregateType: "invoice", type: "InvoiceSent", payload: { x: 1 } })]),
    ).toEqual([]);
  });

  it("reports a version past the current one as ahead", () => {
    expect(problemsOf([sample({ schemaVersion: 3 })])).toMatchObject([
      { reason: "ahead", schemaVersion: 3, type: "CustomerRegistered", index: 0 },
    ]);
  });

  it("hands an upcast the stream version the sample was stored at", () => {
    const upcasts = [
      (payload: object, context: { readonly version: number }) => {
        if (context.version > 1) throw new Error("only the first event is readable");
        return payload;
      },
    ];
    expect(
      problemsOf([sample({ version: 1 }), sample({ version: 2, aggregateId: "c-2" })], { upcasts }),
    ).toMatchObject([{ reason: "upcast", index: 1 }]);
  });

  it("hands an upcast the type the sample was stored under, a former name as it was", () => {
    const upcasts = [
      (_payload: object, context: { readonly type: string }) =>
        context.type === "CustomerSignedUp" ? { email: null, name: "Ada" } : { email: null },
    ];
    expect(problemsOf([sample({ type: "CustomerSignedUp", payload: {} })], { upcasts })).toEqual(
      [],
    );
    expect(problemsOf([sample({ payload: {} })], { upcasts })).toMatchObject([
      { reason: "schema", path: "name", type: "CustomerRegistered" },
    ]);
  });

  it("reports an upcast that throws, naming the step", () => {
    const upcasts = [
      () => {
        throw new Error("boom");
      },
    ];
    const [problem] = problemsOf([sample({ payload: {} })], { upcasts });
    expect(problem).toMatchObject({ reason: "upcast", schemaVersion: 1 });
    expect(problem?.message).toContain("version 1 to 2");
    expect(problem?.message).toContain("boom");
  });

  it("reports each field the current schema refuses, with its path", () => {
    expect(problemsOf([sample({ payload: { email: null } })])).toMatchObject([
      { reason: "schema", path: "name", index: 0 },
    ]);
    expect(problemsOf([sample({ payload: { email: 4, name: 5 } })])).toMatchObject([
      { reason: "schema", path: "email" },
      { reason: "schema", path: "name" },
    ]);
  });

  it("accepts null in a personal field only", () => {
    expect(problemsOf([sample({ payload: { email: null, name: null } })])).toMatchObject([
      { reason: "schema", path: "name" },
    ]);
  });

  it("notices a schema that tightened since the capture", () => {
    const old = [sample({ payload: { email: null } })];
    expect(problemsOf(old, { nameRequired: false })).toEqual([]);
    expect(problemsOf(old)).toHaveLength(1);
  });

  it("throws on a file that is not a samples file", () => {
    expect(() => checkStoredSamples({ registry: registryOf(), samples: { events: [] } })).toThrow(
      ValidationError,
    );
    expect(() =>
      checkStoredSamples({ registry: registryOf(), samples: { ...file([]), version: 2 } }),
    ).toThrow(ValidationError);
  });
});
