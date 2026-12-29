import { describe, expect, it } from "vitest";
import { type BoundaClient, ConfigurationError, type Registry } from "../index.ts";
import { actAs } from "./act-as.ts";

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
    const malformed = new ConfigurationError("not an actor");
    const refusing = {
      as: () => {
        throw malformed;
      },
    } as unknown as BoundaClient<Registry>;
    await expect(actAs({ client: refusing, actor: () => "user-1", refuse: record })).rejects.toBe(
      malformed,
    );
    expect(refused).toEqual(["actor-unresolved", "actor-invalid"]);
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
