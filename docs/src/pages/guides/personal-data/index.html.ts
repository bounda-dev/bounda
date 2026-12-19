import type { APIRoute } from "astro";
import { movedFrom } from "../../../moved.ts";
import { SITE } from "../../../site.ts";

// The page that became a section of its own. A redirect of Astro's would drop the anchor, which says
// which of the new pages the reader was after, and a page of Astro's would be in the sitemap.
const TARGET = "/personal-data/";
const MOVED = JSON.stringify(movedFrom("/guides/personal-data/") ?? {});

export const GET: APIRoute = () =>
  new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Personal data</title>
    <meta name="robots" content="noindex" />
    <link rel="canonical" href="${SITE}${TARGET}" />
    <script>
      const moved = ${MOVED};
      const anchor = location.hash.slice(1);
      location.replace(Object.hasOwn(moved, anchor) ? moved[anchor] : "${TARGET}");
    </script>
    <noscript><meta http-equiv="refresh" content="0;url=${TARGET}" /></noscript>
  </head>
  <body>
    <a href="${TARGET}">Personal data</a>
  </body>
</html>
`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
