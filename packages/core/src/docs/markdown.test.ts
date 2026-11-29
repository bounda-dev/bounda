import { describe, expect, it } from "vitest";
import {
  headingAnchors,
  pagePathOf,
  parsePage,
  renderAsides,
  renderComponents,
  renderPage,
  rewriteLinks,
} from "./markdown.ts";

const SITE = "https://docs.bounda.dev";
const pages: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["getting-started/index.md", new Set<string>()],
  ["guides/testing.md", new Set(["doubles", "über-uns"])],
  ["guides/sagas.md", new Set(["doubles"])],
  ["concepts/how-it-runs.md", new Set<string>()],
]);

const page = (body: string, path = "guides/sagas.md") => ({
  path,
  title: "Sagas",
  description: "Steps that undo.",
  order: 2,
  body,
});

describe("parsePage", () => {
  it("reads the title, the description and the sidebar order, and keeps the body", () => {
    const source =
      "---\ntitle: Testing\ndescription: An app in memory.\nsidebar:\n  order: 3\n---\n\nBody.\n";
    expect(parsePage({ path: "guides/testing.md", source })).toEqual({
      path: "guides/testing.md",
      title: "Testing",
      description: "An app in memory.",
      order: 3,
      body: "\nBody.\n",
    });
  });

  it("unquotes a quoted title or description", () => {
    const source = `---\ntitle: 'It''s here'\ndescription: "Files: \\"where\\" they go."\n---\n`;
    const parsed = parsePage({ path: "guides/project-layout.md", source });
    expect([parsed.title, parsed.description]).toEqual(["It's here", 'Files: "where" they go.']);
  });

  it("trims a value and unquotes only a value quoted at both ends", () => {
    const source = [
      "---",
      'title: "Exactly once" per batch  ',
      'description: Read "how it runs" and the "outbox"',
      "---",
      "",
    ].join("\n");
    expect(parsePage({ path: "a.md", source })).toMatchObject({
      title: '"Exactly once" per batch',
      description: 'Read "how it runs" and the "outbox"',
    });
    const single = "---\ntitle: 'Quoted' then not\ndescription: not then 'quoted'\n---\n";
    expect(parsePage({ path: "a.md", source: single })).toMatchObject({
      title: "'Quoted' then not",
      description: "not then 'quoted'",
    });
  });

  it("reads the order only from sidebar's own line, as a whole number", () => {
    const nested = "---\ntitle: A\ndescription: B\nsidebar:\n  badge:\n    order: 9\n---\n";
    expect(parsePage({ path: "a.md", source: nested }).order).toBe(Number.POSITIVE_INFINITY);
    const odd = "---\ntitle: A\ndescription: B\nsidebar:\n  order: 1st\n---\n";
    expect(parsePage({ path: "a.md", source: odd }).order).toBe(Number.POSITIVE_INFINITY);
    const big = "---\ntitle: A\ndescription: B\nsidebar:\n  order: 12\n---\n";
    expect(parsePage({ path: "a.md", source: big }).order).toBe(12);
  });

  it("reads a value that only starts or ends with > or | as it is", () => {
    const source = "---\ntitle: Pipes |\ndescription: >= one line\n---\n";
    expect(parsePage({ path: "a.md", source })).toMatchObject({
      title: "Pipes |",
      description: ">= one line",
    });
  });

  it("refuses a multi-line title or description, which it cannot read", () => {
    const source = "---\ntitle: A\ndescription: >-\n  Folded\n  text.\n---\n";
    expect(() => parsePage({ path: "a.md", source })).toThrow(
      "a.md: description is a multi-line value; write it on one line",
    );
    expect(() =>
      parsePage({ path: "a.md", source: "---\ntitle: |\n  A\ndescription: B\n---\n" }),
    ).toThrow("a.md: title is a multi-line value; write it on one line");
  });

  it("sorts a page without an order last", () => {
    const source = "---\ntitle: CLI\ndescription: Commands.\n---\nBody";
    expect(parsePage({ path: "reference/cli.md", source }).order).toBe(Number.POSITIVE_INFINITY);
  });

  it("refuses a page without frontmatter, a title or a description", () => {
    expect(() => parsePage({ path: "a.md", source: "# A" })).toThrow("a.md: no frontmatter");
    expect(() => parsePage({ path: "a.md", source: "---\ntitle: A\n---\n" })).toThrow(
      "a.md: the frontmatter needs a title and a description",
    );
    expect(() => parsePage({ path: "a.md", source: "---\ndescription: A\n---\n" })).toThrow(
      "a.md: the frontmatter needs a title and a description",
    );
  });
});

