import { describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import type { SealedValue } from "../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../contracts/event.ts";
import type { BoundaApp } from "../kernel/app.ts";
import { categoryOf, isSealed } from "../kernel/personal-data/crypto.ts";
import { markSet } from "../kernel/personal-data/stored-marks.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { ProcessStateArgs } from "../modules/process.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp, type SeededEvent, type SeededMarks } from "./index.ts";
import { stamped } from "./stamped.ts";

const same = ({ state }: { readonly state: object }) => state;

// The customer app today: a registration seals the email, an invoice seals its amount as an
// invoice of the payer it names, and notes are retired.
const registry = stamped({
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Bill the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string()), name: notPersonal(z.string()) }),
          evolve: same,
        },
        invoiceSent: {
          payload: ({ z, person, personal }: EventPayloadArgs) =>
            z.object({
              payerId: person(z.string()),
              amount: personal(z.number(), { category: "invoices" as never }),
            }),
          evolve: same,
        },
      },
      retired: { noteTaken: { retired: true } },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const registered = (customerId: string, rest: Partial<SeededEvent> = {}): SeededEvent => ({
  aggregateType: "customer",
  aggregateId: customerId,
  type: "CustomerRegistered",
  payload: { email: `${customerId}@example.com`, name: "Ada" },
  ...rest,
});

const stored = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 });

const fieldOf = (event: StoredEvent | undefined, field: string): unknown =>
  (event?.payload as Record<string, unknown> | undefined)?.[field];

const exported = async (app: BoundaApp, person: string) =>
  (await app.exportPersonalData(person)).events
    .filter(({ type }) => type !== "PersonalDataForgotten")
    .map(({ type, data }) => ({ type, data }));

