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
  // The words beside it, with their footnotes; empty when it has none.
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

// Footnotes are kept, in brackets where each is called: one may limit an entry.
// A space before punctuation comes and goes from one version to the next with how a link is set.
const wordsOf = (xml: string): string =>
  textOf(xml.replace(/<authorialNote\b[^>]*>/g, " [").replace(/<\/authorialNote>/g, "]"))
    .replace(/\[ /g, "[")
    .replace(/ ([\].,;])/g, "$1");

interface PiecesOfArgs {
  readonly xml: string;
  readonly piece: RegExp;
  readonly name: string;
}

// What each match of `piece` holds. Anything between them would go unread, so it is refused.
const piecesOf = ({ xml, piece, name }: PiecesOfArgs): readonly string[] => {
  const left = xml.replace(piece, "").trim();
  if (left !== "") {
    throw new UnreadableSourceError(
      `annex 1 has something between its ${name}: ${JSON.stringify(left.slice(0, 200))}`,
    );
  }
  return [...xml.matchAll(piece)].map(([, held = ""]) => held);
};

const cellsOf = (row: string): readonly string[] =>
  piecesOf({ xml: row, piece: /<td\b[^>]*?(?:\/>|>([\s\S]*?)<\/td>)/g, name: "cells" });

// A mark that leads to no note known here is none of these, so its row is unreadable.
const NAME = /^[\p{L}\p{M} '’().,&-]+$/u;

const entryOf = (row: string): AnnexEntry => {
  const cells = cellsOf(row);
  const [number = "", marked = "", beside = ""] = cells;
  const name = wordsOf(marked).replace(/\s*\*{1,3}$/, "");
  if (cells.length !== 3 || !/^\d+[a-z]*$/.test(textOf(number)) || !NAME.test(name)) {
    throw new UnreadableSourceError(
      `annex 1 has a row that is no number, name and condition: ${JSON.stringify(cells.map(wordsOf))}`,
    );
  }
  return { name, condition: wordsOf(beside) };
};

export const readAnnex: ReadAnnexFunction = (xml, { from }) => {
  if (!xml.includes(`<FRBRdate date="${from}" name="jolux:dateApplicability"/>`)) {
    throw new UnreadableSourceError(`its XML is not of the version of ${from}`);
  }
  const annexes = [
    ...xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<component>[\s\S]*?<\/component>/g),
  ]
    .map(([component]) => component)
    .filter((component) => component.includes('eId="annex_1/'));
  const [annex = ""] = annexes;
  if (annexes.length !== 1) {
    throw new UnreadableSourceError(`its XML holds ${annexes.length} annexes 1, not one`);
  }
  const tables = [...annex.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/g)];
  const [[whole, table = ""] = [""]] = tables;
  if (tables.length !== 1) {
    throw new UnreadableSourceError(`annex 1 holds ${tables.length} tables, not one`);
  }
  const entries = piecesOf({
    xml: table,
    piece: /<tr\b[^>]*>([\s\S]*?)<\/tr>/g,
    name: "rows",
  }).map(entryOf);
  if (entries.length === 0) throw new UnreadableSourceError("the table of annex 1 has no row");
  const around = annex.replace(whole, " ");
  return { entries, around: wordsOf(around.replace(/<\/(?:block|heading|num|p)>/g, " ")) };
};
