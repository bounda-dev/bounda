import type { Port } from "../../+types/mailer";
import type { Mailer } from "../../mailer.ts";

export const recipient = {
  name: "Postmark",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
} satisfies Port.Recipient;

export default {
  async send(to: string, message: string): Promise<void> {
    throw new Error(`This fixture sends ${message} to no one, ${to} included`);
  },
} satisfies Mailer;
