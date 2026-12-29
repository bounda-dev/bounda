import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../index.ts";
import { tenantOfRequest } from "./tenant-of-request.ts";

const recording = () => {
  const refused: string[] = [];
  const refuse = async (reason: string) => void refused.push(reason);
  return { refused, refuse };
};

describe("tenantOfRequest", () => {
  it("names the request's tenant, awaited", async () => {
    const { refused, refuse } = recording();
    expect(await tenantOfRequest({ tenant: () => "acme", refuse })).toBe("acme");
    expect(await tenantOfRequest({ tenant: async () => "globex", refuse })).toBe("globex");
    expect(refused).toEqual([]);
  });

  it.each([
    [undefined, "undefined"],
    [null, "null"],
    ["", '""'],
    [42, "number"],
    [{ email: "ada@example.com" }, "object"],
  ])("refuses %s, and says what it got without quoting it", async (name, got) => {
    const { refused, refuse } = recording();
    await expect(tenantOfRequest({ tenant: () => name as string, refuse })).rejects.toThrow(
      new ConfigurationError(
        `tenant must name the store of a request with a non-empty string, got ${got}`,
      ),
    );
    expect(refused).toEqual(["tenant-unresolved"]);
  });

  it("records a request whose tenant function throws before it rejects with that", async () => {
    const { refused, refuse } = recording();
    const signIn = new Response(null, { status: 302 });
    const redirecting = async () => {
      throw signIn;
    };
    await expect(tenantOfRequest({ tenant: redirecting, refuse })).rejects.toBe(signIn);
    expect(refused).toEqual(["tenant-unresolved"]);
  });

  it("rejects with what the host log throws in place of the refusal", async () => {
    const refuse = async () => {
      throw new Error("audit sink down");
    };
    await expect(tenantOfRequest({ tenant: () => "", refuse })).rejects.toThrow("audit sink down");
  });
});
