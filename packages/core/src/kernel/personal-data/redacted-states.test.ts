import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
} from "../../modules/bounda-events.ts";
import { RedactedSinceReadError, refuseRedactedStates, stateReadOf } from "./redacted-states.ts";

describe("refuseRedactedStates", () => {
  // c-1 is redacted at 1 and restricted at 2, c-2 redacted at 3, and 4 is of nobody.
  const setUp = async () => {
    const { eventStore } = await memory().createStorage();
    const append = (aggregateType: string, aggregateId: string, version: number, type: string) =>
      eventStore.append({
        aggregateType,
        aggregateId,
        expectedVersion: version - 1,
        events: [pendingEvent({ aggregateType, aggregateId, version, type })],
      });
    await append(BOUNDA_AGGREGATE, "c-1", 1, PERSONAL_DATA_REDACTED_EVENT);
    await append(BOUNDA_AGGREGATE, "c-1", 2, PROCESSING_RESTRICTED_EVENT);
    await append(BOUNDA_AGGREGATE, "c-2", 1, PERSONAL_DATA_REDACTED_EVENT);
    await append("order", "o-1", 1, "OrderPlaced");
    const loads: string[] = [];
    const check = (...states: readonly (readonly [number, ...string[]])[]) =>
      refuseRedactedStates({
        eventStore: {
          ...eventStore,
          load: (args) => {
            loads.push(args.aggregateId);
            return eventStore.load(args);
          },
        },
        states: states.map(([since, ...persons]) => ({ since, persons })),
      });
    return { check, loads };
  };

  it("refuses a state read before a redaction of someone it holds, naming them", async () => {
    const { check } = await setUp();
    await expect(check([2, "c-1", "c-2"])).rejects.toThrow(RedactedSinceReadError);
    await expect(check([2, "c-2"])).rejects.toMatchObject({
      message: "Data of person c-2 was redacted since it was read",
      streamId: "bounda:c-2",
      expectedVersion: 1,
      actualVersion: 1,
    });
  });

  it("lets through one read after the redaction, or before another change of the person", async () => {
    const { check } = await setUp();
    await check([1, "c-1"]);
    await check([3, "c-1", "c-2"]);
    await check([0, "c-3"]);
  });

  it("holds a person read twice to the earlier read", async () => {
    const { check } = await setUp();
    await expect(check([2, "c-2"], [3, "c-2"])).rejects.toThrow(RedactedSinceReadError);
    await expect(check([3, "c-2"], [2, "c-2"])).rejects.toThrow(RedactedSinceReadError);
  });

  it("reads no person's stream while nothing was stored since", async () => {
    const { check, loads } = await setUp();
    await check([4, "c-1", "c-2"]);
    expect(loads).toEqual([]);
    await check([3, "c-2"]);
    expect(loads).toEqual(["c-2"]);
  });
});

describe("stateReadOf", () => {
  it("names each person once, and is null without a head or without anyone", () => {
    const person = { person: "c-1" };
    expect(stateReadOf(7, [person, person])).toEqual({ since: 7, persons: ["c-1"] });
    expect(stateReadOf(null, [person])).toBeNull();
    expect(stateReadOf(7, [])).toBeNull();
  });
});
