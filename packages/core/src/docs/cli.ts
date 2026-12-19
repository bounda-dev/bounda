import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type DocsSection, packDocs } from "./pack.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

const { version } = JSON.parse(await readFile(at("../../package.json"), "utf8")) as {
  readonly version: string;
};
// Read at run time: the docs are no dependency of this package, nor under its root directory.
const { SECTIONS } = (await import(
  new URL("../../../../docs/src/sidebar.ts", import.meta.url).href
)) as {
  readonly SECTIONS: readonly DocsSection[];
};
const files = await packDocs({
  source: at("../../../../docs/src/content/docs"),
  target: at("../../docs"),
  sections: SECTIONS,
  version,
  site: "https://docs.bounda.dev",
});
process.stdout.write(`packed ${files.length} docs pages into docs/\n`);
