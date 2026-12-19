import { posix } from "node:path";
import { slug } from "github-slugger";

export interface Page {
  // Path under the docs root, such as `guides/testing.md`.
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
}

export interface ParsePageArgs {
  readonly path: string;
  readonly source: string;
}

export interface ParsePageFunction {
  (args: ParsePageArgs): Page;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

// The frontmatter of a docs page is flat `key: value` lines; a YAML parser would be a dependency for
// two fields.
const field = (frontmatter: string, key: string): string | undefined => {
  const value = new RegExp(`^${key}: (.+)$`, "m").exec(frontmatter)?.[1]?.trim();
  if (value !== undefined && /^[>|][-+]?$/.test(value)) {
    throw new Error(`${key} is a multi-line value; write it on one line`);
  }
  if (value?.startsWith('"') && value.endsWith('"')) return JSON.parse(value) as string;
  if (value?.startsWith("'") && value.endsWith("'"))
    return value.slice(1, -1).replaceAll("''", "'");
  return value;
};

export const parsePage: ParsePageFunction = ({ path, source }) => {
  const match = FRONTMATTER.exec(source);
  if (match === null) throw new Error(`${path}: no frontmatter`);
  const [, frontmatter = ""] = match;
  const read = (key: string): string | undefined => {
    try {
      return field(frontmatter, key);
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`);
    }
  };
  const title = read("title");
  const description = read("description");
  if (title === undefined || description === undefined) {
    throw new Error(`${path}: the frontmatter needs a title and a description`);
  }
  return {
    path,
    title,
    description,
    body: source.slice(match[0].length),
  };
};

export interface PagePathOfArgs {
  // A site path such as `/guides/testing/`.
  readonly url: string;
  readonly pages: ReadonlySet<string> | ReadonlyMap<string, unknown>;
}

export interface PagePathOfFunction {
  (args: PagePathOfArgs): string | undefined;
}

// The site's `/` has no page of its own; in the pack, the index it writes takes its place.
export const INDEX = "README.md";

export const pagePathOf: PagePathOfFunction = ({ url, pages }) => {
  const slug = url.replace(/^\/|\/$/g, "");
  if (slug === "") return INDEX;
  return [`${slug}.md`, `${slug}/index.md`].find((candidate) => pages.has(candidate));
};

export interface RewriteLinksArgs {
  readonly page: Page;
  // Every page by its path, with the anchors of its headings, as `headingAnchors` reads them.
  readonly pages: ReadonlyMap<string, ReadonlySet<string>>;
  // The docs site, such as `https://docs.bounda.dev`, for links to its static files.
  readonly site: string;
}

export interface RewriteLinksFunction {
  (args: RewriteLinksArgs): string;
}

const FENCE = /^ *(`{3,}|~{3,})/;

// A fence closes only on a line of its own, as CommonMark has it: text after the marker leaves the
// block open, as the site renders it.
const CLOSING = /^ *(`{3,}|~{3,})[ \t]*$/;

const closes = (fence: string, line: string): boolean => {
  const marker = CLOSING.exec(line)?.[1];
  return marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length;
};

// Code samples are left as written: `href="/orders"` in a snippet is the app's route, not a page.
const outsideCode = (body: string, transform: (text: string) => string): string => {
  const parts: string[] = [];
  let text: string[] = [];
  let fence: string | undefined;
  for (const line of body.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) {
      if (text.length > 0) parts.push(transform(text.join("\n")));
      text = [];
      fence = marker;
      parts.push(line);
    } else if (fence !== undefined) {
      parts.push(line);
      if (closes(fence, line)) fence = undefined;
    } else {
      text.push(line);
    }
  }
  if (text.length > 0) parts.push(transform(text.join("\n")));
  return parts.join("\n");
};

// A code span: a run of backticks, what it holds within its paragraph, and a run of the same length.
const CODE_SPAN = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/g;

// Inline code is left as written too: `[x](y)` in a sentence about links is not a link.
const outsideCodeSpans = (text: string, transform: (prose: string) => string): string => {
  let written = "";
  let from = 0;
  for (const span of text.matchAll(CODE_SPAN)) {
    written += transform(text.slice(from, span.index)) + span[0];
    from = span.index + span[0].length;
  }
  return written + transform(text.slice(from));
};

// The destination of an inline link or image, maybe in `<>`, with any title after it.
const INLINE = /(\]\()(<[^>\n]*>|[^)\s]+)((?:[ \t]+"[^"]*")?\))/g;
// A link reference definition, `[label]: destination "title"`, the destination maybe in `<>`; a
// footnote's, `[^label]: text`, is none.
const DEFINITION = /^( {0,3}\[(?!\^)[^\]]+\]:[ \t]*)(<[^>\n]*>|\S+)(.*)$/gm;
// An attribute of its own, not one whose name ends so, such as `data-href`.
const ATTRIBUTE = /(?<![\w-])(src|href)=(["'])(.*?)\2/g;
// A destination that leaves the site: by its scheme, such as `https:` or `mailto:`, or its host.
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

// Links between pages become relative file links, so they work from `node_modules`, in inline links,
// reference definitions and HTML attributes alike. One to a page that does not exist, to an anchor
// no heading of its page has, or relative, which the site resolves against the page's own path,
// throws: a broken link fails the build instead of shipping.
export const rewriteLinks: RewriteLinksFunction = ({ page, pages, site }) => {
  const from = posix.dirname(page.path);
  const anchored = (target: string, anchor: string, link: string): void => {
    // `target` is one of `pages`, as `pagePathOf` found it or as the page itself.
    const anchors = pages.get(target) as ReadonlySet<string>;
    if (anchor !== "" && !anchors.has(decodeURIComponent(anchor.slice(1)))) {
      throw new Error(`${page.path}: no heading for the link ${link}`);
    }
  };
  const toFile = (url: string, anchor: string, link: string): string => {
    if (/\.[a-z0-9]+$/i.test(url)) return `${site}${url}`;
    const target = pagePathOf({ url, pages });
    if (target === undefined) throw new Error(`${page.path}: no page for the link ${url}`);
    anchored(target, anchor, link);
    const relative = posix.relative(from, target);
    return relative.startsWith(".") ? relative : `./${relative}`;
  };
  const destination = (link: string): string => {
    if (EXTERNAL.test(link)) return link;
    const hash = link.indexOf("#");
    const url = hash === -1 ? link : link.slice(0, hash);
    const anchor = hash === -1 ? "" : link.slice(hash);
    if (url === "") {
      anchored(page.path, anchor, link);
      return link;
    }
    if (!url.startsWith("/")) {
      throw new Error(
        `${page.path}: the link ${link} is relative, which the site resolves against the page's own path; write its site path, such as /guides/testing/`,
      );
    }
    return `${toFile(url, anchor, link)}${anchor}`;
  };
  const bracketed = (link: string): string =>
    link.startsWith("<") ? `<${destination(link.slice(1, -1))}>` : destination(link);
  const inProse = (text: string): string =>
    text
      .replace(
        INLINE,
        (_, open: string, link: string, rest: string) => `${open}${bracketed(link)}${rest}`,
      )
      .replace(
        ATTRIBUTE,
        (_, attribute: string, quote: string, link: string) =>
          `${attribute}=${quote}${destination(link)}${quote}`,
      );
  // Definitions are read over whole lines, before code spans: none starts inside one.
  const defined = (text: string): string =>
    text.replace(
      DEFINITION,
      (_, label: string, link: string, rest: string) => `${label}${bracketed(link)}${rest}`,
    );
  return outsideCode(page.body, (text) => outsideCodeSpans(defined(text), inProse));
};

export interface HeadingAnchorsFunction {
  (page: Pick<Page, "path" | "body">): ReadonlySet<string>;
}

// Up to three spaces before it, as CommonMark allows.
const HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?=\S)/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
// A line that starts a block of its own, so no setext heading's text: a table or HTML.
const BLOCK = /^ {0,3}[|<]/;
// Code indented four spaces, which cannot interrupt a paragraph nor another block.
const INDENTED = /^(?: {4}|\t)/;
const CONTAINER = /^ *:::/;

// What a heading reads as text: its links' text, without the marks of emphasis nor the tags of
// HTML, and its code as written, `<name>` in it text; the slug drops the backticks.
const headingText = (heading: string): string =>
  heading
    .split(/(`[^`]*`)/)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part
            .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/<[^>]+>/g, "")
            .replace(/\*/g, ""),
    )
    .join("");

interface ListItem {
  // The markers of the blockquotes it is in.
  readonly quotes: string;
  // How far its content is indented.
  readonly indent: number;
}

interface Paragraph {
  // The blockquotes and list item it started in, where its underline has to be; `null` for a block
  // of another kind, whose lines that follow continue it and which no underline makes a heading.
  readonly container: string | null;
  readonly lines: string[];
}

// A line that can only go on with a paragraph's text.
const prose = (content: string): boolean =>
  ![LIST_ITEM, THEMATIC_BREAK, SETEXT, HEADING, BLOCK, CONTAINER, INDENTED].some((block) =>
    block.test(content),
  );

// The anchors the site gives a page's headings, as Astro names them: `github-slugger` over each
// heading's text. Two headings of one anchor throw: Astro numbers the second, and every link written
// to the anchor lands on the first; with none repeated, no anchor takes a number.
export const headingAnchors: HeadingAnchorsFunction = ({ path, body }) => {
  const anchors = new Set<string>();
  const add = (heading: string): void => {
    const anchor = slug(headingText(heading));
    if (anchors.has(anchor)) {
      throw new Error(`${path}: two headings make the anchor #${anchor}; name one apart`);
    }
    anchors.add(anchor);
  };
  outsideCode(body, (text) => {
    let item: ListItem | null = null;
    let open: Paragraph | null = null;
    for (const line of text.split("\n")) {
      let content = line;
      let quotes = "";
      for (let quote = QUOTE.exec(content); quote !== null; quote = QUOTE.exec(content)) {
        content = content.slice(quote[0].length);
        quotes += ">";
      }
      const blank = content.trim() === "";
      const indent = content.length - content.trimStart().length;
      const outside = item !== null && (item.quotes !== quotes || (!blank && indent < item.indent));
      // A paragraph's text may go on lazily outside the blockquotes and the list item it is in.
      if (outside && open?.container != null && prose(content)) {
        open.lines.push(content.trim());
        continue;
      }
      if (outside) item = null;
      const base: number = item?.indent ?? 0;
      content = content.slice(base);
      const marker = THEMATIC_BREAK.test(content) ? null : LIST_ITEM.exec(content);
      if (marker !== null) {
        item = { quotes, indent: base + marker[0].length };
        content = content.slice(marker[0].length);
        open = null;
      }
      const container = JSON.stringify([quotes, item?.indent]);
      const heading = HEADING.exec(content)?.[1];
      if (heading !== undefined) {
        add(heading);
        open = null;
      } else if (blank || CONTAINER.test(content)) {
        open = null;
      } else if (SETEXT.test(content) && open !== null && open.container === container) {
        add(open.lines.join("\n"));
        open = null;
      } else if (THEMATIC_BREAK.test(content)) {
        open = null;
      } else if (BLOCK.test(content)) {
        open = { container: null, lines: [] };
      } else if (open === null) {
        if (!INDENTED.test(content)) open = { container, lines: [content.trim()] };
      } else {
        open.lines.push(content.trim());
      }
    }
    return text;
  });
  return anchors;
};

