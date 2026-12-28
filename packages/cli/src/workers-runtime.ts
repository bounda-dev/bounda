import type { ResolveHookSync } from "node:module";
import * as nodeModule from "node:module";

// What `cloudflare:workers` exports, for a command that imports a Cloudflare project's modules
// in Node to read them, never to run them: classes to extend and an empty `env`.
const STAND_IN_SOURCE = [
  "class Entrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "export class DurableObject extends Entrypoint {}",
  "export class WorkerEntrypoint extends Entrypoint {}",
  "export class WorkflowEntrypoint extends Entrypoint {}",
  "export class RpcTarget {}",
  "export class RpcStub {}",
  "export const env = {};",
  "export const waitUntil = () => {};",
].join("\n");

const STAND_IN = `data:text/javascript,${encodeURIComponent(STAND_IN_SOURCE)}`;

// Implements Node's resolve hook.
export const resolveWorkersRuntime: ResolveHookSync = (specifier, context, nextResolve) =>
  specifier === "cloudflare:workers"
    ? { url: STAND_IN, shortCircuit: true }
    : nextResolve(specifier, context);

let registered = false;

export interface StandInWorkersRuntimeFunction {
  (): void;
}

// What this module uses of Bun's global.
interface BunRuntime {
  plugin(plugin: {
    readonly name: string;
    readonly setup: (build: {
      module(
        specifier: string,
        load: () => { readonly contents: string; readonly loader: "js" },
      ): void;
    }) => void;
  }): void;
}

// For the rest of the process: the commands that call it read the project and exit.
export const standInWorkersRuntime: StandInWorkersRuntimeFunction = () => {
  if (registered) return;
  registered = true;
  // Bun has no `registerHooks`; a named import of it would keep the whole CLI from loading there.
  if (nodeModule.registerHooks !== undefined) {
    nodeModule.registerHooks({ resolve: resolveWorkersRuntime });
    return;
  }
  const { Bun } = globalThis as { readonly Bun?: BunRuntime };
  Bun?.plugin({
    name: "bounda-workers-runtime",
    setup: (build) =>
      // The source, not the URL: Bun takes what follows a dot in a `data:` URL for an extension.
      build.module("cloudflare:workers", () => ({ contents: STAND_IN_SOURCE, loader: "js" })),
  });
};
