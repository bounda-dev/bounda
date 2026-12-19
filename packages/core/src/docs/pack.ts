import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import {
  headingAnchors,
  INDEX,
  type Page,
  parsePage,
  renderComponents,
  renderPage,
} from "./markdown.ts";

// The docs' map, as `docs/src/sidebar.ts` writes it: what the pack reads of it.
export interface DocsPage {
  // Its path on the site, such as `guides/testing`.
  readonly slug: string;
  // The pages that go deeper into it, listed under it.
  readonly details?: readonly DocsPage[];
}

export interface DocsSection {
  readonly label: string;
  readonly groups: readonly { readonly label: string; readonly pages: readonly DocsPage[] }[];
}

export interface RenderIndexArgs {
  readonly pages: readonly Page[];
  readonly sections: readonly DocsSection[];
  readonly version: string;
  readonly site: string;
}

export interface RenderIndexFunction {
  (args: RenderIndexArgs): string;
}

const slugOf = (path: string): string => path.replace(/(?:\/index)?\.md$/, "");

export const renderIndex: RenderIndexFunction = ({ pages, sections, version, site }) => {
  const bySlug = new Map(pages.map((page) => [slugOf(page.path), page]));
  const linesOf = ({ slug, details = [] }: DocsPage): readonly string[] => {
    const page = bySlug.get(slug);
    if (page === undefined) throw new Error(`the sidebar lists ${slug}, which is no page`);
    return [
      `- [${page.title}](./${page.path}): ${page.description}`,
      ...details.flatMap(linesOf).map((line) => `  ${line}`),
    ];
  };
  const listed = sections.flatMap(({ label, groups }) => [
    `## ${label}`,
    "",
    ...groups.flatMap((group) => [`### ${group.label}`, "", ...group.pages.flatMap(linesOf), ""]),
  ]);
  return [
    "# Bounda documentation",
    "",
    `The documentation of Bounda ${version}, the version installed next to this file. Read it`,
    `instead of guessing an API: it matches the code you run. ${site} serves the latest release.`,
    "",
    ...listed,
  ].join("\n");
};

export interface PackDocsArgs {
  // Starlight's content directory, `docs/src/content/docs`.
  readonly source: string;
  readonly target: string;
  readonly sections: readonly DocsSection[];
  readonly version: string;
  readonly site: string;
}

export interface PackDocsFunction {
  (args: PackDocsArgs): Promise<readonly string[]>;
}

const walk = async (directory: string): Promise<readonly string[]> => {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .toSorted();
};

const slugsOf = ({ slug, details = [] }: DocsPage): readonly string[] => [
  slug,
  ...details.flatMap(slugsOf),
];

const outputOf = (path: string): string => path.replace(/\.mdx$/, ".md");

export const packDocs: PackDocsFunction = async ({ source, target, sections, version, site }) => {
  const files = await walk(source);
  // A page missing here fails the pack, so a new one cannot ship without a place in the sidebar.
  const listed = new Set(
    sections.flatMap(({ groups }) => groups.flatMap(({ pages }) => pages.flatMap(slugsOf))),
  );
  const unknown = files.filter(
    (path) => !/\.mdx?$/.test(path) || !listed.has(slugOf(outputOf(path))),
  );
  if (unknown.length > 0) {
    throw new Error(`docs missing from the sidebar or not Markdown: ${unknown.join(", ")}`);
  }
  const read = await Promise.all(
    files.map(async (path) => {
      const page = parsePage({
        path: outputOf(path),
        source: await readFile(join(source, path), "utf8"),
      });
      // The site's headings, before the pack turns its components into Markdown.
      const anchors = headingAnchors(page);
      return {
        anchors,
        page: path.endsWith(".mdx")
          ? { ...page, body: renderComponents({ path, body: page.body }) }
          : page,
      };
    }),
  );
  const pages = read.map(({ page }) => page);
  const paths = new Map(read.map(({ page, anchors }) => [page.path, anchors]));
  await rm(target, { recursive: true, force: true });
  const outputs = [
    ...pages.map((page) => ({ path: page.path, text: renderPage({ page, pages: paths, site }) })),
    { path: INDEX, text: renderIndex({ pages, sections, version, site }) },
  ];
  await Promise.all(
    outputs.map(async ({ path, text }) => {
      const file = join(target, ...path.split(posix.sep));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text);
    }),
  );
  return outputs.map(({ path }) => path).toSorted();
};
