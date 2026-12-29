import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { digest } from "./digest.ts";
import { appDirOf, failureOf, warningsOf } from "./generate-once.ts";
import { shareNeededRegistry } from "./needed-registry.ts";
import { REGISTRY_FILE } from "./project-files.ts";
import { sourcesOf } from "./sources.ts";

export interface WatchOnceFunction {
  (root: string): Promise<void>;
}

const print = (text: string): void => void process.stderr.write(text);

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const watch = async (root: string): Promise<void> => {
  const cli = await import("@bounda-dev/cli");
  const project = { root, appDir: appDirOf(root) };
  const first = Promise.withResolvers<void>();
  const stop = new AbortController();
  let generated = false;
  let warned = "";
  // The last run to start, by what it read, and whether it wrote the project.
  let latest: { readonly sources: string; readonly wrote: Promise<boolean> } | undefined;
  let end: (wrote: boolean) => void = () => undefined;
  const watching = cli.watch({
    ...project,
    signal: stop.signal,
    onStart: () => {
      const run = Promise.withResolvers<boolean>();
      latest = { sources: sourcesOf(project), wrote: run.promise };
      end = run.resolve;
    },
    onReport: (report) => {
      end(true);
      const warnings = warningsOf(cli, report);
      if (warnings !== warned) print(warnings);
      warned = warnings;
      generated = true;
      first.resolve();
    },
    onError: (error) => {
      end(false);
      const failure = failureOf(cli, error, root);
      if (generated) {
        print(`${messageOf(failure).replace(/^(?!\[bounda\])/, "[bounda] ")}\n`);
        return;
      }
      first.reject(failure);
      stop.abort();
    },
    onUnconfirmed: () =>
      print(
        "[bounda] the file system reports no changes here, so a module you add or remove may need next dev restarted\n",
      ),
  });
  watching.catch((error: unknown) => {
    if (generated) {
      print(`[bounda] stopped watching the project, restart next dev: ${messageOf(error)}\n`);
    }
    first.reject(error);
  });
  await first.promise;
  shareNeededRegistry(async () => {
    const sources = sourcesOf(project);
    if (latest?.sources !== sources) {
      // The watch has yet to hear of the change. It runs again when it does, and words what fails.
      const wrote = cli.generate(project).then(
        () => true,
        () => false,
      );
      latest = { sources, wrote };
    }
    return (await latest.wrote) ? digest(await readFile(join(root, REGISTRY_FILE))) : undefined;
  });
};

const watches = new Map<string, Promise<void>>();

/**
 * Runs `bounda generate` on the project at `root` and again on every change to it, for as long as
 * the process lives, from one watch however many times Next.js evaluates `next.config.ts`.
 * Resolves after the first run; rejects when that one fails.
 */
export const watchOnce: WatchOnceFunction = (root) => {
  const started = watches.get(root) ?? watch(root);
  watches.set(root, started);
  return started;
};
