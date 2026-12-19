import type { StarlightRouteData } from "@astrojs/starlight/route-data";
import { numberOf } from "./sidebar.ts";

type SidebarEntry = StarlightRouteData["sidebar"][number];
export type SidebarLink = Extract<SidebarEntry, { type: "link" }>;

export interface PositionedLink {
  readonly link: SidebarLink;
  // Its number in the section, as the ledger writes a position.
  readonly number: string;
}

export interface PositionedPage extends PositionedLink {
  // The pages that go deeper into this one.
  readonly details: readonly PositionedLink[];
  // Whether the page being read is this one or one of its details.
  readonly isOpen: boolean;
}

export interface PositionedGroup {
  readonly label: string;
  readonly pages: readonly PositionedPage[];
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

const positionedPage = (entry: SidebarEntry, page: number): readonly PositionedPage[] => {
  const [link, ...details] = linksOf(entry);
  if (link === undefined) return [];
  return [
    {
      link,
      number: numberOf({ page }),
      details: details.map((detail, index) => ({
        link: detail,
        number: numberOf({ page, detail: index + 1 }),
      })),
      isOpen: [link, ...details].some(({ isCurrent }) => isCurrent),
    },
  ];
};

// The sidebar as `sidebar.ts` writes it, sections of groups of pages, each page with its number:
// they run through the whole section, whichever group a page is in.
export const docsSectionsOf: DocsSectionsOfFunction = (sidebar) =>
  sidebar.flatMap((section) => {
    if (section.type === "link") return [];
    const [first] = linksOf(section);
    if (first === undefined) return [];
    const entries = section.entries.flatMap((group) =>
      group.type === "link" ? [] : group.entries,
    );
    const groups = section.entries.flatMap((group) =>
      group.type === "link"
        ? []
        : [
            {
              label: group.label,
              pages: group.entries.flatMap((entry) =>
                positionedPage(entry, entries.indexOf(entry) + 1),
              ),
            },
          ],
    );
    return [
      {
        label: section.label,
        href: first.href,
        isCurrent: groups.some(({ pages }) => pages.some(({ isOpen }) => isOpen)),
        groups,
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
    groups.flatMap(({ pages }) =>
      pages.flatMap(({ link, number, details }) =>
        [{ link, number }, ...details].map((page) => ({ ...page, section: label })),
      ),
    ),
  );