describe("pagePathOf", () => {
  it("finds a page by its file or by the index of its directory", () => {
    expect(pagePathOf({ url: "/guides/testing/", pages })).toBe("guides/testing.md");
    expect(pagePathOf({ url: "/getting-started/", pages })).toBe("getting-started/index.md");
    expect(pagePathOf({ url: "/guides/missing/", pages })).toBeUndefined();
  });
});

describe("rewriteLinks", () => {
  it("points links to pages at their Markdown files, relative to the page, with the anchor", () => {
    const body =
      "See [testing](/guides/testing/#doubles), [how](/concepts/how-it-runs/) and [start](/getting-started/).";
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      "See [testing](./testing.md#doubles), [how](../concepts/how-it-runs.md) and [start](../getting-started/index.md).",
    );
  });

  it("points static files at the site, and pages at their files, in Markdown links and in HTML attributes", () => {
    const body =
      '![flow](/flow-light.svg)\n<img src="/flow-dark.svg" />\n<a href="/og.jpg">\n<a href="/guides/testing/">';
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      `![flow](${SITE}/flow-light.svg)\n<img src="${SITE}/flow-dark.svg" />\n<a href="${SITE}/og.jpg">\n<a href="./testing.md">`,
    );
  });

  it("leaves external links and anchors on the same page alone", () => {
    const body = "[GitHub](https://github.com/bounda-dev/bounda) and [below](#doubles)";
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(body);
  });

  it("points a link to the site's front page at the index the pack writes", () => {
    expect(rewriteLinks({ page: page("[the docs](/)"), pages, site: SITE })).toBe(
      "[the docs](../README.md)",
    );
  });

  it("leaves code samples as written", () => {
    const body = [
      "[testing](/guides/testing/)",
      "```tsx",
      '<a href="/orders">[back](/orders/)</a>',
      "```",
      "~~~~",
      "```",
      'src="/still-code"',
      "~~~~",
      "[how](/concepts/how-it-runs/)",
    ].join("\n");
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      [
        "[testing](./testing.md)",
        "```tsx",
        '<a href="/orders">[back](/orders/)</a>',
        "```",
        "~~~~",
        "```",
        'src="/still-code"',
        "~~~~",
        "[how](../concepts/how-it-runs.md)",
      ].join("\n"),
    );
  });

  it("ends a code block only at a fence of its own kind and at least its length", () => {
    const body = [
      "First [link](/guides/testing/)",
      "and a second line.",
      "````md",
      "```",
      "~~~~",
      "[still code](/nowhere/)",
      "````",
      "[after](/guides/testing/)",
      "```",
      "[ends in code](/nowhere/)",
      "```",
    ].join("\n");
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      [
        "First [link](./testing.md)",
        "and a second line.",
        "````md",
        "```",
        "~~~~",
        "[still code](/nowhere/)",
        "````",
        "[after](./testing.md)",
        "```",
        "[ends in code](/nowhere/)",
        "```",
      ].join("\n"),
    );
  });

  it("refuses a link to a page that does not exist", () => {
    expect(() => rewriteLinks({ page: page("[gone](/guides/gone/)"), pages, site: SITE })).toThrow(
      "guides/sagas.md: no page for the link /guides/gone/",
    );
  });

  it("keeps a block open past a fence with text after it, as the site renders it", () => {
    const body = [
      "```ts",
      "code",
      "``` [still code](/nowhere/)",
      "```",
      "[after](/guides/testing/)",
    ].join("\n");
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      ["```ts", "code", "``` [still code](/nowhere/)", "```", "[after](./testing.md)"].join("\n"),
    );
    expect([
      ...headingAnchors({ path: "a.md", body: "```\n``` x\n## Hidden\n```\n## Shown" }),
    ]).toEqual(["shown"]);
  });

  it("refuses a link to an anchor no heading of its page has, on another page or the same", () => {
    expect(() =>
      rewriteLinks({ page: page("[gone](/guides/testing/#gone)"), pages, site: SITE }),
    ).toThrow("guides/sagas.md: no heading for the link /guides/testing/#gone");
    expect(() => rewriteLinks({ page: page("[gone](#gone)"), pages, site: SITE })).toThrow(
      "guides/sagas.md: no heading for the link #gone",
    );
    expect(() =>
      rewriteLinks({ page: page("[a](/getting-started/#)"), pages, site: SITE }),
    ).toThrow("guides/sagas.md: no heading for the link /getting-started/#");
  });

  it("checks and points the destinations of reference definitions as those of inline links", () => {
    const body = [
      "See [testing][t], [below][b], [start][s] and [GitHub][g].",
      "",
      '[t]: /guides/testing/#doubles "Testing"',
      "[b]: #doubles",
      "   [s]: </getting-started/>",
      "[g]: https://github.com/bounda-dev/bounda#readme",
    ].join("\n");
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      [
        "See [testing][t], [below][b], [start][s] and [GitHub][g].",
        "",
        '[t]: ./testing.md#doubles "Testing"',
        "[b]: #doubles",
        "   [s]: <../getting-started/index.md>",
        "[g]: https://github.com/bounda-dev/bounda#readme",
      ].join("\n"),
    );
    for (const [definition, error] of [
      ["[t]: /guides/testing/#gone", "no heading for the link /guides/testing/#gone"],
      ["[b]: #gone", "no heading for the link #gone"],
      ["[x]: </guides/gone/>", "no page for the link /guides/gone/"],
    ] as const) {
      expect(() => rewriteLinks({ page: page(definition), pages, site: SITE })).toThrow(
        `guides/sagas.md: ${error}`,
      );
    }
  });

  it("checks the anchor of an HTML link, to another page or the same, in either quotes", () => {
    const body = `<a href="/guides/testing/#doubles">\n<a href='#doubles'>\n<a href="https://x.dev/#y">`;
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      `<a href="./testing.md#doubles">\n<a href='#doubles'>\n<a href="https://x.dev/#y">`,
    );
    for (const [link, error] of [
      ['<a href="/guides/testing/#gone">', "no heading for the link /guides/testing/#gone"],
      ["<a href='#gone'>", "no heading for the link #gone"],
    ] as const) {
      expect(() => rewriteLinks({ page: page(link), pages, site: SITE })).toThrow(
        `guides/sagas.md: ${error}`,
      );
    }
  });

  it("refuses a relative link, which the site resolves against the page's own path, in every form", () => {
    for (const link of [
      "[a](testing.md#doubles)",
      "[a](../concepts/how-it-runs/)",
      "[a]: testing.md#doubles",
      '<a href="testing.md#doubles">',
      '<img src="flow.svg" />',
    ]) {
      expect(() => rewriteLinks({ page: page(link), pages, site: SITE }), link).toThrow(
        "is relative, which the site resolves against the page's own path; write its site path",
      );
    }
    expect(() => rewriteLinks({ page: page("[a](testing.md)"), pages, site: SITE })).toThrow(
      "guides/sagas.md: the link testing.md is relative",
    );
    const external = "[mail](mailto:a@b.dev), [cdn](//cdn.dev/x.js), [ftp](FTP://x.dev/a)";
    expect(rewriteLinks({ page: page(external), pages, site: SITE })).toBe(external);
  });

  it("reads a footnote's definition as no link, and an attribute whose name ends in href as none", () => {
    const body =
      'A claim.[^1]\n\n[^1]: Article 44 of the GDPR.\n<div data-href="local" hx-src="x"></div>';
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(body);
  });

  it("checks and points an inline destination written in angle brackets", () => {
    expect(rewriteLinks({ page: page("[a](</guides/testing/#doubles>)"), pages, site: SITE })).toBe(
      "[a](<./testing.md#doubles>)",
    );
    expect(() =>
      rewriteLinks({ page: page("[a](</guides/testing/#gone>)"), pages, site: SITE }),
    ).toThrow("guides/sagas.md: no heading for the link /guides/testing/#gone");
  });

  it("ends a code span with its paragraph, so a backtick left open hides no link after it", () => {
    expect(() =>
      rewriteLinks({
        page: page("Press the ` key.\n\nSee [gone](#gone) and `code`."),
        pages,
        site: SITE,
      }),
    ).toThrow("no heading for the link #gone");
  });

  it("leaves links in inline code as written, before and after it and across lines", () => {
    const body =
      'Write `[a](b.md)` or ``[c](d.md)`x`` and `<a href="e">\nf`, not [real](/guides/testing/).';
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      'Write `[a](b.md)` or ``[c](d.md)`x`` and `<a href="e">\nf`, not [real](./testing.md).',
    );
    expect(() =>
      rewriteLinks({ page: page("`code` then [gone](#gone)"), pages, site: SITE }),
    ).toThrow("no heading for the link #gone");
  });

  it("reads an anchor written encoded as its heading's, and leaves one in code unread", () => {
    const body = "[us](/guides/testing/#%C3%BCber-uns)\n```md\n[gone](#gone)\n```";
    expect(rewriteLinks({ page: page(body), pages, site: SITE })).toBe(
      "[us](./testing.md#%C3%BCber-uns)\n```md\n[gone](#gone)\n```",
    );
  });
});

