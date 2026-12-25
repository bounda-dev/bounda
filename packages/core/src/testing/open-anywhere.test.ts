import { describe, expect, it } from "vitest";
import { createDisposableKey, isSealed, seal, unseal } from "../kernel/personal-data/crypto.ts";
import type { SealedPlace } from "../kernel/personal-data/sealed-place.ts";
import { openAnywhere } from "./open-anywhere.ts";

const place: SealedPlace = ["readModel", "customers", "note"];

describe("openAnywhere", () => {
  it.each([
    "Ada",
    "",
    "日本語 ✓ ñ",
    "x".repeat(5_000),
    42,
    null,
    { street: "Main", tags: ["a", "b"] },
  ])("reads what the runtime sealed, wherever it is found: %j", async (value) => {
    const key = await createDisposableKey();
    const sealed = await seal({ key, place, person: "ana", category: "default", value });
    if (!isSealed(sealed)) throw new Error("not sealed");
    expect(await openAnywhere(key, sealed)).toEqual(value);
    expect(await unseal({ key, sealed, place, named: ["ana"] })).toEqual(value);
  });
});
