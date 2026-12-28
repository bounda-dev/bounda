import { describe, expect, it } from "vitest";
import { createDisposableKey, isSealed, type PersonalKey } from "../personal-data/crypto.ts";
import type { SealedPlace } from "../personal-data/sealed-place.ts";
import type { HeldSource } from "./copied-from.ts";
import { openedForSources, openInPlace, sealedForSources } from "./source-seal.ts";

const PLACE: SealedPlace = ["readModel", "cards", "c-1", "note"];

const sourceOf = async (person: string): Promise<HeldSource & { readonly key: PersonalKey }> => {
  const key = await createDisposableKey();
  return { person, category: "contact", fingerprint: key.fingerprint, key };
};

const openWith = (sources: readonly HeldSource[], opened: unknown, place: SealedPlace = PLACE) =>
  openedForSources({
    keys: {
      forOpen: async (person, fingerprint) =>
        sources.find((one) => one.person === person && one.fingerprint === fingerprint)?.key ??
        null,
    },
    open: openInPlace(place),
    opened,
  });

describe("sealedForSources and openedForSources", () => {
  it("leave a value of no one else's as it is", async () => {
    expect(await sealedForSources({ sources: [], place: PLACE, value: "x" })).toBe("x");
    for (const opened of [
      "x",
      null,
      ["x"],
      { $shared: null },
      { $shared: { shares: [], value: 1 } },
    ]) {
      expect(await openWith([], opened)).toEqual({ value: opened, sources: [] });
    }
  });

  it.each([1, 2, 5])(
    "open a value of %i persons with the key of every one, and say whose it is",
    async (count) => {
      const sources = await Promise.all(
        Array.from({ length: count }, (_, index) => sourceOf(`p-${index}`)),
      );
      const value = { note: "Ana Ruiz", list: [1, null] };
      const sealed = await sealedForSources({ sources, place: PLACE, value });
      expect(JSON.stringify(sealed)).not.toContain("Ana Ruiz");
      expect(await openWith(sources, JSON.parse(JSON.stringify(sealed)))).toEqual({
        value,
        sources,
      });
      for (const lost of sources) {
        const left = sources.map((source) => (source === lost ? { ...source, key: null } : source));
        expect(await openWith(left, sealed)).toEqual({ value: null, sources: left });
        expect(await sealedForSources({ sources: left, place: PLACE, value })).toBeNull();
      }
    },
  );

  it("open nowhere but where the value was sealed", async () => {
    const elsewhere: SealedPlace = ["readModel", "cards", "c-2", "note"];
    for (const count of [1, 2]) {
      const sources = await Promise.all(
        Array.from({ length: count }, (_, index) => sourceOf(`p-${index}`)),
      );
      const sealed = await sealedForSources({ sources, place: PLACE, value: "x" });
      await expect(openWith(sources, sealed, elsewhere)).rejects.toThrow("sealed");
    }
  });

  it("grow by as much with each person, not by a share of the whole", async () => {
    const sizeFor = async (count: number): Promise<number> => {
      const sources = await Promise.all(Array.from({ length: count }, () => sourceOf("person")));
      const sealed = await sealedForSources({ sources, place: PLACE, value: "x" });
      expect(isSealed(sealed)).toBe(count === 1);
      return JSON.stringify(sealed).length;
    };
    const [ten, twenty, thirty] = [await sizeFor(10), await sizeFor(20), await sizeFor(30)];
    expect(thirty - twenty).toBe(twenty - ten);
  });
});