describe("createTestApp events with personal data", () => {
  it("seals what a seed's marks name for the person they name, as the version that stored it did", async () => {
    const adapter = memory();
    const { app } = await createTestApp({
      registry,
      adapter,
      events: [
        registered("c-1", { marks: { fields: ["email"] }, person: "c-1" }),
        {
          aggregateType: "customer",
          aggregateId: "c-2",
          type: "InvoiceSent",
          payload: { payerId: "c-1", amount: 30 },
          marks: { person: "payerId", fields: ["amount"], categories: { amount: "invoices" } },
        },
      ],
    });
    const [registration, invoice] = await stored(adapter);
    expect(registration?.person).toBe("c-1");
    expect(isSealed(fieldOf(registration, "email"))).toBe(true);
    expect(categoryOf(fieldOf(registration, "email") as SealedValue)).toBe("default");
    expect(fieldOf(registration, "name")).toBe("Ada");
    expect(invoice?.person).toBe("c-1");
    expect(categoryOf(fieldOf(invoice, "amount") as SealedValue)).toBe("invoices");
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: "c-1@example.com" } },
      { type: "InvoiceSent", data: { amount: 30 } },
    ]);
    // Forgotten before any backfill walk ran: what was sealed at append goes with its key, but for
    // the invoice, which its category's retention keeps.
    await app.forget("c-1");
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: null } },
      { type: "InvoiceSent", data: { amount: 30 } },
    ]);
    await app.stop();
  });

  it("seals on the next boot the seeds a refused boot appended", async () => {
    const adapter = memory();
    const events = [registered("c-1", { marks: { fields: ["email"] }, schemaVersion: 2 })];
    await expect(createTestApp({ registry, adapter, events })).rejects.toThrow(
      "customer.CustomerRegistered was written in schema version 2",
    );
    expect(fieldOf((await stored(adapter))[0], "email")).toBe("c-1@example.com");
    const customer = (registry.aggregates as Record<string, object>).customer;
    const upcast = {
      ...registry,
      aggregates: {
        customer: {
          ...customer,
          upcasts: { customerRegistered: { upcasts: [(payload: object) => payload] } },
        },
      },
    } as unknown as Registry;
    const { app } = await createTestApp({ registry: upcast, adapter, events });
    const [registration] = await stored(adapter);
    expect(registration?.id).toBe("seed-1");
    expect(isSealed(fieldOf(registration, "email"))).toBe(true);
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: "c-1@example.com" } },
    ]);
    await app.stop();
  });

  it("leaves what an earlier boot sealed as it is on a later boot over the store", async () => {
    const adapter = memory();
    const events = [registered("c-1", { marks: { fields: ["email"] } })];
    const first = await createTestApp({ registry, adapter, events });
    await first.app.stop();
    const sealed = fieldOf((await stored(adapter))[0], "email");
    const { app } = await createTestApp({ registry, adapter, events });
    expect(fieldOf((await stored(adapter))[0], "email")).toEqual(sealed);
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: "c-1@example.com" } },
    ]);
    await app.stop();
  });

  it("stores a seed without marks in the clear, naming nobody, for the backfill walk to seal", async () => {
    const adapter = memory();
    const { app } = await createTestApp({ registry, adapter, events: [registered("c-1")] });
    const sets = await (await adapter.createStorage()).eventStore.marksOf({
      aggregateType: "customer",
      type: "CustomerRegistered",
    });
    expect(sets.map(({ marks }) => marks?.fields)).toEqual([["email"]]);
    const [before] = await stored(adapter);
    expect(before?.person).toBeNull();
    expect(fieldOf(before, "email")).toBe("c-1@example.com");
    await app.runUntilIdle();
    const [after] = await stored(adapter);
    expect(after?.person).toBe("c-1");
    expect(isSealed(fieldOf(after, "email"))).toBe(true);
    await app.forget("c-1");
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: null } },
    ]);
    await app.stop();
  });

  it("boots on a seed of a retired type, which it reads as stored, recording what its version marked", async () => {
    const adapter = memory();
    const noted = (customerId: string, marks?: SeededEvent["marks"]): SeededEvent => ({
      aggregateType: "customer",
      aggregateId: customerId,
      type: "NoteTaken",
      payload: { note: "call after five" },
      ...(marks === undefined ? {} : { marks }),
    });
    const { app } = await createTestApp({
      registry,
      adapter,
      events: [noted("c-1", null), noted("c-2", { fields: ["note"] })],
    });
    const [clear, sealed] = await stored(adapter);
    expect(fieldOf(clear, "note")).toBe("call after five");
    expect(isSealed(fieldOf(sealed, "note"))).toBe(true);
    const sets = await (await adapter.createStorage()).eventStore.marksOf({
      aggregateType: "customer",
      type: "NoteTaken",
    });
    expect(sets.map(({ fingerprint }) => fingerprint)).toEqual(
      [null, { person: null, fields: ["note"], categories: {} }].map(
        (marks) =>
          markSet({ aggregateType: "customer", type: "NoteTaken", marks, begins: false })
            .fingerprint,
      ),
    );
    expect(await exported(app, "c-2")).toEqual([
      { type: "NoteTaken", data: { note: "call after five" } },
    ]);
    await app.stop();
  });

  it("records what the version marked of a seed stored under a former name of a retired type", async () => {
    const adapter = memory();
    const renamed = {
      ...registry,
      aggregates: {
        customer: {
          ...registry.aggregates.customer,
          upcasts: { noteTaken: { formerly: ["NoteAdded"] } },
        },
      },
    } as unknown as Registry;
    const { app } = await createTestApp({
      registry: renamed,
      adapter,
      events: [
        {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "NoteAdded",
          payload: { note: "call after five" },
        },
      ],
    });
    const sets = await (await adapter.createStorage()).eventStore.marksOf({
      aggregateType: "customer",
      type: "NoteAdded",
    });
    expect(sets.map(({ fingerprint }) => fingerprint)).toEqual([
      markSet({ aggregateType: "customer", type: "NoteAdded", marks: null, begins: false })
        .fingerprint,
    ]);
    await app.stop();
  });

  it("refuses to boot on a seed of a retired type whose version's module began its stream", async () => {
    const opened = (begins?: boolean): SeededEvent => ({
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "NoteTaken",
      payload: { note: "call after five" },
      ...(begins === undefined ? {} : { begins }),
    });
    await expect(
      createTestApp({ registry, events: [opened(true), registered("c-1")] }),
    ).rejects.toThrow(
      'customer.NoteTaken is retired, but it opened streams of "customer", whose state begin sets up',
    );
    const adapter = memory();
    const { app } = await createTestApp({
      registry,
      adapter,
      events: [opened(false), registered("c-1"), registered("c-2", { begins: true })],
    });
    const begun = async (type: string) =>
      (
        await (
          await adapter.createStorage()
        ).eventStore.marksOf({ aggregateType: "customer", type })
      )
        .filter(({ begins }) => begins)
        .map(({ marks }) => marks);
    expect(await begun("NoteTaken")).toEqual([]);
    // A type the code reads keeps what its older version began with, without marks.
    expect(await begun("CustomerRegistered")).toEqual([null]);
    await app.stop();
  });

  it("records the marks a seed gives a type the code reads before those the start records", async () => {
    const adapter = memory();
    const { app } = await createTestApp({
      registry,
      adapter,
      events: [registered("c-1", { marks: { fields: ["email", "name", "phone"] } })],
    });
    const sets = await (await adapter.createStorage()).eventStore.marksOf({
      aggregateType: "customer",
      type: "CustomerRegistered",
    });
    expect(sets.map(({ marks }) => marks?.fields)).toEqual([["email", "name", "phone"], ["email"]]);
    const [registration] = await stored(adapter);
    expect(isSealed(fieldOf(registration, "name"))).toBe(true);
    // A marked field the payload lacks stays absent.
    expect(registration?.payload).not.toHaveProperty("phone");
    expect(await exported(app, "c-1")).toEqual([
      { type: "CustomerRegistered", data: { email: "c-1@example.com", name: "Ada" } },
    ]);
    await app.stop();
  });
});

