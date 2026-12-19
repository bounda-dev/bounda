import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AstroIntegration } from "astro";
import { parsePage, renderComponents } from "../../packages/core/src/docs/markdown.ts";
import { type DocsPage, SECTIONS } from "./sidebar.ts";

const CONTENT = join(import.meta.dirname, "content/docs");

const pageOf = async (slug: string) => {
  const files = [`${slug}.md`, `${slug}.mdx`, `${slug}/index.md`, `${slug}/index.mdx`];
  for (const path of files) {
    const source = await readFile(join(CONTENT, path), "utf8").catch(() => undefined);
    if (source !== undefined) return parsePage({ path, source });
  }
  throw new Error(`the sidebar lists ${slug}, which is no page`);
};

export interface IndexOfFunction {
  (site: string): Promise<string>;
}

// Every page by section, for `llms.txt`: an agent picks the one it needs instead of reading them all.
export const indexOf: IndexOfFunction = async (site) =>
  (
    await Promise.all(
      SECTIONS.map(async ({ label, groups }) => {
        const line = async ({ slug }: DocsPage, indent: string) => {
          const { title, description } = await pageOf(slug);
          return `${indent}- [${title}](${site}/${slug}.md): ${description}`;
        };
        const pages = await Promise.all(
          groups.flatMap((group) =>
            group.pages.flatMap((page) => [
              line(page, ""),
              ...(page.details ?? []).map((detail) => line(detail, "  ")),
            ]),
          ),
        );
        return [`## ${label}`, "", ...pages].join("\n");
      }),
    )
  ).join("\n\n");

// The `.md` of an MDX page keeps its components' tags, which say nothing outside the site: they are
// written out as the docs packed into `@bounda-dev/core` write them.
export const plainMarkdown = (): AstroIntegration => ({
  name: "bounda-plain-markdown",
  hooks: {
    "astro:build:done": async ({ dir }) => {
      const sources = (await readdir(CONTENT, { recursive: true }))
        .map((path) => path.replaceAll("\\", "/"))
        .filter((path) => path.endsWith(".mdx"));
      await Promise.all(
        sources.map(async (path) => {
          const file = new URL(path.replace(/(?:\/index)?\.mdx$/, ".md"), dir);
          const body = await readFile(file, "utf8");
          await writeFile(file, renderComponents({ path, body }));
        }),
      );
    },
  },
});
