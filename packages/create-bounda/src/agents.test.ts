import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOCS = resolve(ROOT, "docs/src/content/docs");

describe("the pages an agent is sent to", () => {
  it.each(["packages/create-bounda/template/base/AGENTS.md.tpl", "skills/bounda/SKILL.md"])(
    "%s names pages the docs have",
    async (file) => {
      const text = await readFile(resolve(ROOT, file), "utf8");
      const pages = [...text.matchAll(/`((?:[a-z-]+\/)+[a-z-]+)\.md`/g)].map(([, page]) => page);

      expect(pages.length).toBeGreaterThan(0);
      expect(
        pages.filter(
          (page) => !["md", "mdx"].some((type) => existsSync(`${DOCS}/${page}.${type}`)),
        ),
      ).toEqual([]);
    },
  );
});