describe("headingAnchors", () => {
  it("names each heading as the site does, from its text, outside code", () => {
    const body = [
      "# Top",
      "## `bounda forget-ledger apply` and **more**",
      "### Recipients, [declared](/guides/x/) late #",
      "#### ¿Qué <code>pasa</code>?",
      "### Processes: `processes/<name>/` and `**`",
      "#### Odd <i>tag</i> `",
      "##No space, no heading",
      "```md",
      "## Inside code",
      "```",
      "###### Six_levels",
      "####### Seven",
    ].join("\n");
    expect([...headingAnchors({ path: "a.md", body })]).toEqual([
      "top",
      "bounda-forget-ledger-apply-and-more",
      "recipients-declared-late",
      "qué-pasa",
      "processes-processesname-and-",
      "odd-tag-",
      "six_levels",
    ]);
  });

  it("names setext headings, of one line or several, and headings indented or quoted as the site does", () => {
    const body = [
      "Top",
      "===",
      "",
      "Two",
      "lines",
      "---",
      "",
      "   ### Indented",
      "> ## Quoted",
      ">## Close",
      "    ## Code, indented four",
      "",
      "After a break",
      "",
      "---",
      "",
      "- an item",
      "lazily continued",
      "---",
      "",
      "| a |",
      "---",
      "",
      "***",
      "Under a break",
      "---",
      "",
      ":::note",
      "In an aside",
      "---",
      ":::",
      "#hash",
      "===",
    ].join("\n");
    expect([...headingAnchors({ path: "a.md", body })]).toEqual([
      "top",
      "twolines",
      "indented",
      "quoted",
      "close",
      "under-a-break",
      "in-an-aside",
      "hash",
    ]);
  });

  it("starts a setext heading only from the paragraph right above it, its lines trimmed", () => {
    const body = [
      "## Atx",
      "---",
      "",
      "Para",
      "   ",
      "---",
      "Under",
      "===",
      "===",
      "",
      "Text a break ends",
      "___",
      "Broken",
      "---",
      "",
      "  Indented",
      " paragraph",
      "===",
    ].join("\n");
    expect([...headingAnchors({ path: "a.md", body })]).toEqual([
      "atx",
      "under",
      "broken",
      "indentedparagraph",
    ]);
  });

  it("names headings in blockquotes and list items, setext ones only when their underline is in the same place", () => {
    const body = [
      "> Quoted",
      "> ---",
      "",
      "> Not quoted",
      "---",
      "",
      "- Item",
      "  ---",
      "",
      "1. ## In a list",
      "",
      "- Outer",
      "  - Inner",
      "    ===",
      "",
      "- Lazy",
      "continued",
      "---",
      "",
      "> - Quoted item",
      ">   ---",
      "",
      "* * *",
      "Under a break",
      "---",
      "",
      "- Lazily",
      " continued",
      "  ---",
      "",
      "> Quoted and",
      "lazy",
      "> ===",
      "",
      "> - Left",
      "",
      "    Code",
      "    ---",
      "",
      "- Code in it",
      "",
      "      Code",
      "  Out of the code",
      "  ---",
      "",
      "Text",
      "    indented on",
      "---",
      "",
      "| a |",
      "    | b |",
      "---",
      "",
      "Before HTML",
      "<div>",
      "    indented in it",
      "In it too",
      "---",
      "",
      "    Code",
      "---",
    ].join("\n");
    expect([...headingAnchors({ path: "a.md", body })]).toEqual([
      "quoted",
      "item",
      "in-a-list",
      "inner",
      "quoted-item",
      "under-a-break",
      "lazilycontinued",
      "quoted-andlazy",
      "out-of-the-code",
      "textindented-on",
    ]);
  });

  it("starts no setext heading inside code, nor from a line a code block ends", () => {
    const body = ["```", "Code", "---", "```", "---", "Text", "```", "---", "```"].join("\n");
    expect([...headingAnchors({ path: "a.md", body })]).toEqual([]);
  });

  it("refuses two headings of one anchor, which every link to it would reach the first of", () => {
    expect(() =>
      headingAnchors({ path: "guides/a.md", body: "## Restores\n\n### Restores\n" }),
    ).toThrow("guides/a.md: two headings make the anchor #restores; name one apart");
    expect(() => headingAnchors({ path: "a.md", body: "## `Exit` codes\n## Exit codes" })).toThrow(
      "#exit-codes",
    );
    expect(() =>
      headingAnchors({ path: "a.md", body: "Exit codes\n---\n\n## Exit codes" }),
    ).toThrow("#exit-codes");
  });
});

