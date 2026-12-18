import type { CreateImplementation } from "@bounda-dev/core";
import type { Port } from "../../+types/email-sender";
import type { EmailSender, EmailSenderArgs } from "../../email-sender.ts";

export const recipient = {
  name: "Postmark",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
} satisfies Port.Recipient;

const API = "https://api.postmarkapp.com";
const TIMEOUT_MS = 10_000;
// The most one search of Postmark's answers.
const SEARCH_COUNT = 500;

interface Suppressed {
  readonly Suppressions: readonly { readonly Status: string; readonly Message: string | null }[];
}

interface Found {
  readonly Messages: readonly { readonly Recipients: readonly string[] }[];
}

const contentOf = ({ template, name }: EmailSenderArgs) =>
  template === "welcome"
    ? { Subject: "Welcome", TextBody: `Hello ${name}, welcome aboard.` }
    : { Subject: "Activate your account", TextBody: `${name}, your account is not active yet.` };

/**
 * Sends through Postmark, with `POSTMARK_SERVER_TOKEN` and, for the data removals, which Postmark
 * opens to an account that asks, `POSTMARK_ACCOUNT_TOKEN`. Postmark knows people by address alone,
 * so every message carries the user's id in its metadata, and the address of one to erase or
 * suppress is read from the messages Postmark still keeps of them.
 */
export const create: CreateImplementation<EmailSender> = ({ env }) => {
  const setting = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`The postmark sender needs ${name}`);
    return value;
  };
  const from = setting("EMAIL_FROM");
  const asServer = { "X-Postmark-Server-Token": setting("POSTMARK_SERVER_TOKEN") };
  const asAccount = { "X-Postmark-Account-Token": setting("POSTMARK_ACCOUNT_TOKEN") };

  const call = async <Answer>(
    path: string,
    credentials: Readonly<Record<string, string>>,
    body?: object,
  ): Promise<Answer> => {
    const response = await fetch(`${API}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...credentials, Accept: "application/json", "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Postmark's own message may quote the address, so only the status goes into the error.
    if (!response.ok) throw new Error(`Postmark answered ${response.status}`);
    return (await response.json()) as Answer;
  };

  const sentWith = async (field: "userId" | "idempotencyKey", value: string) => {
    const query = new URLSearchParams({
      count: String(SEARCH_COUNT),
      offset: "0",
      [`metadata_${field}`]: value,
    });
    return (await call<Found>(`/messages/outbound?${query}`, asServer)).Messages;
  };
  const addressesOf = async (userId: string): Promise<readonly string[]> => [
    ...new Set((await sentWith("userId", userId)).flatMap(({ Recipients }) => Recipients)),
  ];
  const suppressions = async (userId: string, path: string): Promise<void> => {
    const addresses = await addressesOf(userId);
    if (addresses.length === 0) return;
    const { Suppressions } = await call<Suppressed>(path, asServer, {
      Suppressions: addresses.map((EmailAddress) => ({ EmailAddress })),
    });
    if (Suppressions.some(({ Status }) => Status === "Failed")) {
      throw new Error("Postmark refused a suppression");
    }
  };

  return {
    // Postmark takes no idempotency key: a retry looks for the message the first attempt left.
    send: async (email) => {
      const { userId, to, idempotencyKey } = email;
      if ((await sentWith("idempotencyKey", idempotencyKey)).length > 0) return;
      await call("/email", asServer, {
        From: from,
        To: to,
        ...contentOf(email),
        MessageStream: "outbound",
        Metadata: { userId, idempotencyKey },
      });
    },
    erase: async ({ userId }) => {
      for (const address of await addressesOf(userId)) {
        await call("/data-removals", asAccount, {
          RequestedBy: from,
          RequestedFor: address,
          NotifyWhenCompleted: false,
        });
      }
    },
    suppress: ({ userId }) => suppressions(userId, "/message-streams/outbound/suppressions"),
    resume: ({ userId }) => suppressions(userId, "/message-streams/outbound/suppressions/delete"),
  };
};
