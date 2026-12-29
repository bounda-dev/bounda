import { existsSync } from "node:fs";
import { join } from "node:path";

export interface GenerateOnceFunction {
  (root: string): Promise<void>;
}

// Where Next.js looks for the routes, in its order: `domain/` and `read/` are beside them.
const appDirOf = (root: string): string =>
  !existsSync(join(root, "app")) && existsSync(join(root, "src/app")) ? "src" : ".";

const generate = async (root: string): Promise<void> => {
  const cli = await import("@bounda-dev/cli");
  try {
    const warnings = cli.formatWarnings(await cli.generate({ root, appDir: appDirOf(root) }));
    if (warnings !== "") process.stderr.write(`[bounda] ${warnings}\n`);
  } catch (error) {
    if (!(error instanceof cli.ConventionError)) throw error;
    throw new Error(`[bounda] ${cli.formatConventionError({ error, root })}`, { cause: error });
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
