// A patch asks nothing of whoever installs it, and an app whose tables it migrated could not go back
// to the version before. Run once `changeset version` has written the next version:
// `node .github/scripts/patch-check.ts`.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { migratedByAPatch, stepsOf } from "./release/patch.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: readonly string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 });

const name = "@bounda-dev/core";
const tag = git("tag", "--list", `${name}@*`, "--sort=-version:refname").split("\n")[0];
if (!tag) throw new Error(`no tag of ${name}: fetch the tags`);
const manifest = readFileSync(`${root}packages/core/package.json`, "utf8");
const { version: next } = JSON.parse(manifest) as { version: string };
const published = tag.slice(name.length + 1);

const known = new Set(git("ls-tree", "-r", "--name-only", tag, "packages").split("\n"));
const files = globSync("packages/*/src/**/migrations.ts", { cwd: root }).map((path) => ({
  path,
  published: known.has(path) ? stepsOf(git("show", `${tag}:${path}`)) : 0,
  next: stepsOf(readFileSync(`${root}${path}`, "utf8")),
}));

const migrated = migratedByAPatch({ published, next, files });
for (const path of migrated) {
  process.stdout.write(
    `::error file=${path}::${next} would be a patch of ${published} and migrates tables: make the changeset of that change a minor, and say in it what to do\n`,
  );
}
if (migrated.length > 0) process.exitCode = 1;
else process.stdout.write(`${next} after ${published}: no patch migrates tables\n`);
