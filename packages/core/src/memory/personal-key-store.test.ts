import { describe, expect, it } from "vitest";
import { testPersonalKey } from "../adapter/testing/fixtures.ts";
import { createKeptPersonalKeyStore } from "./personal-key-store.ts";

describe("createKeptPersonalKeyStore", () => {
  it("reads a key as held while in force, as retained once a forgetting keeps it, and none it never held", async () => {
    const kept = createKeptPersonalKeyStore({ restricted: () => false, lastActiveAt: () => null });
    await kept.store.add("c-1", "profile", testPersonalKey("1"));
    expect(kept.keyOf("c-1", "f-1")).toEqual({ state: "held", category: "profile" });
    expect(kept.holds({ person: "c-1", fingerprint: "f-1" })).toBe(true);
    await kept.store.retain("c-1", "f-1", {
      since: "2026-02-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    expect(kept.keyOf("c-1", "f-1")).toEqual({ state: "retained", category: "profile" });
    expect(kept.holds({ person: "c-1", fingerprint: "f-1" })).toBe(false);
    expect(kept.keyOf("c-1", "f-2")).toBeNull();
    expect(kept.holds({ person: "c-1", fingerprint: null })).toBe(true);
  });
});
