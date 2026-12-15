import { describe, expect, it } from "vitest";
import { pendingEvent, testCommand, testContext } from "../../adapter/testing/fixtures.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp, type SeededEvent } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type CapturedSamples, DEFAULT_SAMPLES_PER_VERSION } from "./capture.ts";
import { checkStoredSamples } from "./check.ts";
import { STORED_SAMPLES_FORMAT, STORED_SAMPLES_VERSION } from "./format.ts";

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
      commands: {
        greetCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), greeting: notPersonal(z.string()) }),
            handler: () => [],
          },
          upcasts: { upcasts: [(payload: object) => payload] },
        },
        remindCustomer: {
          module: {
            payload: ({ z, personal, person, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                contact: person(z.string()),
                note: personal(z.string()).optional(),
              }),
            handler: () => [],
          },
        },
        noteCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                note: personal(z.string()).optional(),
              }),
            handler: () => [],
          },
        },
        // Its first version named the contact in `who`, which its marks never named.
        contactCustomer: {
          module: {
            payload: ({ z, person, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), contact: person(z.string()) }),
            handler: () => [],
          },
          upcasts: {
            upcasts: [
              ({ who, ...rest }: { readonly who?: string }) => {
                if (who === undefined) throw new Error("No contact to lift");
                return { ...rest, contact: who };
              },
            ],
          },
        },
        // Its first version named the customer by the stream's id.
        callCustomer: {
          module: {
            payload: ({ z, person, notPersonal }: CommandPayloadArgs) =>
              z.object({ reason: notPersonal(z.string()), contact: person(z.string()) }),
            handler: () => [],
          },
          upcasts: {
            upcasts: [
              (payload: object, { aggregateId }: { readonly aggregateId: string }) => ({
                ...payload,
                contact: aggregateId,
              }),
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
            state: ({ z, personal, notPersonal }: ProcessStateArgs) =>
              z.object({
                note: notPersonal(z.string()).default(""),
                email: personal(z.string()).optional(),
              }),
          },
          stateUpcasts: { upcasts: [(state: object) => state] },
          handlers: {},
        },
      },
    },
    // Marked after members joined: `mail` was written in the clear, and the first versions of
    // `NoteLeft`, of the welcome's state and of `MessageMember` called their fields otherwise.
    member: {
      state: { initialState: {} },
      events: {
        memberJoined: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ mail: personal(z.string()) }),
          evolve: same,
        },
        noteLeft: {
          payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
            z.object({
              note: notPersonal(z.string()),
              contact: person(z.string()),
              phone: personal(z.string()).optional(),
            }),
          evolve: same,
        },
        // Its first version called `mail` `email` and `city` `place`, which some records lack.
        memberMoved: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              mail: personal(z.string()),
              city: notPersonal(z.string()),
              memberId: notPersonal(z.string()).optional(),
            }),
          evolve: same,
        },
      },
      upcasts: {
        memberMoved: {
          upcasts: [
            ({ email, place, ...rest }: { readonly email?: string; readonly place?: string }) => {
              if (typeof place !== "string") throw new Error("No place to lift");
              return { ...rest, mail: email, city: place };
            },
          ],
        },
        noteLeft: {
          upcasts: [
            ({ who, tel, ...rest }: { readonly who?: string; readonly tel?: string }) => ({
              ...rest,
              contact: who,
              ...(tel === undefined ? {} : { phone: tel }),
            }),
          ],
        },
      },
      commands: {
        messageMember: {
          module: {
            payload: ({ z, personal }: CommandPayloadArgs) =>
              z.object({ text: personal(z.string()) }),
            handler: () => [],
          },
          upcasts: {
            upcasts: [({ body, ...rest }: { readonly body?: string }) => ({ ...rest, text: body })],
          },
        },
      },
      policies: {},
      processes: {
        welcome: {
          module: {
            config: ({ events }: { events: { member: Record<string, string> } }) => ({
              startedBy: [events.member.NoteLeft],
            }),
            state: ({ z, personal, notPersonal }: ProcessStateArgs) =>
              z.object({
                note: notPersonal(z.string()).default(""),
                phone: personal(z.string()).optional(),
              }),
          },
          stateUpcasts: {
            upcasts: [
              ({ tel, ...rest }: { readonly tel?: string }) => ({
                ...rest,
                ...(tel === undefined ? {} : { phone: tel }),
              }),
            ],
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

const captured = async (
  events: readonly SeededEvent[],
  perVersion?: number,
  adapter: ReturnType<typeof memory> = memory(),
) => {
  const { app } = await createTestApp({ registry, adapter, events });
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
      registered("c-1", { schemaVersion: 2, timestamp: new Date("2026-02-02T00:00:00.000Z") }),
    ]);
    expect(events.map(({ type, schemaVersion }) => [type, schemaVersion])).toEqual([
      ["CustomerRegistered", 1],
      ["CustomerRegistered", 2],
    ]);
    expect(events[0]?.payload).toEqual({ email: null, name: "Ada" });
    expect(events.map(({ version }) => version)).toEqual([1, 2]);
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
    await expect(captured([], 0)).rejects.toMatchObject({
      message: "Invalid capture of stored samples",
      issues: [{ path: ["perVersion"], message: "Expected a positive whole number" }],
    });
    expect(DEFAULT_SAMPLES_PER_VERSION).toBeGreaterThan(0);
  });

  it("keeps process lifecycle events out of events and their state in processStates", async () => {
    const unmarked = (type: string, state: object, rest: Partial<SeededEvent> = {}) => ({
      aggregateType: "process:customer.onboarding",
      aggregateId: "c-1",
      type,
      payload: { state, eventId: "e-1" },
      ...rest,
    });
    const lifecycle = (type: string, state: object) =>
      unmarked(type, state, { marks: { fields: ["email"] }, person: "c-1" });
    const { events, processStates } = await captured([
      registered("c-1"),
      {
        ...lifecycle("ProcessStarted", { note: "c-1", email: "a@b.c" }),
        timestamp: new Date("2026-03-03T00:00:00.000Z"),
      },
      lifecycle("ProcessHandled", { note: "c-1", email: "a@b.c" }),
      unmarked("ProcessHandled", { note: "x" }),
      unmarked("ProcessHandled", { note: "y" }, { schemaVersion: 2 }),
      {
        aggregateType: "process:customer.onboarding",
        aggregateId: "c-1",
        type: "ProcessCompleted",
        payload: { eventId: "e-1" },
      },
    ]);
    expect(events.map(({ type }) => type)).toEqual(["CustomerRegistered"]);
    expect(
      processStates.map(({ aggregateType, process, schemaVersion }) => [
        aggregateType,
        process,
        schemaVersion,
      ]),
    ).toEqual([
      ["customer", "onboarding", 1],
      ["customer", "onboarding", 1],
      ["customer", "onboarding", 2],
    ]);
    const [first, plain, newer] = processStates;
    expect(first).toMatchObject({
      type: "ProcessStarted",
      aggregateId: expect.stringMatching(/^[a-z]-\d$/),
      version: 1,
      timestamp: "2026-03-03T00:00:00.000Z",
    });
    expect(first?.state).toEqual({ note: expect.stringMatching(/^[a-z]-\d$/), email: null });
    expect(plain?.state).toEqual({ note: "x" });
    expect(newer?.state).toEqual({ note: "y" });
  });

  it("leaves out a lifecycle event that carries no state where its type carries one", async () => {
    const adapter = memory();
    await (await adapter.createStorage()).eventStore.append({
      aggregateType: "process:customer.onboarding",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "process:customer.onboarding",
          aggregateId: "c-1",
          version: 1,
          type: "ProcessHandled",
          payload: { eventId: "e-1" },
        }),
      ],
    });
    expect((await captured([], undefined, adapter)).processStates).toEqual([]);
  });

  it("stands in for an event's aggregate though its payload holds nothing personal, and for a process instance only while its state does", async () => {
    const { events, processStates } = await captured([
      {
        aggregateType: "customer",
        aggregateId: "c-1",
        type: "CustomerRegistered",
        payload: { name: "Ada" },
      },
      {
        aggregateType: "process:customer.onboarding",
        aggregateId: "i-1",
        type: "ProcessStarted",
        payload: { state: { note: "x" }, eventId: "e-1" },
      },
    ]);
    expect(events[0]?.aggregateId).toMatch(/^[a-z]-\d$/);
    expect(events[0]?.aggregateId).not.toBe("c-1");
    expect(processStates[0]?.aggregateId).toBe("i-1");
  });

  it("keeps the scheduled command of a shape scheduled earliest, the first by key of those scheduled as early", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    const schedule = (dedupeKey: string, schemaVersion: number, day: string, greeting: string) =>
      scheduler.schedule({
        dedupeKey,
        command: {
          ...testCommand("c-1", { customerId: "c-1", greeting }),
          type: "GreetCustomer",
        },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date(`2026-02-${day}T00:00:00.000Z`),
        schemaVersion,
        context: testContext,
      });
    await schedule("v1-a", 1, "02", "later");
    await schedule("v1-b", 1, "01", "earliest");
    await schedule("v2-a", 2, "01", "earliest");
    await schedule("v2-b", 2, "02", "later");
    await schedule("v3-a", 3, "01", "first");
    await schedule("v3-b", 3, "01", "second");
    const { scheduledCommands } = await captured([], undefined, adapter);
    expect(
      scheduledCommands.map(({ schemaVersion, timestamp, payload }) => [
        schemaVersion,
        timestamp,
        (payload as { readonly greeting: string }).greeting,
      ]),
    ).toEqual([
      [1, "2026-02-01T00:00:00.000Z", "earliest"],
      [2, "2026-02-01T00:00:00.000Z", "earliest"],
      [3, "2026-02-01T00:00:00.000Z", "first"],
    ]);
  });

  it("keeps scheduled commands as stored, standing in for the persons they name", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    const schedule = (dedupeKey: string, schemaVersion: number, type = "GreetCustomer") =>
      scheduler.schedule({
        dedupeKey,
        command: {
          ...testCommand("c-1", { customerId: "c-1", greeting: "hi" }),
          type,
        },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        schemaVersion,
        context: testContext,
        persons: [{ person: "c-1", fingerprint: null }],
      });
    await scheduler.schedule({
      dedupeKey: "sealed",
      command: {
        ...testCommand("c-1", {
          customerId: "c-1",
          greeting: {
            $personal: { person: "c-1", key: "k", iv: "i", data: "x" },
          },
        }),
        type: "GreetCustomer",
      },
      executeAt: new Date("2026-03-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      schemaVersion: 3,
      context: testContext,
      persons: [{ person: "c-1", fingerprint: "f" }],
    });
    await schedule("a", 1);
    await schedule("b", 1);
    await schedule("c", 2);
    await schedule("d", 1, "RemovedCommand");
    const { scheduledCommands } = await captured([], undefined, adapter);
    expect(scheduledCommands.map(({ type, schemaVersion }) => [type, schemaVersion])).toEqual([
      ["GreetCustomer", 1],
      ["GreetCustomer", 2],
      ["GreetCustomer", 3],
    ]);
    expect(scheduledCommands[2]?.payload).toEqual({
      customerId: scheduledCommands[2]?.aggregateId,
      greeting: null,
    });
    const [first] = scheduledCommands;
    expect(first?.aggregateId).not.toBe("c-1");
    expect(first?.payload).toEqual({ customerId: first?.aggregateId, greeting: "hi" });
    expect(first?.timestamp).toBe("2026-02-01T00:00:00.000Z");
  });

  it("stands in for the person a scheduled command's marks name, though it seals nothing", async () => {
    const contact = "cus_4fGh7JkL9mNp2QrS";
    const adapter = memory();
    await (await adapter.createStorage()).scheduler.schedule({
      dedupeKey: "unreadable",
      command: { ...testCommand("c-3", null), type: "RemindCustomer" },
      executeAt: new Date("2026-03-01T00:00:00.000Z"),
      scheduledAt: new Date("2025-12-01T00:00:00.000Z"),
      schemaVersion: 1,
      context: testContext,
    });
    const { app } = await createTestApp({ registry, adapter });
    try {
      const { remindCustomer, noteCustomer } = app.commands;
      if (remindCustomer === undefined || noteCustomer === undefined) throw new Error("no command");
      await remindCustomer({ customerId: "c-1", contact }, { delay: "1h" });
      await noteCustomer({ customerId: "c-2" }, { delay: "1h" });
      const { scheduledCommands } = await app.captureStoredSamples();
      const [unreadable, remind] = scheduledCommands.filter(
        ({ type }) => type === "RemindCustomer",
      );
      const note = scheduledCommands.find(({ type }) => type === "NoteCustomer");
      expect(remind?.aggregateId).toBe("c-1");
      expect(remind?.payload).toEqual({
        customerId: "c-1",
        contact: expect.stringMatching(/^cus_[0-9A-Za-z]{16}$/),
      });
      expect(JSON.stringify(remind)).not.toContain(contact);
      expect(note?.aggregateId).not.toBe("c-2");
      expect(note?.payload).toEqual({ customerId: note?.aggregateId });
      expect(unreadable).toMatchObject({ aggregateId: "c-3", payload: null });
    } finally {
      await app.stop();
    }
  });

  describe("a scheduled command stored in an older shape", () => {
    const contact = "cus_4fGh7JkL9mNp2QrS";

    // Scheduled with `payload` as its first version wrote it, sealing nothing.
    const scheduledAsStored = async (type: string, aggregateId: string, payload: object) => {
      const adapter = memory();
      await (await adapter.createStorage()).scheduler.schedule({
        dedupeKey: type,
        command: { ...testCommand(aggregateId, payload), type },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        schemaVersion: 1,
        context: testContext,
      });
      return adapter;
    };

    it("stands in for the person its current shape names in a field its stored one calls otherwise", async () => {
      const adapter = await scheduledAsStored("ContactCustomer", "c-1", {
        customerId: "c-1",
        who: contact,
      });
      const samples = await captured([registered(contact)], undefined, adapter);
      expect(JSON.stringify(samples)).not.toContain(contact);
      const standIn = samples.events[0]?.aggregateId;
      expect(standIn).toMatch(/^cus_[0-9A-Za-z]{16}$/);
      expect(samples.scheduledCommands).toEqual([
        {
          type: "ContactCustomer",
          schemaVersion: 1,
          aggregateId: "c-1",
          timestamp: "2026-02-01T00:00:00.000Z",
          payload: { customerId: "c-1", who: standIn },
        },
      ]);
    });

    it("stands in for the person its current shape names whom its stored one named by the stream", async () => {
      const adapter = await scheduledAsStored("CallCustomer", contact, { reason: "late" });
      const samples = await captured([registered(contact)], undefined, adapter);
      expect(JSON.stringify(samples)).not.toContain(contact);
      const standIn = samples.events[0]?.aggregateId;
      expect(standIn).toMatch(/^cus_[0-9A-Za-z]{16}$/);
      expect(samples.scheduledCommands).toEqual([
        {
          type: "CallCustomer",
          schemaVersion: 1,
          aggregateId: standIn,
          timestamp: "2026-02-01T00:00:00.000Z",
          payload: { reason: "late" },
        },
      ]);
    });

    it("stands in for the person its stored shape names where its upcasts put another", async () => {
      const adapter = await scheduledAsStored("CallCustomer", "c-9", { reason: "late", contact });
      const { scheduledCommands } = await captured([], undefined, adapter);
      expect(JSON.stringify(scheduledCommands)).not.toContain(contact);
      const [call] = scheduledCommands;
      expect(call?.aggregateId).toMatch(/^[a-z]-\d$/);
      expect(call?.payload).toEqual({
        reason: "late",
        contact: expect.stringMatching(/^cus_[0-9A-Za-z]{16}$/),
      });
    });

    it("keeps one its upcasts throw on, reading its person in its stored shape", async () => {
      const adapter = await scheduledAsStored("ContactCustomer", "c-1", {
        customerId: "c-1",
        contact,
      });
      const { scheduledCommands } = await captured([], undefined, adapter);
      expect(scheduledCommands).toEqual([
        {
          type: "ContactCustomer",
          schemaVersion: 1,
          aggregateId: "c-1",
          timestamp: "2026-02-01T00:00:00.000Z",
          payload: { customerId: "c-1", contact: expect.stringMatching(/^cus_[0-9A-Za-z]{16}$/) },
        },
      ]);
      expect(JSON.stringify(scheduledCommands)).not.toContain(contact);
    });
  });

  it("keeps the scheduled commands scheduled earliest, whatever their keys and times to run", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    // Each tag is a key of its own, so every payload has a shape of its own.
    const schedule = (dedupeKey: string, scheduledAt: string, executeAt: string, tag: string) =>
      scheduler.schedule({
        dedupeKey,
        command: { ...testCommand("c-1", { [tag]: "x" }), type: "GreetCustomer" },
        executeAt: new Date(executeAt),
        scheduledAt: new Date(scheduledAt),
        schemaVersion: 1,
        context: testContext,
      });
    await schedule("a", "2026-02-03T00:00:00.000Z", "2026-03-01T00:00:00.000Z", "newest");
    await schedule("b", "2026-02-01T00:00:00.000Z", "2026-03-03T00:00:00.000Z", "oldest");
    await schedule("c", "2026-02-02T00:00:00.000Z", "2026-03-02T00:00:00.000Z", "middle");
    const { scheduledCommands } = await captured([], 2, adapter);
    expect(scheduledCommands.map(({ payload }) => Object.keys(payload as object))).toEqual([
      ["oldest"],
      ["middle"],
    ]);
  });

  it("leaves out the state of a process the code has since retired", async () => {
    const adapter = memory();
    const lifecycle = {
      aggregateType: "process:customer.onboarding",
      aggregateId: "c-1",
      type: "ProcessStarted",
      payload: { state: { note: "x" }, eventId: "e-1" },
    };
    const current = await createTestApp({ registry, adapter, events: [lifecycle] });
    try {
      expect((await current.app.captureStoredSamples()).processStates).toHaveLength(1);
    } finally {
      await current.app.stop();
    }
    const retiredRegistry = stamped({
      aggregates: {
        customer: {
          ...(registry.aggregates as unknown as Record<string, object>).customer,
          processes: {},
          retiredProcesses: { onboarding: { retired: true } },
        },
      },
      readModels: {},
    } as unknown as Registry);
    const retired = await createTestApp({ registry: retiredRegistry, adapter });
    try {
      expect((await retired.app.captureStoredSamples()).processStates).toEqual([]);
    } finally {
      await retired.app.stop();
    }
  });

  it("breaks a tie of age between scheduled commands of different shapes by dedupe key", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    const schedule = (dedupeKey: string, scheduledAt: string, tag: string) =>
      scheduler.schedule({
        dedupeKey,
        command: { ...testCommand(dedupeKey, { [tag]: "x" }), type: "GreetCustomer" },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date(scheduledAt),
        schemaVersion: 1,
        context: testContext,
      });
    // Shape X is first seen at t2 under "a", then older at t1 under "d"; shape Y is at t1 under "b".
    await schedule("a", "2026-02-02T00:00:00.000Z", "x");
    await schedule("b", "2026-02-01T00:00:00.000Z", "y");
    await schedule("d", "2026-02-01T00:00:00.000Z", "x");
    const { scheduledCommands } = await captured([], 1, adapter);
    expect(scheduledCommands.map(({ aggregateId }) => aggregateId)).toEqual(["b"]);
  });

  it("keeps the oldest shapes when more arrive than are kept, youngest first", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    for (const [dedupeKey, day] of [
      ["a", "05"],
      ["b", "04"],
      ["c", "03"],
      ["d", "02"],
      ["e", "01"],
    ] as const) {
      await scheduler.schedule({
        dedupeKey,
        command: { ...testCommand("c-1", { [dedupeKey]: "x" }), type: "GreetCustomer" },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date(`2026-02-${day}T00:00:00.000Z`),
        schemaVersion: 1,
        context: testContext,
      });
    }
    const { scheduledCommands } = await captured([], 2, adapter);
    expect(scheduledCommands.map(({ payload }) => Object.keys(payload as object))).toEqual([
      ["e"],
      ["d"],
    ]);
  });

  it("reads past one page of scheduled commands", async () => {
    const adapter = memory();
    const scheduler = (await adapter.createStorage()).scheduler;
    for (let index = 0; index < 1_005; index += 1) {
      await scheduler.schedule({
        dedupeKey: `k-${String(index).padStart(5, "0")}`,
        command: { ...testCommand("c-1", { n: index }), type: "GreetCustomer" },
        executeAt: new Date("2026-03-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        schemaVersion: index === 1_004 ? 2 : 1,
        context: testContext,
      });
    }
    expect((await captured([], 1, adapter)).scheduledCommands).toHaveLength(2);
  });
});

