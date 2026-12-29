import type { RequestArgs } from "./actor.ts";

/**
 * Names the store a request reaches: every tenant is its own database, with its own events, read
 * models and key, a Durable Object on Cloudflare, an app booted for it in Node. Called the first
 * time a request uses `bounda`, and once per request.
 */
export interface TenantFunction {
  (args: RequestArgs): string | Promise<string>;
}