describe("renderAsides", () => {
  it("turns an aside into a blockquote headed by its kind and its title", () => {
    expect(renderAsides("Before.\n\n:::caution[0.x]\nIt can change.\n\nRead the log.\n:::\n")).toBe(
      "Before.\n\n> **Caution: 0.x**\n>\n> It can change.\n>\n> Read the log.\n",
    );
  });

  it("uses the kind alone when the aside has no title", () => {
    expect(renderAsides(":::tip\nCall outside first.\n:::")).toBe(
      "> **Tip**\n>\n> Call outside first.",
    );
  });

  it("keeps a code block inside an aside in the quote, and leaves ::: inside code alone", () => {
    const body = [
      ":::note",
      "Run it:",
      "```bash",
      ":::",
      "```",
      "Done.",
      ":::",
      "```md",
      ":::tip",
      "```",
    ].join("\n");
    expect(renderAsides(body)).toBe(
      [
        "> **Note**",
        ">",
        "> Run it:",
        "> ```bash",
        "> :::",
        "> ```",
        "> Done.",
        "```md",
        ":::tip",
        "```",
      ].join("\n"),
    );
  });

  it("closes an aside only outside its code, after a code block of several lines", () => {
    const body = [
      "::: not an aside",
      ":::tip",
      "```ts",
      "const a = 1;",
      ":::",
      "const b = 2;",
      "```",
      ":::",
      "After.",
      ":::note",
      "````",
      "```",
      "````",
      ":::",
    ].join("\n");
    expect(renderAsides(body)).toBe(
      [
        "::: not an aside",
        "> **Tip**",
        ">",
        "> ```ts",
        "> const a = 1;",
        "> :::",
        "> const b = 2;",
        "> ```",
        "After.",
        "> **Note**",
        ">",
        "> ````",
        "> ```",
        "> ````",
      ].join("\n"),
    );
  });

  it("leaves text without asides alone", () => {
    expect(renderAsides("A paragraph with ::: in it.")).toBe("A paragraph with ::: in it.");
  });
});

