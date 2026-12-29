// A patch asks nothing of whoever installs it, and an app whose tables it migrated could not go back
// to the version before. Run once `changeset version` has written the next version, without
// committing it: `node .github/scripts/patch-check.ts`.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { migratedByAPatch, stepsOf } from "./release/patch.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: readonly string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 });

const manifest = "packages/core/package.json";
const versionOf = (text: string): string => (JSON.parse(text) as { version: string }).version;
const current = versionOf(git("show", `HEAD:${manifest}`));
const next = versionOf(readFileSync(`${root}${manifest}`, "utf8"));
if (next === current) throw new Error(`the next version is not written: ${manifest} says ${next}`);

// The commit that set the version, and not its tag, which waits for the publish to be approved.
const base = git("log", "-1", "--format=%H", `-S"version": "${current}"`, "--", manifest).trim();
if (!base) throw new Error(`no commit sets ${current}: fetch the whole history`);

const known = new Set(git("ls-tree", "-r", "--name-only", base, "packages").split("\n"));
const files = globSync("packages/*/src/**/migrations.ts", { cwd: root })
  .map((path) => path.replaceAll("\\", "/"))
  .map((path) => ({
    path,
    before: known.has(path) ? stepsOf(git("show", `${base}:${path}`)) : 0,
    now: stepsOf(readFileSync(`${root}${path}`, "utf8")),
  }));

const migrated = migratedByAPatch({ next, files });
for (const path of migrated) {
  process.stdout.write(
    `::error file=${path}::${next} would be a patch of ${current} and migrates tables: make the changeset of that change a minor, and say in it what to do\n`,
  );
}
if (migrated.length > 0) process.exitCode = 1;
else process.stdout.write(`${next} after ${current}: no patch migrates tables\n`);
