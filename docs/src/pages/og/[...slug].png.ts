import { getCollection } from "astro:content";
import type { GetStaticPaths } from "astro";
import { SECTIONS } from "../../sidebar.ts";
import { SITE } from "../../site.ts";
import { socialCard } from "../../social-card.ts";

// One card per page at /og/<page id>.png; route-data.ts points each page's og:image here.
export const getStaticPaths = (async () => {
  const pages = await getCollection("docs");
  const placed = SECTIONS.flatMap(({ label, groups }) =>
    groups
      .flatMap((group) => group.pages)
      .map(({ slug }, index) => [slug, `${label} ${String(index + 1).padStart(2, "0")}`] as const),
  );
  const positions = new Map(placed);
  return pages.map((entry) => {
    return {
      params: { slug: entry.id },
      props: {
        group: positions.get(entry.id),
        title: entry.data.title,
        description: entry.data.description,
      },
    };
  });
}) satisfies GetStaticPaths;

interface Props {
  readonly group: string | undefined;
  readonly title: string;
  readonly description: string | undefined;
}

export const GET = async ({ props }: { readonly props: Props }) =>
  new Response(await socialCard({ ...props, site: SITE }), {
    headers: { "Content-Type": "image/png" },
  });