describe("renderComponents", () => {
  const render = (lines: readonly string[]) =>
    renderComponents({ path: "guides/testing.mdx", body: lines.join("\n") });

  it("drops Starlight's imports and the tags of Tabs, Steps and FileTree, keeping what they wrap", () => {
    expect(
      render([
        'import { FileTree, Steps } from "@astrojs/starlight/components";',
        "",
        "<Steps>",
        "",
        "1. Run it.",
        "",
        "</Steps>",
        "",
        "<FileTree>",
        "- app/",
        "  - main.ts",
        "</FileTree>",
      ]),
    ).toBe("\n1. Run it.\n\n- app/\n  - main.ts");
  });

  it("turns each tab into its label in bold over its content, unindented", () => {
    expect(
      render([
        '<Tabs syncKey="database">',
        '  <TabItem label="SQLite">',
        "    In memory.",
        "",
        "    ```ts",
        "    sqlite({ memory: true });",
        "      nested();",
        "    ```",
        "  </TabItem>",
        '  <TabItem label="PostgreSQL">',
        "    A container.",
        "  </TabItem>",
        "</Tabs>",
        "After.",
      ]),
    ).toBe(
      [
        "**SQLite**",
        "",
        "In memory.",
        "",
        "```ts",
        "sqlite({ memory: true });",
        "  nested();",
        "```",
        "",
        "**PostgreSQL**",
        "",
        "A container.",
        "",
        "After.",
      ].join("\n"),
    );
  });

  it("takes a tab's indentation from its first line with text", () => {
    expect(render(['<TabItem label="A">', "  ", "    Text.", "  </TabItem>"])).toBe(
      "**A**\n\nText.\n",
    );
  });

  it("refuses a tab without a label", () => {
    expect(() => render(["<TabItem>", "</TabItem>"])).toThrow(
      "guides/testing.mdx: a <TabItem> needs a label",
    );
  });

  it("leaves tags and imports inside code blocks as written", () => {
    const lines = ["```mdx", 'import { Card } from "./card";', "<Card />", "```"];
    expect(render(lines)).toBe(lines.join("\n"));
  });

  it("keeps a code block's blank lines as written", () => {
    const lines = ["```ts", "const a = 1;", "", "", "const b = 2;", "```"];
    expect(render(lines)).toBe(lines.join("\n"));
  });

  it("refuses a component inside a sentence or a tag split over lines, but not inline code", () => {
    expect(() => render(['See <Badge text="new" /> here.'])).toThrow(
      'guides/testing.mdx: a component must take a line of its own: See <Badge text="new" /> here.',
    );
    expect(() => render(["<TabItem", '  label="A">', "</TabItem>"])).toThrow(
      "a component must take a line of its own: <TabItem",
    );
    expect(render(["Write `<Tabs>` around them."])).toBe("Write `<Tabs>` around them.");
  });

  it("refuses any other component and any other import", () => {
    expect(() => render(['<Card title="A">', "</Card>"])).toThrow(
      "guides/testing.mdx: <Card> has no Markdown form; use Tabs, Steps or FileTree",
    );
    expect(() => render(["<Aside />"])).toThrow("<Aside> has no Markdown form");
    expect(() => render(['import { Card } from "./card";'])).toThrow(
      'guides/testing.mdx: cannot pack the import import { Card } from "./card";',
    );
  });
});

describe("renderPage", () => {
  it("heads the page with its title and description, then the rewritten body", () => {
    const body = "\n:::note\nSee [testing](/guides/testing/).\n:::\n";
    expect(renderPage({ page: page(body), pages, site: SITE })).toBe(
      "# Sagas\n\nSteps that undo.\n\n> **Note**\n>\n> See [testing](./testing.md).\n",
    );
  });
});
