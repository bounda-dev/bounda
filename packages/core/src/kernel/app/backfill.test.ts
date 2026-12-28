import { describe, expect, it } from "vitest";
import { type CreateBackfillArgs, createBackfill } from "./backfill.ts";

describe("createBackfill", () => {
  it("makes no walk without what the code marks, what is walked, or the walk's lease", () => {
    const marked = { walked: "walked", marks: "marks", backfillLease: {} };
    for (const without of Object.keys(marked)) {
      expect(
        createBackfill({
          ...marked,
          [without]: null,
          storage: {},
          config: { runtime: { dispatcher: { batchSize: 1 } } },
        } as unknown as CreateBackfillArgs),
      ).toBeUndefined();
    }
  });
});
