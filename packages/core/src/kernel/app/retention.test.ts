import { describe, expect, it } from "vitest";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { type CreateRetentionArgs, createRetention } from "./retention.ts";

describe("createRetention", () => {
  it("has nothing to sweep in an app that marks no personal field and declares no retention", () => {
    const { retention, recordsActivity } = createRetention({
      aggregates: { byName: {}, storedMarks: {} },
      processes: { byName: {}, all: [] },
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      config: { runtime: { commands: {}, dispatcher: {} } },
      wrapping: {},
    } as unknown as CreateRetentionArgs);
    expect({ retention, recordsActivity }).toEqual({
      retention: undefined,
      recordsActivity: false,
    });
  });
});
