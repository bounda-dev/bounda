import { describe, expect, it } from "vitest";
import { nextFence, type TenantFence } from "./tenant-fence.ts";

const AT = "2026-03-01T00:00:00.000Z";
const FROZEN: TenantFence = { state: "frozen", tenant: "acme", since: AT };
const ASKED: TenantFence = { state: "open", token: "asked" };

describe("the fence a set leaves", () => {
  it("sets the fence asked for only while the fence stands as expected, its state, tenant and time included", () => {
    expect(nextFence(FROZEN, ASKED, { expected: { ...FROZEN } })).toBe(ASKED);
    expect(nextFence({ state: "open" }, ASKED, { expected: { state: "open" } })).toBe(ASKED);
    const unlike: readonly [TenantFence, TenantFence][] = [
      [{ state: "open" }, FROZEN],
      [FROZEN, { state: "open" }],
      [FROZEN, { ...FROZEN, state: "forgotten" }],
      [FROZEN, { ...FROZEN, tenant: "globex" }],
      [FROZEN, { ...FROZEN, since: "2026-04-01T00:00:00.000Z" }],
      [FROZEN, { ...FROZEN, token: "other" }],
    ];
    for (const [current, expected] of unlike) {
      expect(nextFence(current, ASKED, { expected }), JSON.stringify(expected)).toBe(current);
    }
  });
});
