import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DocsSection, packDocs, renderIndex } from "./pack.ts";

const SITE = "https://docs.bounda.dev";

const page = (title: string, body = "Body.\n") =>
  `---\ntitle: ${title}\ndescription: About ${title.toLowerCase()}.\n---\n\n${body}`;

const section = (label: string, ...slugs: readonly string[]): DocsSection => ({
  label,
  groups: [{ label: `${label}, all of it`, pages: slugs.map((slug) => ({ slug })) }],
});

let root: string;
let source: string;
let target: string;

const pack = (...slugs: readonly string[]) =>
  packDocs({
    source,
    target,
    sections: [section("Build", ...slugs)],
    version: "0.2.0",
    site: SITE,
  });

const write = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(source, path)), { recursive: true });
  await writeFile(join(source, path), text);
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bounda-docs-"));
  source = join(root, "content");
  target = join(root, "out");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("packDocs", () => {
  it("writes every page as Markdown with relative links, and an index in sidebar order", async () => {
    await write(
      "getting-started/index.md",
      page("Getting started", "Then [test](/guides/testing/)."),
    );
    await write("guides/testing.md", page("Testing"));
    await write("guides/project-layout.md", page("Project layout"));
    await write("reference/cli.md", page("CLI"));

    const files = await packDocs({
      source,
      target,
      sections: [
        section("Start", "getting-started", "guides/project-layout"),
        section("Reference", "reference/cli", "guides/testing"),
      ],
      version: "0.2.0",
      site: SITE,
    });

    expect(files).toEqual([
      "README.md",
      "getting-started/index.md",
      "guides/project-layout.md",
      "guides/testing.md",
      "reference/cli.md",
    ]);
    expect(await readFile(join(target, "getting-started/index.md"), "utf8")).toBe(
      "# Getting started\n\nAbout getting started.\n\nThen [test](../guides/testing.md).",
    );
    const index = await readFile(join(target, "README.md"), "utf8");
    expect(index).toContain("Bounda 0.2.0");
    const places = [
      "## Start",
      "(./getting-started/index.md)",
      "(./guides/project-layout.md)",
      "## Reference",
      "(./reference/cli.md)",
      "(./guides/testing.md)",
    ].map((text) => index.indexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  });

  it("replaces what an earlier pack left", async () => {
    await mkdir(join(target, "guides"), { recursive: true });
    await writeFile(join(target, "guides/removed.md"), "old");
    await write("guides/testing.md", page("Testing"));

    await pack("guides/testing");

    await expect(readFile(join(target, "guides/removed.md"), "utf8")).rejects.toThrow();
  });

  it("packs the pages the sidebar lists under another", async () => {
    await write("guides/testing.md", page("Testing"));
    await write("guides/doubles.md", page("Doubles"));
    const pages = [{ slug: "guides/testing", details: [{ slug: "guides/doubles" }] }];

    const files = await packDocs({
      source,
      target,
      sections: [{ label: "Build", groups: [{ label: "Testing", pages }] }],
      version: "0.2.0",
      site: SITE,
    });

    expect(files).toEqual(["README.md", "guides/doubles.md", "guides/testing.md"]);
  });

  it("refuses a page the sidebar does not list and a file that is not Markdown", async () => {
    await write("guides/launch.md", page("Launch"));
    await write("guides/testing.svg", "<svg />");
    await write("guides/testing.mdx.bak", "old");

    await expect(pack("guides/testing")).rejects.toThrow(
      "docs missing from the sidebar or not Markdown: guides/launch.md, guides/testing.mdx.bak, guides/testing.svg",
    );
  });

  it("refuses a sidebar that lists a page there is not", async () => {
    await write("guides/testing.md", page("Testing"));

    await expect(pack("guides/testing", "guides/gone")).rejects.toThrow(
      "the sidebar lists guides/gone, which is no page",
    );
  });

  it("refuses a link to an anchor its page has no heading of, and a page with two headings of one", async () => {
    await write("guides/testing.md", page("Testing", "## Doubles\n"));
    await write("guides/sagas.md", page("Sagas", "See [doubles](/guides/testing/#doubles)."));
    await pack("guides/testing", "guides/sagas");
    await write("guides/sagas.md", page("Sagas", "See [fakes](/guides/testing/#fakes)."));
    await expect(pack("guides/testing", "guides/sagas")).rejects.toThrow(
      "guides/sagas.md: no heading for the link /guides/testing/#fakes",
    );
    await write("guides/sagas.md", page("Sagas", "## Undo\n\n## Undo\n"));
    await expect(pack("guides/testing", "guides/sagas")).rejects.toThrow(
      "guides/sagas.md: two headings make the anchor #undo",
    );
  });

  it("reads an MDX page's anchors from its headings as written", async () => {
    const tabs = [
      'import { TabItem, Tabs } from "@astrojs/starlight/components";',
      "",
      "## Engines",
      "",
      "<Tabs>",
      '  <TabItem label="SQLite">',
      "    Fast.",
      "  </TabItem>",
      "</Tabs>",
    ].join("\n");
    await write("guides/testing.mdx", page("Testing", tabs));
    await write("guides/sagas.md", page("Sagas", "See [engines](/guides/testing/#engines)."));
    await pack("guides/testing", "guides/sagas");
    expect(await readFile(join(target, "guides/sagas.md"), "utf8")).toContain(
      "(./testing.md#engines)",
    );
  });

  it("writes an MDX page as Markdown, and links to it as one", async () => {
    const tabs = [
      'import { TabItem, Tabs } from "@astrojs/starlight/components";',
      "",
      "<Tabs>",
      '  <TabItem label="SQLite">',
      "    Fast.",
      "  </TabItem>",
      "</Tabs>",
    ].join("\n");
    await write("guides/testing.mdx", page("Testing", tabs));
    await write("guides/sagas.md", page("Sagas", "See [testing](/guides/testing/)."));

    const files = await pack("guides/testing", "guides/sagas");

    expect(files).toEqual(["README.md", "guides/sagas.md", "guides/testing.md"]);
    expect(await readFile(join(target, "guides/testing.md"), "utf8")).toBe(
      "# Testing\n\nAbout testing.\n\n**SQLite**\n\nFast.\n",
    );
    expect(await readFile(join(target, "guides/sagas.md"), "utf8")).toContain("(./testing.md)");
  });

  it("leaves a Markdown page's prose alone even where it reads like MDX", async () => {
    await write("guides/sagas.md", page("Sagas", "import the rest\n<Steps>\n"));

    await pack("guides/sagas");

    expect(await readFile(join(target, "guides/sagas.md"), "utf8")).toContain(
      "import the rest\n<Steps>",
    );
  });
});

describe("renderIndex", () => {
  it("lists the pages by section and group, in the sidebar's order, with their descriptions, and under each the ones that go deeper", () => {
    const pages = [
      { path: "guides/a.md", title: "A", description: "First.", body: "" },
      { path: "guides/index.md", title: "Guides", description: "All of them.", body: "" },
      { path: "concepts/z.md", title: "Z", description: "Why.", body: "" },
    ];
    const sections = [
      {
        label: "Build",
        groups: [
          { label: "Deciding", pages: [{ slug: "guides/a", details: [{ slug: "concepts/z" }] }] },
          { label: "Reading", pages: [{ slug: "guides" }] },
        ],
      },
    ];
    expect(renderIndex({ pages, sections, version: "1.2.3", site: SITE })).toBe(
      [
        "# Bounda documentation",
        "",
        "The documentation of Bounda 1.2.3, the version installed next to this file. Read it",
        `instead of guessing an API: it matches the code you run. ${SITE} serves the latest release.`,
        "",
        "## Build",
        "",
        "### Deciding",
        "",
        "- [A](./guides/a.md): First.",
        "  - [Z](./concepts/z.md): Why.",
        "",
        "### Reading",
        "",
        "- [Guides](./guides/index.md): All of them.",
        "",
      ].join("\n"),
    );
  });
});
