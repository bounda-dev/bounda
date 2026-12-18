import { createFixedClock, silentLogger } from "@bounda-dev/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "../app/domain/user/infrastructure/email-sender/postmark.ts";

const env = {
  EMAIL_FROM: "hello@example.com",
  POSTMARK_SERVER_TOKEN: "server-token",
  POSTMARK_ACCOUNT_TOKEN: "account-token",
};

interface Call {
  readonly path: string;
  readonly method: string;
  readonly token: string | null;
  readonly body: unknown;
}

/**
 * The sender on a Postmark that answers each path with what `answers` says, the search with no
 * message of anyone's unless it says otherwise.
 */
const postmark = async (answers: Readonly<Record<string, object>> = {}, status = 200) => {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const { pathname, search } = new URL(input);
    const headers = new Headers(init.headers);
    calls.push({
      path: `${pathname}${search}`,
      method: init.method ?? "GET",
      token: headers.get("X-Postmark-Server-Token") ?? headers.get("X-Postmark-Account-Token"),
      body: init.body === undefined ? null : JSON.parse(String(init.body)),
    });
    return Response.json(answers[pathname] ?? { Messages: [] }, { status });
  });
  const sender = await create({
    env,
    tenant: "default",
    logger: silentLogger,
    clock: createFixedClock(),
  });
  return { sender, calls };
};

const ADA = { "/messages/outbound": { Messages: [{ Recipients: ["ada@example.com"] }] } };
const email = {
  template: "welcome",
  userId: "u-1",
  to: "ada@example.com",
  name: "Ada",
  idempotencyKey: "k-1",
} as const;
const contact = { userId: "u-1", idempotencyKey: "k-2" };

afterEach(() => vi.unstubAllGlobals());

describe("the postmark email sender", () => {
  it("sends an email with the user's id and the idempotency key in its metadata", async () => {
    const { sender, calls } = await postmark();
    await sender.send(email);
    expect(calls).toEqual([
      {
        path: "/messages/outbound?count=500&offset=0&metadata_idempotencyKey=k-1",
        method: "GET",
        token: "server-token",
        body: null,
      },
      {
        path: "/email",
        method: "POST",
        token: "server-token",
        body: {
          From: "hello@example.com",
          To: "ada@example.com",
          Subject: "Welcome",
          TextBody: "Hello Ada, welcome aboard.",
          MessageStream: "outbound",
          Metadata: { userId: "u-1", idempotencyKey: "k-1" },
        },
      },
    ]);
  });

  it("sends nothing again for a key Postmark holds a message of", async () => {
    const { sender, calls } = await postmark(ADA);
    await sender.send(email);
    expect(calls.map(({ path }) => path)).not.toContain("/email");
  });

  it("asks for the removal of the data of every address the user was written to", async () => {
    const { sender, calls } = await postmark(ADA);
    await sender.erase(contact);
    expect(calls.at(-1)).toEqual({
      path: "/data-removals",
      method: "POST",
      token: "account-token",
      body: {
        RequestedBy: "hello@example.com",
        RequestedFor: "ada@example.com",
        NotifyWhenCompleted: false,
      },
    });
  });

  it("suppresses the user's addresses and lifts it, failing when Postmark refuses one", async () => {
    const path = "/message-streams/outbound/suppressions";
    const { sender, calls } = await postmark({
      ...ADA,
      [path]: { Suppressions: [{ Status: "Suppressed", Message: null }] },
      [`${path}/delete`]: { Suppressions: [{ Status: "Failed", Message: "refused" }] },
    });
    await sender.suppress(contact);
    expect(calls.at(-1)).toMatchObject({
      path,
      body: { Suppressions: [{ EmailAddress: "ada@example.com" }] },
    });
    await expect(sender.resume(contact)).rejects.toThrow("Postmark refused a suppression");
  });

  it("asks nothing more of a user Postmark holds no message of", async () => {
    const { sender, calls } = await postmark();
    await sender.erase(contact);
    await sender.suppress(contact);
    expect(calls.map(({ method }) => method)).toEqual(["GET", "GET"]);
  });

  it("fails with the status alone, and at the start without its settings", async () => {
    const { sender } = await postmark(
      { "/messages/outbound": { Message: "ada@example.com" } },
      422,
    );
    await expect(sender.send(email)).rejects.toThrow(/^Postmark answered 422$/);
    expect(() =>
      create({
        env: { EMAIL_FROM: env.EMAIL_FROM },
        tenant: "default",
        logger: silentLogger,
        clock: createFixedClock(),
      }),
    ).toThrow("The postmark sender needs POSTMARK_SERVER_TOKEN");
  });
});
