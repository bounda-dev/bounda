import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { createRecordingLogger } from "../test-support.ts";
import { type ReconcileAtStartArgs, reconcileAtStart } from "./start-reconciliation.ts";

// A start that finds no restore, with a read model whose database is not back where it stood.
const start = async (frozenAtStart: boolean) => {
  const asked: string[] = [];
  const telling =
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      asked.push(name);
      return value;
    };
  await reconcileAtStart({
    frozenAtStart,
    thaw: { defer: () => asked.push("deferred"), deferNext: () => undefined },
    restores: { start: telling("restores", null), settled: telling("settled", undefined) },
    restoring: {},
    reconciliation: undefined,
    readModelDatabases: { check: telling("read models", false) },
    restarted: telling("restarted", true),
    projected: telling("projected", undefined),
    clock: createFixedClock(),
    logger: createRecordingLogger().logger,
  } as unknown as ReconcileAtStartArgs);
  return asked;
};

describe("reconcileAtStart", () => {
  it("catches up a read model's database that is not back before the start resolves", async () => {
    expect(await start(false)).toEqual([
      "restores",
      "read models",
      "projected",
      "read models",
      "settled",
    ]);
  });

  it("only compares the read models' databases of a frozen tenant, leaving the rest for its thaw", async () => {
    expect(await start(true)).toEqual(["deferred", "read models"]);
  });
});
