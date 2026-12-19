import type { StarlightRouteData } from "@astrojs/starlight/route-data";

type SidebarEntry = StarlightRouteData["sidebar"][number];
export type SidebarLink = Extract<SidebarEntry, { type: "link" }>;

export interface PositionedLink {
  readonly link: SidebarLink;
  // Its number in the section, as the ledger writes a position.
  readonly number: string;
}

export interface PositionedGroup {
  readonly label: string;
  readonly links: readonly PositionedLink[];
}

export interface PositionedSection {
  readonly label: string;
  // Where the section starts, which its name in the header links to.
  readonly href: string;
  readonly isCurrent: boolean;
  readonly groups: readonly PositionedGroup[];
}

export interface DocsSectionsOfFunction {
  (sidebar: readonly SidebarEntry[]): readonly PositionedSection[];
}

const linksOf = (entry: SidebarEntry): readonly SidebarLink[] =>
  entry.type === "link" ? [entry] : entry.entries.flatMap(linksOf);

// The sidebar as `sidebar.ts` writes it, sections of groups of pages, each page with its number:
// they run through the whole section, whichever group a page is in.
export const docsSectionsOf: DocsSectionsOfFunction = (sidebar) =>
  sidebar.flatMap((section) => {
    if (section.type === "link") return [];
    const order = linksOf(section);
    const [first] = order;
    if (first === undefined) return [];
    const numberOf = (link: SidebarLink): string =>
      String(order.indexOf(link) + 1).padStart(2, "0");
    return [
      {
        label: section.label,
        href: first.href,
        isCurrent: order.some(({ isCurrent }) => isCurrent),
        groups: section.entries.flatMap((group) =>
          group.type === "link"
            ? []
            : [
                {
                  label: group.label,
                  links: linksOf(group).map((link) => ({ link, number: numberOf(link) })),
                },
              ],
        ),
      },
    ];
  });

export interface Position extends PositionedLink {
  readonly section: string;
}

export interface PositionsOfFunction {
  (sidebar: readonly SidebarEntry[]): readonly Position[];
}

export const positionsOf: PositionsOfFunction = (sidebar) =>
  docsSectionsOf(sidebar).flatMap(({ label, groups }) =>
    groups.flatMap(({ links }) => links.map((link) => ({ ...link, section: label }))),
  );
