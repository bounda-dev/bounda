import { describe, expect, it } from "vitest";
import { type BoundaClient, type Registry, ValidationError } from "../index.ts";
import { actAs, actorOfRequest } from "./act-as.ts";

const client = {
  as: (actor: string) => ({ actedAs: actor }),
} as unknown as BoundaClient<Registry>;

describe("actAs", () => {
  const refuse = async () => {
    throw new Error("refused a request");
  };

  it("binds the client to who makes the request, and leaves it as it is for nobody", async () => {
    expect(await actAs({ client, actor: () => "user-1", refuse })).toEqual({ actedAs: "user-1" });
    expect(await actAs({ client, actor: async () => "user-2", refuse })).toEqual({
      actedAs: "user-2",
    });
    expect(await actAs({ client, actor: () => undefined, refuse })).toBe(client);
    expect(await actAs({ client, actor: undefined, refuse })).toBe(client);
  });

  it("records a request whose actor function throws, or names what as refuses, before rejecting", async () => {
    const refused: string[] = [];
    const record = async (reason: string) => {
      refused.push(reason);
    };
    const signIn = new Response(null, { status: 302, headers: { location: "/sign-in" } });
    const redirecting = () => {
      throw signIn;
    };
    await expect(actAs({ client, actor: redirecting, refuse: record })).rejects.toBe(signIn);
    await expect(actAs({ client, actor: () => "", refuse: record })).rejects.toThrow(
      ValidationError,
    );
    expect(refused).toEqual(["actor-unresolved", "actor-invalid"]);
  });

  it("names who acts, or nobody, for a host that binds the client later", async () => {
    expect(await actorOfRequest({ actor: async () => "user-1", refuse })).toBe("user-1");
    expect(await actorOfRequest({ actor: () => undefined, refuse })).toBeUndefined();
    expect(await actorOfRequest({ actor: undefined, refuse })).toBeUndefined();
  });

  it("rejects with what the host log throws in place of the refusal", async () => {
    await expect(
      actAs({
        client,
        actor: () => {
          throw new Error("no session");
        },
        refuse: async () => {
          throw new Error("audit sink down");
        },
      }),
    ).rejects.toThrow("audit sink down");
  });
});
