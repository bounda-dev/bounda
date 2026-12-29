import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TOPIC } from "./wake-topic.ts";

interface VercelConfiguration {
  readonly functions?: Readonly<
    Record<
      string,
      {
        readonly experimentalTriggers?: readonly {
          readonly type?: string;
          readonly topic?: string;
        }[];
      }
    >
  >;
}

// The second is where Vercel writes what a `vercel.ts` says, before it builds.
const CONFIGURATIONS = ["vercel.json", ".vercel/vercel.json"];

/**
 * Whether the project has Vercel deliver Bounda's messages to a file that exists, which its
 * configuration names by a path or a pattern: Vercel says nothing of one that matches no file.
 */
export const hasWakeTrigger = (root: string): boolean => {
  const path = CONFIGURATIONS.map((file) => join(root, file)).find(existsSync);
  if (path === undefined) return false;
  const { functions = {} } = JSON.parse(readFileSync(path, "utf8")) as VercelConfiguration;
  return Object.entries(functions).some(
    ([file, { experimentalTriggers = [] }]) =>
      experimentalTriggers.some(({ topic }) => topic === TOPIC) &&
      // A path may hold what a pattern gives a meaning to, as `(group)` does.
      (existsSync(join(root, file)) || globSync(file, { cwd: root }).length > 0),
  );
};
