// Reads Fedlex, Switzerland's publication platform for federal law: which version of the Data
// Protection Ordinance (SR 235.11) is in force on a day, from its SPARQL endpoint, and annex 1 in
// that version's XML. Anything an answer does not hold as expected fails as unreadable, never as
// fewer entries.
import { bindingsOf, required, termOf, UnreadableSourceError } from "./eurlex.ts";
import { textOf } from "./xml.ts";

const FEDLEX = "https://fedlex.data.admin.ch";

const ORDINANCE = `${FEDLEX}/eli/cc/2022/568`;

// The German text, which has the force of law. The English one is a translation Fedlex adds later:
// that of the version of 1 December 2025 came out on 9 January 2026.
const VERSIONS_QUERY = `PREFIX jolux: <http://data.legilux.public.lu/resource/ontology/jolux#>
SELECT DISTINCT ?version ?from ?until ?xml WHERE {
  ?version jolux:isMemberOf <${ORDINANCE}> ;
           jolux:dateApplicability ?from .
  OPTIONAL { ?version jolux:dateEndApplicability ?until }
  OPTIONAL {
    ?version jolux:isRealizedBy ?text .
    ?text jolux:language <http://publications.europa.eu/resource/authority/language/DEU> ;
          jolux:isEmbodiedBy ?file .
    ?file jolux:userFormat <${FEDLEX}/vocabulary/user-format/xml> ;
          jolux:isExemplifiedBy ?xml .
  }
} ORDER BY ?from`;

export const VERSIONS_URL = `${FEDLEX}/sparqlendpoint?${new URLSearchParams({ query: VERSIONS_QUERY })}`;

export interface Version {
  // The day it applies from, `YYYY-MM-DD`.
  readonly from: string;
  // The address of its XML.
  readonly url: string;
}

export interface AnnexEntry {
  // As the annex writes it, less the asterisks that lead to its notes.
  readonly name: string;
  // The words beside it, less their footnotes; empty when it has none.
  readonly condition: string;
}

export interface Annex {
  readonly entries: readonly AnnexEntry[];
  // All it says outside the table: its title, and the notes the asterisks lead to.
  readonly around: string;
}

export interface VersionInForceFunction {
  // `today` is `YYYY-MM-DD`.
  (body: string, today: string): Version;
}

export interface ReadAnnexFunction {
  (xml: string, version: Version): Annex;
}

const dateOf = (value: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new UnreadableSourceError(`it dates a version ${JSON.stringify(value)}, no date`);
  }
  return value;
};

export const versionInForce: VersionInForceFunction = (body, today) => {
  const inForce = bindingsOf(body, ["version", "from", "until", "xml"])
    .map((binding) => {
      const until = termOf(binding, "until");
      return {
        from: dateOf(required(binding, "from")),
        until: until === undefined ? null : dateOf(until),
        url: termOf(binding, "xml"),
      };
    })
    .filter(({ from, until }) => from <= today && (until === null || today <= until));
  const [version] = inForce;
  if (version === undefined) {
    throw new UnreadableSourceError(
      `no version of the ordinance is in force on ${today}: another may have replaced it`,
    );
  }
  if (inForce.length > 1) {
    throw new UnreadableSourceError(
      `it has ${inForce.length} files in force on ${today}, from ${inForce.map(({ from }) => from).join(" and ")}`,
    );
  }
  const { from, url } = version;
  if (url === undefined) {
    throw new UnreadableSourceError(`the version of ${from} has no XML in German`);
  }
  if (!url.startsWith(`${FEDLEX}/`)) {
    throw new UnreadableSourceError(
      `the XML of the version of ${from} is at ${url}, not on Fedlex`,
    );
  }
  return { from, url };
};

const TABLE = /<table\b[^>]*>([\s\S]*?)<\/table>/g;

const cellsOf = (row: string): readonly string[] =>
  [...row.matchAll(/<td\b[^>]*?(?:\/>|>([\s\S]*?)<\/td>)/g)].map(([, cell = ""]) => textOf(cell));

// A mark that leads to no note known here is none of these, so its row is unreadable.
const NAME = /^[\p{L}\p{M} '’().,&-]+$/u;

const entryOf = (row: string): AnnexEntry => {
  const cells = cellsOf(row);
  const [number = "", marked = "", condition = ""] = cells;
  const name = marked.replace(/\s*\*{1,3}$/, "");
  if (cells.length !== 3 || !/^\d+[a-z]*$/.test(number) || !NAME.test(name)) {
    throw new UnreadableSourceError(
      `annex 1 has a row that is no number, name and condition: ${JSON.stringify(cells)}`,
    );
  }
  return { name, condition };
};

export const readAnnex: ReadAnnexFunction = (xml, { from }) => {
  if (!xml.includes(`<FRBRdate date="${from}" name="jolux:dateApplicability"/>`)) {
    throw new UnreadableSourceError(`its XML is not of the version of ${from}`);
  }
  const annex = [...xml.matchAll(/<component>[\s\S]*?<\/component>/g)]
    .map(([component]) => component)
    .find((component) => component.includes('eId="annex_1/'));
  if (annex === undefined) throw new UnreadableSourceError("its XML holds no annex 1");
  // A footnote says where a text is found, or which act amended the annex.
  const text = annex.replace(/<authorialNote\b[\s\S]*?<\/authorialNote>/g, "");
  const tables = [...text.matchAll(TABLE)];
  const [, table = ""] = tables[0] ?? [];
  if (tables.length !== 1) {
    throw new UnreadableSourceError(`annex 1 holds ${tables.length} tables, not one`);
  }
  const entries = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map(([, row = ""]) =>
    entryOf(row),
  );
  if (entries.length === 0) throw new UnreadableSourceError("the table of annex 1 has no row");
  return {
    entries,
    around: textOf(text.replace(TABLE, " ").replace(/<\/(?:block|heading|num|p)>/g, " ")),
  };
};
