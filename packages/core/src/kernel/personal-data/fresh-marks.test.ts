import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { retiredNote, retiredNoteMarks, retiredNoteRegistry } from "../test-support.ts";
import { personOfEventNow, withFreshMarks } from "./fresh-marks.ts";
import { personOfEvent } from "./persons.ts";
import { marksSetFingerprint } from "./stored-marks.ts";

const setUp = async () => {
  const storage = await memory().createStorage();
  const aggregates = buildAggregates({ registry: retiredNoteRegistry, ports: {} });
  return { storage, ...(await retiredNoteMarks(storage.eventStore, aggregates)) };
};

describe("personOfEventNow", () => {
  it("names a retired type's person as the sets the store holds now name them, not as a start read them", async () => {
    const { storage, started, moved } = await setUp();
    const now = () =>
      personOfEventNow({ eventStore: storage.eventStore, aggregates: started, event: retiredNote });
    expect(await now()).toBe("a-1");
    await moved();
    expect(personOfEvent({ aggregates: started, event: retiredNote })).toBe("a-1");
    expect(await now()).toBe("o-1");
  });

  it("reads the sets the store holds now beside an aggregate that retires nothing", async () => {
    const storage = await memory().createStorage();
    const registry = {
      ...retiredNoteRegistry,
      aggregates: {
        ...retiredNoteRegistry.aggregates,
        invoice: {
          events: { invoiceIssued: { evolve: () => ({}) } },
          commands: {},
          policies: {},
          processes: {},
        },
      },
    } as unknown as Registry;
    const { started, moved } = await retiredNoteMarks(
      storage.eventStore,
      buildAggregates({ registry, ports: {} }),
    );
    await moved();
    expect(
      await personOfEventNow({
        eventStore: storage.eventStore,
        aggregates: started,
        event: retiredNote,
      }),
    ).toBe("o-1");
  });

  it("reads nothing for a type that is not retired, nor for an aggregate the app does not know", async () => {
    const { started } = await setUp();
    const unread = {
      marksOf: () => Promise.reject(new Error("read")),
      types: () => Promise.reject(new Error("read")),
      lineageNames: () => Promise.reject(new Error("read")),
    };
    const of = (event: typeof retiredNote) =>
      personOfEventNow({ eventStore: unread, aggregates: started, event });
    expect(await of({ ...retiredNote, type: "OrderPlaced" })).toBeNull();
    expect(await of({ ...retiredNote, aggregateType: "invoice" })).toBeNull();
  });
});

describe("withFreshMarks", () => {
  const unread = {
    marksOf: () => Promise.reject(new Error("read")),
    types: () => Promise.reject(new Error("read")),
    lineageNames: () => Promise.reject(new Error("read")),
  };
  const order = {
    events: { orderPlaced: { evolve: () => ({}) } },
    commands: {},
    policies: {},
    processes: {},
  };
  const built = (registry: object) =>
    buildAggregates({
      registry: { aggregates: { order }, readModels: {}, ...registry } as unknown as Registry,
      ports: {},
    });

  it("reads the store for a registry that retires an aggregate or a process alone, and not for one that retires nothing", async () => {
    for (const registry of [
      { retiredAggregates: { basket: { state: { retired: true } } } },
      { aggregates: { order: { ...order, retiredProcesses: { reminder: { retired: true } } } } },
    ]) {
      await expect(
        withFreshMarks({ eventStore: unread, aggregates: built(registry) }),
      ).rejects.toThrow("read");
    }
    const none = built({});
    expect(await withFreshMarks({ eventStore: unread, aggregates: none })).toBe(none);
  });

  it("refuses an upcast that cannot read null in a field a set the store recorded since marks", async () => {
    const storage = await memory().createStorage();
    const order = retiredNoteRegistry.aggregates.order as object;
    const registry = {
      ...retiredNoteRegistry,
      aggregates: {
        order: {
          ...order,
          upcasts: {
            orderPlaced: { upcasts: [({ tag }: { tag: string }) => ({ tag: tag.trim() })] },
          },
        },
      },
    } as unknown as Registry;
    const { started } = await retiredNoteMarks(
      storage.eventStore,
      buildAggregates({ registry, ports: {} }),
    );
    const fresh = () => withFreshMarks({ eventStore: storage.eventStore, aggregates: started });
    await expect(fresh()).resolves.toBeDefined();

    // Code that marks the tag records it.
    const marks = { person: null, fields: ["tag"], categories: { tag: "default" } };
    await storage.eventStore.recordMarks({
      marks: [
        {
          aggregateType: "order",
          type: "OrderPlaced",
          fingerprint: marksSetFingerprint(marks),
          marks,
        },
      ],
      at: "2026-01-02T00:00:00.000Z",
    });

    await expect(fresh()).rejects.toThrow(
      'An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n- order.OrderPlaced: its upcaster from version 1 throws when "tag" is null in an event stored in version 1',
    );
  });
});
