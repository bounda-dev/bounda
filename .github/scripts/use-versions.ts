// Puts other versions in the catalog of `pnpm-workspace.yaml`, for the next `pnpm install` of a CI
// run to take: `node .github/scripts/use-versions.ts next=oldest react=oldest`.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { useVersions } from "./versions/catalog.ts";

const root = new URL("../../", import.meta.url);
const workspaceFile = new URL("pnpm-workspace.yaml", root);

const peerRanges = Object.assign(
  {},
  ...readdirSync(new URL("packages/", root)).map((name) => {
    const manifest = new URL(`packages/${name}/package.json`, root);
    return (JSON.parse(readFileSync(manifest, "utf8")) as { peerDependencies?: object })
      .peerDependencies;
  }),
) as Record<string, string>;

const requests = process.argv.slice(2).map((argument) => {
  const [name, version] = argument.split("=");
  if (!name || !version) throw new Error(`"${argument}" is not <package>=<version>`);
  return { name, version };
});

const before = readFileSync(workspaceFile, "utf8");
const after = useVersions({ workspace: before, requests, peerRanges });
writeFileSync(workspaceFile, after);
const had = new Set(before.split("\n"));
const changed = after.split("\n").filter((line) => !had.has(line));
process.stdout.write(`${changed.join("\n")}\n`);
