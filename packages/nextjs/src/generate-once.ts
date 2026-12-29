import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GenerateReport } from "@bounda-dev/cli";

export interface GenerateOnceFunction {
  (root: string): Promise<void>;
}

type Cli = typeof import("@bounda-dev/cli");

// Where Next.js looks for the routes, in its order: `domain/` and `read/` are beside them.
export const appDirOf = (root: string): string =>
  !existsSync(join(root, "app")) && existsSync(join(root, "src/app")) ? "src" : ".";

export const warningsOf = (cli: Cli, report: GenerateReport): string => {
  const warnings = cli.formatWarnings(report);
  return warnings === "" ? "" : `[bounda] ${warnings}\n`;
};

/**
 * What stops `next` for a run that failed: a broken convention, worded for the terminal.
 */
export const failureOf = (cli: Cli, error: unknown, root: string): unknown =>
  error instanceof cli.ConventionError
    ? new Error(`[bounda] ${cli.formatConventionError({ error, root })}`, { cause: error })
    : error;

const generate = async (root: string): Promise<void> => {
  const cli = await import("@bounda-dev/cli");
  try {
    const report = await cli.generate({ root, appDir: appDirOf(root) });
    process.stderr.write(warningsOf(cli, report));
  } catch (error) {
    throw failureOf(cli, error, root);
  }
};

const runs = new Map<string, Promise<void>>();

/**
 * Runs `bounda generate` on the project at `root`, once per process: Next.js evaluates
 * `next.config.ts` more than once in each.
 */
export const generateOnce: GenerateOnceFunction = (root) => {
  const run = runs.get(root) ?? generate(root);
  runs.set(root, run);
  return run;
};