export interface RenderAsidesFunction {
  (body: string): string;
}

const ASIDE_OPEN = /^:::(note|tip|caution|danger)(?:\[(.+)\])?$/;

// Starlight's `:::note` blocks become blockquotes, which any Markdown reader shows; code inside
// one stays in the quote, and `:::` inside a code block is code.
export const renderAsides: RenderAsidesFunction = (body) => {
  const lines: string[] = [];
  let fence: string | undefined;
  let inAside = false;
  for (const line of body.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    const inCode = fence !== undefined;
    if (fence !== undefined) {
      if (closes(fence, line)) fence = undefined;
    } else if (marker !== undefined) {
      fence = marker;
    }
    const open = inCode || marker !== undefined ? null : ASIDE_OPEN.exec(line);
    if (!inAside && open !== null) {
      const [, kind = "", title] = open;
      const label = `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
      lines.push(`> **${title === undefined ? label : `${label}: ${title}`}**`, ">");
      inAside = true;
    } else if (inAside && !inCode && line === ":::") {
      inAside = false;
    } else if (inAside) {
      lines.push(line === "" ? ">" : `> ${line}`);
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
};

export interface RenderComponentsArgs {
  readonly path: string;
  readonly body: string;
}

export interface RenderComponentsFunction {
  (args: RenderComponentsArgs): string;
}

const STARLIGHT_IMPORT = /^import \{[^}]*\} from "@astrojs\/starlight\/components";$/;
// A component of the docs site that only a browser can show: it goes with its import and the caption
// it wraps, so the page has to read without it.
const SITE_ONLY: ReadonlySet<string> = new Set(["Live"]);
const SITE_IMPORT = /^import (\w+) from "(?:\.\.\/)+components\/[\w/-]+\.astro";$/;
const COMPONENT = /^<(\/?)([A-Z]\w*)([^>]*?)\/?>$/;
// Any other capitalised tag outside inline code: a component inside a sentence, or one whose tag
// spans lines, which a Markdown reader would get as raw JSX.
const STRAY_COMPONENT = /<\/?[A-Z]/;
const LABEL = /\blabel="([^"]*)"/;
// Components with a plain Markdown form: their tags go, and what they wrap stays. A tab becomes its
// label in bold over its content.
const UNWRAPPED: ReadonlySet<string> = new Set(["Tabs", "Steps", "FileTree"]);

// Pages are MDX only for Starlight's layout components and what runs live on the site; any other
// component has no Markdown form and throws, so a page that needs one is a decision, not a silent loss.
export const renderComponents: RenderComponentsFunction = ({ path, body }) => {
  const lines: string[] = [];
  // Outside code, a blank line where a dropped tag leaves two in a row is not repeated.
  const prose = (line: string): void => {
    if (line !== "" || lines.at(-1) !== "") lines.push(line);
  };
  let fence: string | undefined;
  let indent: number | undefined;
  let inTab = false;
  let inSiteOnly = false;
  for (const raw of body.split("\n")) {
    if (inSiteOnly) {
      const closed = COMPONENT.exec(raw.trim());
      inSiteOnly = !(closed?.[1] === "/" && SITE_ONLY.has(closed[2] ?? ""));
      continue;
    }
    const blank = raw.trim() === "";
    const depth = raw.length - raw.trimStart().length;
    if (inTab && indent === undefined && !blank) indent = depth;
    const line = !inTab ? raw : blank ? "" : raw.slice(Math.min(indent ?? 0, depth));
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (closes(fence, line)) fence = undefined;
      lines.push(line);
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      lines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("import ")) {
      if (!STARLIGHT_IMPORT.test(trimmed) && !SITE_ONLY.has(SITE_IMPORT.exec(trimmed)?.[1] ?? ""))
        throw new Error(`${path}: cannot pack the import ${trimmed}`);
      continue;
    }
    const tag = COMPONENT.exec(trimmed);
    if (tag === null) {
      if (STRAY_COMPONENT.test(line.replace(/`[^`]*`/g, ""))) {
        throw new Error(`${path}: a component must take a line of its own: ${trimmed}`);
      }
      prose(line);
      continue;
    }
    const [, closing = "", name = "", attributes = ""] = tag;
    if (UNWRAPPED.has(name)) continue;
    if (SITE_ONLY.has(name)) {
      inSiteOnly = !trimmed.endsWith("/>");
      continue;
    }
    if (name !== "TabItem") {
      throw new Error(`${path}: <${name}> has no Markdown form; use Tabs, Steps or FileTree`);
    }
    if (closing === "/") {
      inTab = false;
      indent = undefined;
      prose("");
    } else {
      const label = LABEL.exec(attributes)?.[1];
      if (label === undefined) throw new Error(`${path}: a <TabItem> needs a label`);
      inTab = true;
      prose(`**${label}**`);
      prose("");
    }
  }
  return lines.join("\n");
};

export interface RenderPageFunction {
  (args: RewriteLinksArgs): string;
}

export const renderPage: RenderPageFunction = (args) =>
  `# ${args.page.title}\n\n${args.page.description}\n\n${renderAsides(rewriteLinks(args)).trimStart()}`;
