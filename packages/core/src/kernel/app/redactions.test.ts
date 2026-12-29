import { describe, expect, it } from "vitest";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { RedactionScrubPayload } from "../personal-data/redaction.ts";
import { createServing } from "../read-model/serving.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { createRecordingLogger } from "../test-support.ts";
import { type CreateRedactionsArgs, createRedactions } from "./redactions.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

// The scrubs of code whose read models are `a`'s, beside other code whose are `b`'s, with no read
// model of its own for a scrub to wait on.
const setUp = async (step: () => Promise<void> = async () => undefined) => {
  const storage = await memory().createStorage();
  const clock = createFixedClock(START);
  const { logger, entries } = createRecordingLogger();
  const serving = createServing({ storage, digest: "a", clock });
  const other = createServing({ storage, digest: "b", clock });
  const { scrubs } = createRedactions({
    aggregates: { byName: {} },
    processes: { byName: {} },
    readModels: [],
    serving,
    settledScrubs: { step, wrote: () => true },
    written: storage,
    recipients: NO_RECIPIENTS,
    forgetLedger: null,
    walked: null,
    heldAtStart: () => true,
    config: { runtime: { commands: { concurrencyRetries: 1 }, dispatcher: { batchSize: 10 } } },
    ids: createSequentialIdGenerator(),
    clock,
    logger,
  } as unknown as CreateRedactionsArgs);
  return { storage, other, scrubs, entries };
};

const scrub: RedactionScrubPayload = {
  personId: "c-1",
  position: 7,
  values: [],
  types: ["customer.AddressSet"],
};
const entry = { command: { payload: scrub } } as unknown as ScheduledCommand;

describe("the scrubs of an app's redactions", () => {
  it("wait while other code serving read models renews its row before they passed the redaction", async () => {
    const { other, scrubs } = await setUp();
    await other.renew();
    expect(await scrubs.advance(scrub)).toBe("waiting");
    await other.passed(scrub.position);
    expect(await scrubs.advance(scrub)).toBe("ready");
  });

  it("settle nothing, recording nothing, when such code came back since one was found ready", async () => {
    const { storage, other, scrubs } = await setUp();
    expect(await scrubs.advance(scrub)).toBe("ready");
    await other.renew();
    expect(await scrubs.settle(entry)).toBe(false);
    // No scrub is counted settled.
    expect((await storage.checkpointStore.list()).map(({ subscriber }) => subscriber)).toEqual([
      "read-models:serving:b",
    ]);
  });

  // The slice that failed still wrote, as activity the watch for a restore counts.
  it("log, and go on serving, when a read model a scrub settled meanwhile left behind fails to be rebuilt", async () => {
    const failure = new Error("projection failed");
    const { storage, scrubs, entries } = await setUp(async () => {
      throw failure;
    });
    expect(await scrubs.serve()).toBe(true);
    expect(await storage.checkpointStore.get("read-models:serving:a")).toBeGreaterThan(0);
    expect(entries).toEqual([
      {
        level: "error",
        message:
          "a read model left behind, which serves nothing until it is rebuilt, could not be rebuilt",
        fields: expect.objectContaining({ errorMessage: failure.message }),
      },
    ]);
  });
});
