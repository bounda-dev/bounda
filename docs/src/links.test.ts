import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { headingAnchors, type Page, parsePage } from "../../packages/core/src/docs/markdown.ts";
import moved from "./moved.json" with { type: "json" };
import { QUESTIONS } from "./questions.ts";
import { pagesOf, SECTIONS } from "./sidebar.ts";

const CONTENT = join(import.meta.dirname, "content/docs");

const readPages = async (): Promise<ReadonlyMap<string, Page>> => {
  const files = (await readdir(CONTENT, { recursive: true })).filter((file) =>
    /\.mdx?$/.test(file),
  );
  return new Map(
    await Promise.all(
      files.map(async (file) => {
        const source = await readFile(join(CONTENT, file), "utf8");
        const slug = file.replaceAll("\\", "/").replace(/(?:\/index)?\.mdx?$/, "");
        return [`/${slug}/`, parsePage({ path: file, source })] as const;
      }),
    ),
  );
};

const read = await readPages();
const pages = new Map([...read].map(([path, page]) => [path, headingAnchors(page)] as const));

// The links of the content are checked as the docs are packed; these live in the site's own code.
const broken = (href: string): boolean => {
  const [path = "", anchor] = href.split("#");
  return !(anchor === undefined ? pages.has(path) : pages.get(path)?.has(anchor));
};

describe("the docs site's own links", () => {
  it("lists every page once in the sidebar", () => {
    const listed = SECTIONS.flatMap(pagesOf).map(({ slug }) => `/${slug}/`);
    expect(listed.toSorted()).toEqual([...pages.keys()].toSorted());
  });

  it("links every page that goes deeper from the one it goes deeper into, as the sidebar hides it", () => {
    const details = SECTIONS.flatMap(pagesOf).flatMap(({ slug, details: deeper = [] }) =>
      deeper.map((detail) => ({ page: `/${slug}/`, detail: `/${detail.slug}/` })),
    );
    expect(details.length).toBeGreaterThan(0);
    expect(
      details.filter(({ page, detail }) => !read.get(page)?.body.includes(`](${detail}`)),
    ).toEqual([]);
  });

  it("answers every question of the front page", () => {
    expect(QUESTIONS.map(([, href]) => href).filter(broken)).toEqual([]);
  });

  it("sends every anchor that left a page to one that exists", () => {
    expect(Object.values(moved).flatMap(Object.values).filter(broken)).toEqual([]);
  });

  it("never sends away an anchor its page still has", () => {
    const shadowed = Object.entries(moved).flatMap(([path, anchors]) =>
      Object.keys(anchors).filter((anchor) => pages.get(path)?.has(anchor)),
    );
    expect(shadowed).toEqual([]);
  });
});
