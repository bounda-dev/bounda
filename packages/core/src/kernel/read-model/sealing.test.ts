import { describe, expect, it } from "vitest";
import { sealingKeySource } from "./sealing.ts";

type Args = Parameters<typeof sealingKeySource>[0];

describe("sealingKeySource", () => {
  it("asks the key store what each key of a person replaced", async () => {
    const source = sealingKeySource({
      keys: {
        predecessors: async (person: string, fingerprints: readonly string[]) =>
          new Map(fingerprints.map((fingerprint) => [fingerprint, [`${person}:before`]])),
      } as unknown as Args["keys"],
      eventStore: { loadMany: async () => new Map() },
    });
    expect(await source.predecessors("ana", ["f-1"])).toEqual(new Map([["f-1", ["ana:before"]]]));
  });
});
