import { getCollection } from "astro:content";
import type { GetStaticPaths } from "astro";
import { numberOf, SECTIONS } from "../../sidebar.ts";
import { SITE } from "../../site.ts";
import { socialCard } from "../../social-card.ts";

// One card per page at /og/<page id>.png; route-data.ts points each page's og:image here.
export const getStaticPaths = (async () => {
  const pages = await getCollection("docs");
  const placed = SECTIONS.flatMap(({ label, groups }) =>
    groups
      .flatMap((group) => group.pages)
      .flatMap(({ slug, details = [] }, index) => [
        [slug, `${label} ${numberOf({ page: index + 1 })}`] as const,
        ...details.map(
          (detail, at) =>
            [detail.slug, `${label} ${numberOf({ page: index + 1, detail: at + 1 })}`] as const,
        ),
      ]),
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
