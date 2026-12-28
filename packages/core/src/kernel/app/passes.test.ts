import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { type CreatePassesArgs, createPasses } from "./passes.ts";

// Passes over parts that only tell what was asked of them.
const passes = (frozen: boolean) => {
  const asked: string[] = [];
  const telling =
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      asked.push(name);
      return value;
    };
  const { beforePass } = createPasses({
    tenantCheck: telling("tenant", undefined),
    freezeKeeper: { keep: telling("freeze", undefined) },
    fences: { check: telling("fences", undefined), frozen: () => frozen },
    thaw: { settle: telling("thaw", undefined) },
    pendingWriters: { settlePending: telling("writers", undefined) },
    fileEncryptions: { settle: telling("files", undefined) },
    copies: { retry: telling("copies", undefined) },
    restoring: { look: telling("restores", false) },
    stranded: {
      keep: telling("claims", undefined),
      startOver: () => asked.push("claims start over"),
    },
    readModelDatabases: { check: telling("read models", true) },
    clock: createFixedClock(),
  } as unknown as CreatePassesArgs);
  return { beforePass, asked };
};

describe("createPasses", () => {
  it("settles what waits before a pass, and nothing of a frozen tenant", async () => {
    const open = passes(false);
    await open.beforePass();
    expect(open.asked).toEqual([
      "tenant",
      "freeze",
      "fences",
      "thaw",
      "claims",
      "writers",
      "files",
      "copies",
      "restores",
      "read models",
    ]);
    const frozen = passes(true);
    await frozen.beforePass();
    expect(frozen.asked).toEqual(["tenant", "freeze", "fences", "claims start over"]);
  });

  it("looks after a pass at what a reconciliation committed again only when it knows of any", async () => {
    const looks = async (known: boolean) => {
      let settled = 0;
      const { afterPass } = createPasses({
        thaw: {},
        pendingWriters: {},
        restoring: { unreconciled: () => false },
        unprojected: {
          known: () => known,
          settle: async () => {
            settled += 1;
            return false;
          },
        },
      } as unknown as CreatePassesArgs);
      await afterPass();
      return settled;
    };
    expect(await looks(true)).toBe(1);
    expect(await looks(false)).toBe(0);
  });
});
