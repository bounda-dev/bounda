import { describe, expect, it } from "vitest";
import { testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { pastItsDays } from "./past-its-days.ts";

const DAY_MS = 86_400_000;
const acceptedAt = "2026-02-01T00:00:00.000Z";
const tenDaysBefore = "2026-01-22T00:00:00.000Z";

describe("pastItsDays", () => {
  it("counts a key whose days end as the database accepts the field elsewhere, under a retention accepted then", async () => {
    const past = await pastItsDays({
      stores: {} as unknown as Parameters<typeof pastItsDays>[0]["stores"],
      due: async () => true,
      person: "ana",
      held: [
        {
          category: "profile",
          key: testPersonalKey("profile"),
          retainedSince: null,
          lastActiveAt: tenDaysBefore,
        },
      ],
      acceptedAt,
      ruleOf: () => ({
        retention: { months: 0, ms: 10 * DAY_MS },
        survivesRequest: false,
        survivesObjection: false,
        survivesTenant: false,
        acceptedAt,
      }),
    });
    expect(past).toBe(true);
  });
});
