import { describe, expect, it } from "vitest";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import { retiredNote } from "../test-support.ts";
import { appliedParts } from "./redaction-parts.ts";

const target = (id: string): RedactedEvent => ({
  id,
  aggregateType: "order",
  aggregateId: "o-1",
  type: "OrderNoted",
  fields: ["note"],
});

// The parts the database holds, by event id, each naming the targets it redacted; the ids read.
const partsOf = (parts: Readonly<Record<string, readonly string[]>>) => {
  const reads: string[] = [];
  const eventStore = {
    readOne: async ({ eventId }: { readonly eventId: string }) => {
      reads.push(eventId);
      const covered = parts[eventId];
      return covered === undefined
        ? null
        : { ...retiredNote, id: eventId, payload: { events: covered.map(target) } };
    },
  };
  return { eventStore, reads };
};

const TARGETS = ["e-1", "e-2", "e-3"].map(target);

describe("the parts of a redaction the database holds", () => {
  it("reads each part while a target is left that none read so far covers, and names the next", async () => {
    const { eventStore, reads } = partsOf({ r: ["e-1"], "r:2": ["e-2"], "r:3": ["e-3"] });
    const parts = await appliedParts({
      eventStore,
      personId: "c-1",
      intentionId: "r",
      targets: TARGETS,
    });
    expect(parts.held?.id).toBe("r");
    expect([...parts.covered]).toEqual(["e-1", "e-2", "e-3"]);
    expect(parts.next).toBe("r:4");
    expect(reads).toEqual(["r", "r:2", "r:3"]);
  });

  it("reads a first part that covers none of the targets, and no part past one that covers the last", async () => {
    const { eventStore, reads } = partsOf({ r: [], "r:2": ["e-1", "e-2", "e-3"], "r:3": [] });
    const parts = await appliedParts({
      eventStore,
      personId: "c-1",
      intentionId: "r",
      targets: TARGETS,
    });
    expect(parts.next).toBe("r:3");
    expect(reads).toEqual(["r", "r:2"]);
  });

  it("reads the first part of a redaction with no target, and none before any part", async () => {
    const held = partsOf({ r: [], "r:2": [] });
    const parts = await appliedParts({ ...held, personId: "c-1", intentionId: "r", targets: [] });
    expect(parts.held?.id).toBe("r");
    expect(parts.next).toBe("r:2");
    expect(held.reads).toEqual(["r"]);
    const none = partsOf({});
    expect(
      await appliedParts({ ...none, personId: "c-1", intentionId: "r", targets: TARGETS }),
    ).toEqual({ held: null, covered: new Set(), next: "r" });
  });
});
