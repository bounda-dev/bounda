import { describe, expect, it } from "vitest";
import { categoryOf, createDisposableKey, isSealed, type PersonalKey, unseal } from "./crypto.ts";
import { mergedSources, openCopy, sealCopy } from "./sealed-copy.ts";
import type { SealedPlace } from "./sealed-place.ts";

const place: SealedPlace = ["event", "e-1", "ProcessHandled", "process:a.b", "ana", "field"];
const at = { place, named: ["ana"] };

const setUp = async () => {
  const [own, contact, offers] = [
    await createDisposableKey(),
    await createDisposableKey(),
    await createDisposableKey(),
  ];
  const sources = [
    { category: "contact", key: contact },
    { category: "offers", key: offers },
  ];
  const sealed = await sealCopy({
    key: own,
    place,
    person: "ana",
    category: "invoices",
    sources,
    value: "a@x",
  });
  const openedWith = (held: readonly PersonalKey[]) =>
    openCopy({
      sealed,
      at,
      keyOf: async (_, fingerprint) => held.find((key) => key.fingerprint === fingerprint) ?? null,
    });
  return { own, contact, offers, sources, sealed, openedWith };
};

describe("sealCopy and openCopy", () => {
  it("open while every key is held, and tell each source as it was given", async () => {
    const { own, contact, offers, sources, openedWith } = await setUp();
    expect(await openedWith([own, contact, offers])).toEqual({ value: "a@x", key: own, sources });
    for (const held of [[contact, offers], [own, offers], [own, contact], [own]]) {
      expect(await openedWith(held)).toBeNull();
    }
  });

  it("name the field's own category outside, and hold nothing readable under it alone", async () => {
    const { own, sealed } = await setUp();
    expect(categoryOf(sealed)).toBe("invoices");
    expect(isSealed(await unseal({ key: own, sealed, ...at }))).toBe(true);
  });

  it("seal once under one key, and a value of no other category as any", async () => {
    const { own } = await setUp();
    for (const sources of [[{ category: "contact", key: own }], [], undefined]) {
      const sealed = await sealCopy({
        key: own,
        place,
        person: "ana",
        category: "invoices",
        sources,
        value: "a@x",
      });
      expect(await unseal({ key: own, sealed, ...at })).toBe("a@x");
    }
  });
});

describe("mergedSources", () => {
  it("names each key once, one a reseal replaced as the one in its place", async () => {
    const [old, now] = [await createDisposableKey(), await createDisposableKey()];
    const replaced = { category: "contact", key: { ...old, successor: now.fingerprint } };
    const current = { category: "contact", key: now };
    expect(mergedSources([replaced, current, current])).toEqual([current]);
  });
});