describe("captureStoredSamples, before the backfill seals a record under today's marks", () => {
  const person = "cus_4fGh7JkL9mNp2QrS";
  const mail = "ada@example.com";
  const phone = "+34600111222";

  const scheduledAsStored = async (
    adapter: ReturnType<typeof memory>,
    type: string,
    aggregateId: string,
    payload: object,
  ) =>
    (await adapter.createStorage()).scheduler.schedule({
      dedupeKey: type,
      command: { ...testCommand(aggregateId, payload), type },
      executeAt: new Date("2099-01-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      schemaVersion: 1,
      context: testContext,
    });

  const readable = (samples: CapturedSamples) =>
    checkStoredSamples({
      registry,
      samples: { ...samples, format: STORED_SAMPLES_FORMAT, version: STORED_SAMPLES_VERSION },
    });

  const joined = (rest: Partial<SeededEvent> = {}): SeededEvent => ({
    aggregateType: "member",
    aggregateId: person,
    type: "MemberJoined",
    payload: { mail },
    ...rest,
  });

  const welcome = (type: string, state: object, schemaVersion: number): SeededEvent => ({
    aggregateType: "process:member.welcome",
    aggregateId: person,
    type,
    payload: { state, eventId: "e-1" },
    schemaVersion,
  });

  it("leaves out a value written before its field was marked personal, and stands in for whom it names", async () => {
    const samples = await captured([
      joined(),
      {
        aggregateType: "member",
        aggregateId: "m-2",
        type: "NoteLeft",
        payload: { note: "hi", contact: person },
        schemaVersion: 2,
        marks: { person: "contact", fields: [] },
        person,
      },
    ]);
    expect(JSON.stringify(samples)).not.toContain(mail);
    expect(JSON.stringify(samples)).not.toContain(person);
    const [member, note] = samples.events;
    expect(member).toMatchObject({
      type: "MemberJoined",
      schemaVersion: 1,
      payload: { mail: null },
    });
    expect(member?.aggregateId).toMatch(/^cus_[0-9A-Za-z]{16}$/);
    expect(note?.payload).toEqual({ note: "hi", contact: member?.aggregateId });
    expect(readable(samples)).toEqual([]);
  });

  it("stands in for the person its current shape names in a field its stored one calls otherwise, and leaves out what it marks there", async () => {
    const samples = await captured([
      joined({ marks: { fields: ["mail"] }, person }),
      {
        aggregateType: "member",
        aggregateId: "m-2",
        type: "NoteLeft",
        payload: { note: "hi", who: person, tel: phone },
      },
    ]);
    expect(JSON.stringify(samples)).not.toContain(person);
    expect(JSON.stringify(samples)).not.toContain(phone);
    const [member, note] = samples.events;
    expect(member?.aggregateId).toMatch(/^cus_[0-9A-Za-z]{16}$/);
    expect(note).toMatchObject({
      type: "NoteLeft",
      schemaVersion: 1,
      aggregateId: "m-2",
      payload: { note: "hi", who: member?.aggregateId, tel: null },
    });
    expect(readable(samples)).toEqual([]);
  });

  it("leaves out every value but the ids of whom it names of one its upcasts throw on, where its type marks a field", async () => {
    const other = "bo@example.com";
    const moved = (payload: object): SeededEvent => ({
      aggregateType: "member",
      aggregateId: person,
      type: "MemberMoved",
      payload,
    });
    const samples = await captured([
      moved({ email: mail, place: "Bilbao" }),
      moved({ email: other, memberId: person }),
    ]);
    expect(JSON.stringify(samples)).not.toContain(mail);
    expect(JSON.stringify(samples)).not.toContain(other);
    expect(JSON.stringify(samples)).not.toContain(person);
    const [read, unread] = samples.events;
    expect(read?.payload).toEqual({ email: null, place: "Bilbao" });
    expect(unread?.payload).toEqual({ email: null, memberId: read?.aggregateId });
    expect(readable(samples)).toMatchObject([
      { kind: "event", type: "MemberMoved", schemaVersion: 1, index: 1, reason: "upcast" },
    ]);
  });

  it("leaves out what a process state holds in fields marked since, in its stored shape and in its current one", async () => {
    const samples = await captured([
      welcome("ProcessStarted", { note: "hi", tel: phone }, 1),
      welcome("ProcessHandled", { note: "hey", phone }, 2),
    ]);
    expect(JSON.stringify(samples)).not.toContain(person);
    expect(JSON.stringify(samples)).not.toContain(phone);
    const [older, current] = samples.processStates;
    expect(older).toMatchObject({ schemaVersion: 1, state: { note: "hi", tel: null } });
    expect(current).toMatchObject({ schemaVersion: 2, state: { note: "hey", phone: null } });
    expect(older?.aggregateId).toMatch(/^cus_[0-9A-Za-z]{16}$/);
    expect(current?.aggregateId).toBe(older?.aggregateId);
    expect(readable(samples)).toEqual([]);
  });

  it("leaves out what a scheduled command holds in fields marked since, in its stored shape and in its current one", async () => {
    const adapter = memory();
    await scheduledAsStored(adapter, "NoteCustomer", "c-2", { customerId: "c-2", note: mail });
    await scheduledAsStored(adapter, "MessageMember", person, { body: phone });
    const samples = await captured([], undefined, adapter);
    expect(JSON.stringify(samples)).not.toContain(mail);
    expect(JSON.stringify(samples)).not.toContain(phone);
    expect(JSON.stringify(samples)).not.toContain(person);
    const message = samples.scheduledCommands.find(({ type }) => type === "MessageMember");
    const note = samples.scheduledCommands.find(({ type }) => type === "NoteCustomer");
    expect(message).toMatchObject({ schemaVersion: 1, payload: { body: null } });
    expect(note?.payload).toEqual({ customerId: note?.aggregateId, note: null });
    expect(readable(samples)).toEqual([]);
  });

  it("captures the same file once the backfill has sealed what it captured", async () => {
    const adapter = memory();
    await scheduledAsStored(adapter, "NoteCustomer", person, { customerId: "c-2", note: mail });
    const { app } = await createTestApp({
      registry,
      adapter,
      events: [joined(), welcome("ProcessStarted", { note: "hi", phone }, 2)],
    });
    try {
      const before = await app.captureStoredSamples();
      await app.runUntilIdle();
      const after = await app.captureStoredSamples();
      expect(JSON.stringify(before)).not.toContain(person);
      expect(after).toEqual(before);
      expect(readable(before)).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  it("stands in for whom an older shape names once the backfill has written it in its current one", async () => {
    const { app } = await createTestApp({
      registry,
      events: [
        joined({ marks: { fields: ["mail"] }, person }),
        {
          aggregateType: "member",
          aggregateId: "m-2",
          type: "NoteLeft",
          payload: { note: "hi", who: person, tel: phone },
        },
      ],
    });
    try {
      const before = await app.captureStoredSamples();
      await app.runUntilIdle();
      const after = await app.captureStoredSamples();
      const standIn = before.events[0]?.aggregateId;
      expect(before.events[1]?.payload).toEqual({ note: "hi", who: standIn, tel: null });
      expect(after.events[0]?.aggregateId).toBe(standIn);
      expect(after.events[1]).toMatchObject({
        type: "NoteLeft",
        schemaVersion: 2,
        payload: { note: "hi", contact: standIn, phone: null },
      });
      expect(JSON.stringify(after)).not.toContain(person);
      expect(JSON.stringify(after)).not.toContain(phone);
    } finally {
      await app.stop();
    }
  });
});
