import { describe, expect, it } from "vitest";
import { ValidationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp, type SeededEvent } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { DEFAULT_SAMPLES_PER_VERSION } from "./capture.ts";

const same = ({ state }: { readonly state: object }) => state;

// Customers after `CustomerRegistered` took a second version, with `NoteTaken` retired.
const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string()),
              name: notPersonal(z.string()),
              tags: notPersonal(z.array(z.string())).optional(),
            }),
          evolve: same,
        },
      },
      upcasts: { customerRegistered: { upcasts: [(payload: object) => payload] } },
      retired: { noteTaken: { retired: true } },
      commands: {},
      policies: {},
      processes: {
        onboarding: {
          module: {
            config: ({ events }: { events: { customer: Record<string, string> } }) => ({
              startedBy: [events.customer.CustomerRegistered],
            }),
            state: ({ z, notPersonal }: ProcessStateArgs) =>
              z.object({ note: notPersonal(z.string()).default("") }),
          },
          handlers: {},
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);

const registered = (id: string, rest: Partial<SeededEvent> = {}): SeededEvent => ({
  aggregateType: "customer",
  aggregateId: id,
  type: "CustomerRegistered",
  payload: { email: `${id}@example.com`, name: "Ada" },
  marks: { fields: ["email"] },
  person: id,
  ...rest,
});

const captured = async (events: readonly SeededEvent[], perVersion?: number) => {
  const { app } = await createTestApp({ registry, adapter: memory(), events });
  try {
    return await app.captureStoredSamples(perVersion === undefined ? undefined : { perVersion });
  } finally {
    await app.stop();
  }
};

describe("captureStoredSamples", () => {
  it("keeps what is stored under its stored version and name, sealed values as null", async () => {
    const { events } = await captured([
      registered("c-1"),
      registered("c-2", { schemaVersion: 2, timestamp: new Date("2026-02-02T00:00:00.000Z") }),
    ]);
    expect(events.map(({ type, schemaVersion }) => [type, schemaVersion])).toEqual([
      ["CustomerRegistered", 1],
      ["CustomerRegistered", 2],
    ]);
    expect(events[0]?.payload).toEqual({ email: null, name: "Ada" });
    expect(events[1]?.timestamp).toBe("2026-02-02T00:00:00.000Z");
  });

  it("stands in for the person's id, the same one in every sample", async () => {
    const { events } = await captured([
      registered("c-1", { payload: { email: "a", name: "c-1" } }),
      registered("c-1", { schemaVersion: 2 }),
    ]);
    const [first, second] = events;
    expect(first?.aggregateId).not.toBe("c-1");
    expect(first?.aggregateId).toMatch(/^[a-z]-\d$/);
    expect(first?.payload).toEqual({ email: null, name: first?.aggregateId });
    expect(second?.aggregateId).toBe(first?.aggregateId);
  });

  it("keeps up to perVersion samples of distinct shape, the oldest first", async () => {
    const seeded = [
      registered("c-1"),
      registered("c-2"),
      registered("c-3", { payload: { email: "x", name: "Bo", tags: [] } }),
      registered("c-4", { payload: { email: "x", name: "Bo", tags: ["a"] } }),
      registered("c-5", { payload: { email: "x", name: null } }),
    ];
    const kept = (await captured(seeded, 2)).events;
    expect(kept.map((sample) => sample.payload)).toEqual([
      { email: null, name: "Ada" },
      { email: null, name: "Bo", tags: [] },
    ]);
    expect((await captured(seeded)).events).toHaveLength(4);
  });

  it("leaves out retired types and the events of processes and the runtime", async () => {
    const { events } = await captured([
      registered("c-1"),
      { aggregateType: "customer", aggregateId: "c-1", type: "NoteTaken", payload: { note: "x" } },
      registered("c-2", { schemaVersion: 2, metadata: { system: true } }),
      {
        aggregateType: "process:customer.onboarding",
        aggregateId: "c-1",
        type: "ProcessStarted",
        payload: { state: { note: "x" }, eventId: "e-1" },
      },
    ]);
    expect(events.map(({ type }) => type)).toEqual(["CustomerRegistered"]);
  });

  it("reads past one page of the store", async () => {
    const many = Array.from({ length: 1_005 }, (_, index) =>
      registered(`c-${index}`, { payload: { email: "x", name: "Ada", tags: [`t${index}`] } }),
    );
    expect(
      (await captured([...many, registered("last", { schemaVersion: 2 })])).events,
    ).toHaveLength(2);
  });

  it("refuses a perVersion that is not a positive whole number", async () => {
    for (const perVersion of [0, 1.5, -1]) {
      await expect(captured([], perVersion)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(DEFAULT_SAMPLES_PER_VERSION).toBeGreaterThan(0);
  });
});
