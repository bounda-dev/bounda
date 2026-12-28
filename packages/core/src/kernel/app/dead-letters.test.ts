import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { type CreateDeadLetterHandlingArgs, createDeadLetterHandling } from "./dead-letters.ts";

describe("createDeadLetterHandling", () => {
  it("counts as without a handler the failed letters of those the app no longer runs, each kind by its own", async () => {
    const failed = [
      { kind: "policy", handler: "notify", count: 1 },
      { kind: "policy", handler: "gone", count: 2 },
      { kind: "process", handler: "payment", count: 4 },
      { kind: "process", handler: "gone", count: 8 },
      { kind: "scheduled", handler: "PlaceOrder", count: 16 },
      { kind: "scheduled", handler: "Gone", count: 32 },
    ];
    const { letterRetention } = createDeadLetterHandling({
      storage: {},
      written: {
        deadLetterStore: {
          firstResolvedAt: async () => null,
          firstHeldAt: async () => null,
          listHeld: async () => [],
          failedByHandler: async () => failed,
        },
      },
      policies: { byName: { notify: {} } },
      processes: { byName: { payment: {} } },
      aggregates: { commandLineage: new Set(["PlaceOrder"]) },
      config: { runtime: { deadLetters: { retentionMs: 1000 } } },
      clock: createFixedClock(),
      logger: silentLogger,
    } as unknown as CreateDeadLetterHandlingArgs);
    expect(await letterRetention.status()).toMatchObject({ withoutHandler: 2 + 8 + 32 });
  });
});
