import { createHash } from "node:crypto";

export const digest = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");
