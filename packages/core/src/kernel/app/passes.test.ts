import { describe, expect, it } from "vitest";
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
    readModelDatabases: { check: telling("read models", true) },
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
      "writers",
      "files",
      "copies",
      "restores",
      "read models",
    ]);
    const frozen = passes(true);
    await frozen.beforePass();
    expect(frozen.asked).toEqual(["tenant", "freeze", "fences"]);
  });
});