describe("createTestApp events of a process's stream with personal data", () => {
  const steps: object[] = [];

  // A customer's onboarding, whose state names the customer and seals their email.
  const onboarding = stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: { customerRegistered: { evolve: same }, customerVerified: { evolve: same } },
        commands: {
          verifyCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: { customerVerified: () => unknown } }) => [
                events.customerVerified(),
              ],
            },
          },
        },
        policies: {},
        processes: {
          onboarding: {
            module: {
              config: ({ events }: { events: { customer: Record<string, string> } }) => ({
                startedBy: [events.customer.CustomerRegistered],
              }),
              state: ({ z, person, personal }: ProcessStateArgs) =>
                z.object({
                  customerId: person(z.string()).nullable().default(null),
                  email: personal(z.string()).nullable().default(null),
                }),
            },
            handlers: {
              customer: {
                customerVerified: {
                  handler: ({ state }: { state: object }) => {
                    steps.push(state);
                  },
                },
              },
            },
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);

  it("seals what a seed's marks name in the state for the person it names, records them for its type, and hands the next step the state opened", async () => {
    const adapter = memory();
    const { app } = await createTestApp({
      registry: onboarding,
      adapter,
      events: [
        {
          aggregateType: "process:customer.onboarding",
          aggregateId: "c-1",
          type: "ProcessStarted",
          payload: { state: { customerId: "c-1", email: "c-1@example.com" }, eventId: "e-1" },
          marks: { person: "customerId", fields: ["email"] },
        },
      ],
    });
    const [started] = await stored(adapter);
    const state = fieldOf(started, "state") as Record<string, unknown>;
    expect(started?.person).toBe("c-1");
    expect(state.customerId).toBe("c-1");
    expect(isSealed(state.email)).toBe(true);
    // The seed's set and the start's, which records the same for every type that carries the state.
    expect(
      (await (await adapter.createStorage()).eventStore.marksOf())
        .filter(({ aggregateType }) => aggregateType.startsWith("process:"))
        .map(({ aggregateType, type, marks }) => [
          aggregateType,
          type,
          marks?.person,
          marks?.fields,
        ])
        .sort(),
    ).toEqual(
      ["ProcessDeadlineReached", "ProcessHandled", "ProcessStarted", "ProcessTimedOut"].map(
        (type) => ["process:customer.onboarding", type, "customerId", ["email"]],
      ),
    );

    await (
      app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
    ).verifyCustomer?.({ customerId: "c-1" });
    await app.runUntilIdle();

    expect(steps).toEqual([{ customerId: "c-1", email: "c-1@example.com" }]);
    await app.stop();
  });

  it("seals each value its marks name beside a field that holds nothing, and names nobody for a state that holds nothing personal", async () => {
    const adapter = memory();
    const started = (aggregateId: string, state: object, marks: SeededMarks): SeededEvent => ({
      aggregateType: "process:customer.onboarding",
      aggregateId,
      type: "ProcessStarted",
      payload: { state, eventId: `e-${aggregateId}` },
      marks,
    });
    const { app } = await createTestApp({
      registry: onboarding,
      adapter,
      events: [
        started(
          "c-2",
          { customerId: "c-2", phone: null, email: "c-2@example.com" },
          { person: "customerId", fields: ["phone", "email"] },
        ),
        started("c-3", { email: null }, { fields: ["email"] }),
      ],
    });
    const [named, nobody] = await stored(adapter);
    const state = fieldOf(named, "state") as Record<string, unknown>;
    expect(named?.person).toBe("c-2");
    expect(state.phone).toBeNull();
    expect(isSealed(state.email)).toBe(true);
    expect(nobody?.person).toBeNull();
    expect(fieldOf(nobody, "state")).toEqual({ email: null });
    await app.stop();
  });
});
