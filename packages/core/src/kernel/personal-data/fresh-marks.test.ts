import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { retiredNote, retiredNoteMarks, retiredNoteRegistry } from "../test-support.ts";
import { personOfEventNow } from "./fresh-marks.ts";
import { personOfEvent } from "./persons.ts";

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

  it("reads nothing for a type that is not retired, nor for an aggregate the app does not know", async () => {
    const { started } = await setUp();
    const unread = {
      marksOf: () => Promise.reject(new Error("read")),
      types: () => Promise.reject(new Error("read")),
    };
    const of = (event: typeof retiredNote) =>
      personOfEventNow({ eventStore: unread, aggregates: started, event });
    expect(await of({ ...retiredNote, type: "OrderPlaced" })).toBeNull();
    expect(await of({ ...retiredNote, aggregateType: "invoice" })).toBeNull();
  });
});
