// Reads legislation.gov.uk's XML and Atom: paragraphs 4 and 5 of Schedule 21 to the Data
// Protection Act 2018, the instruments its search finds, and the effects other legislation has on one. Anything
// an answer does not hold as expected fails as unreadable, never as fewer items.
import { UnreadableSourceError } from "./eurlex.ts";

export const LEGISLATION = "https://www.legislation.gov.uk";

// Part 3 of the Schedule: paragraph 5 names countries, and paragraph 4 is what makes them adequate.
export const SCHEDULE_URL = `${LEGISLATION}/ukpga/2018/12/schedule/21/part/3/data.xml`;

// More than any of the searches finds; a feed that holds less than it counts is unreadable.
const RESULTS = 100;

const searchUrl = (terms: Readonly<Record<string, string>>): string =>
  `${LEGISLATION}/uksi/data.feed?${new URLSearchParams({ ...terms, "results-count": String(RESULTS) })}`;

// Regulations that approve transfers are made under article 45A of the UK GDPR, and before it under
// section 17A of the Act; the titles of those made so far say "adequacy", which nothing requires.
export const SEARCH_URLS: readonly string[] = [
  searchUrl({ title: "adequacy" }),
  searchUrl({ text: '45A "UK GDPR"' }),
  searchUrl({ text: '17A "UK GDPR"' }),
];

export interface Effect {
  readonly id: string;
  readonly type: string;
  // What it changes, as the site abbreviates it: "Sch. 21 para. 5(2)".
  readonly provisions: string;
  // The path of the legislation that makes it: "uksi/2026/386".
  readonly by: string;
}

export const PARAGRAPHS = ["4", "5"] as const;

export type ParagraphNumber = (typeof PARAGRAPHS)[number];

export interface Schedule {
  // The day the text of each paragraph in force dates from, `YYYY-MM-DD`.
  readonly since: Readonly<Record<ParagraphNumber, string>>;
  // The number of every paragraph of the part: a new one may name countries too.
  readonly paragraphs: readonly string[];
  // The text of each lettered item of paragraph 5, less its closing punctuation; a repealed one is left out.
  readonly items: readonly string[];
  // Effects on Schedule 21 the text does not show yet.
  readonly unapplied: readonly Effect[];
}

export interface Instrument {
  // Its path on the site: "uksi/2022/1213".
  readonly path: string;
  readonly title: string;
}

export interface EffectsUrlFunction {
  (path: string): string;
}

export interface ReadScheduleFunction {
  (xml: string): Schedule;
}

export interface ReadInstrumentsFunction {
  (feed: string): readonly Instrument[];
}

export interface ReadEffectsFunction {
  (feed: string): readonly Effect[];
}

export const effectsUrl: EffectsUrlFunction = (path) =>
  `${LEGISLATION}/changes/affected/${path}/data.feed?results-count=${RESULTS}`;

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

const decode = (text: string): string =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (entity, decimal, hex, name) => {
    if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ENTITIES[name] ?? entity;
  });

const textOf = (xml: string): string =>
  decode(xml.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();

const attributeOf = (tag: string, name: string): string => {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  if (value === undefined)
    throw new UnreadableSourceError(`it holds a tag without ${name}: ${tag}`);
  return decode(value);
};

const pathOf = (uri: string): string => {
  const path = /^https?:\/\/www\.legislation\.gov\.uk\/id\/([a-z]+\/[^\s]+)$/.exec(uri)?.[1];
  if (path === undefined) {
    throw new UnreadableSourceError(`it holds ${JSON.stringify(uri)}, no address of legislation`);
  }
  return path;
};

const effectsIn = (xml: string, tag: string): readonly Effect[] =>
  [...xml.matchAll(new RegExp(`<ukm:${tag}\\s[^>]*>`, "g"))].map(([effect]) => ({
    id: attributeOf(effect, "EffectId"),
    type: attributeOf(effect, "Type"),
    provisions: attributeOf(effect, "AffectedProvisions"),
    by: pathOf(attributeOf(effect, "AffectingURI")),
  }));

interface Paragraph {
  readonly xml: string;
  readonly since: string;
}

const openingTag = (xml: string): string => xml.slice(0, xml.indexOf(">") + 1);

// The day is on the paragraph, or on the group that holds it with its heading.
const paragraphIn = (xml: string, number: ParagraphNumber): Paragraph => {
  const paragraph = new RegExp(
    `<P1(?=\\s)[^>]*\\sid="schedule-21-paragraph-${number}"[^>]*>[\\s\\S]*?</P1>`,
  ).exec(xml);
  if (paragraph === null) {
    throw new UnreadableSourceError(`it holds no paragraph ${number} of Schedule 21`);
  }
  const [body] = paragraph;
  const before = xml.slice(0, paragraph.index);
  const group = before.lastIndexOf("<P1group");
  const own = openingTag(body);
  const dated =
    own.includes(" RestrictStartDate=") || group <= before.lastIndexOf("</P1group>")
      ? own
      : openingTag(before.slice(group));
  return { xml: body, since: attributeOf(dated, "RestrictStartDate") };
};

const SCHEDULE = 21;

// "Act", "Sch. 21 para. 5(2)", "Schs. 19-21" and "Sch. 20 21" reach it; "Sch. 2 para. 21" does not.
const reachesSchedule = (provisions: string): boolean =>
  /^Act\b/.test(provisions) ||
  [...provisions.matchAll(/\bSchs?\. ?(\d+[A-Z]*(?:[\s,–-]+\d+[A-Z]*)*)/g)].some(([, list = ""]) =>
    list.split(/[\s,]+/).some((part) => {
      const [first = 0, last = first] = part.split(/[–-]/).map((end) => Number.parseInt(end, 10));
      return first <= SCHEDULE && SCHEDULE <= last;
    }),
  );

export const readSchedule: ReadScheduleFunction = (xml) => {
  const transfers = paragraphIn(xml, "4");
  const countries = paragraphIn(xml, "5");
  return {
    since: { "4": transfers.since, "5": countries.since },
    paragraphs: [...xml.matchAll(/<P1(?=\s)[^>]*\sid="schedule-21-paragraph-([^"]+)"/g)].map(
      ([, number = ""]) => number,
    ),
    items: [...countries.xml.matchAll(/<P3para>([\s\S]*?)<\/P3para>/g)]
      .map(([, item = ""]) => textOf(item).replace(/[\s,;.]+$/, ""))
      .filter((item) => item !== ""),
    unapplied: effectsIn(xml, "UnappliedEffect").filter(({ provisions }) =>
      reachesSchedule(provisions),
    ),
  };
};

const entriesOf = (feed: string): readonly string[] => {
  const total = /<openSearch:totalResults>(\d+)<\/openSearch:totalResults>/.exec(feed)?.[1];
  if (total === undefined) throw new UnreadableSourceError("it is no feed that counts its results");
  const entries = [...feed.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map(([entry]) => entry);
  if (entries.length !== Number(total)) {
    throw new UnreadableSourceError(`it holds ${entries.length} of the ${total} results it counts`);
  }
  return entries;
};

const elementOf = (entry: string, name: string): string => {
  const text = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(entry)?.[1];
  if (text === undefined) throw new UnreadableSourceError(`it holds an entry without ${name}`);
  return textOf(text);
};

// Each search has always found some instrument, so one that finds none has stopped working.
export const readInstruments: ReadInstrumentsFunction = (feed) => {
  const instruments = entriesOf(feed).map((entry) => ({
    path: pathOf(elementOf(entry, "id")),
    title: elementOf(entry, "title"),
  }));
  if (instruments.length === 0) throw new UnreadableSourceError("its search finds no instrument");
  return instruments;
};

export const readEffects: ReadEffectsFunction = (feed) => {
  const entries = entriesOf(feed);
  const effects = entries.flatMap((entry) => effectsIn(entry, "Effect"));
  if (effects.length !== entries.length) {
    throw new UnreadableSourceError(`it tells ${effects.length} of its ${entries.length} effects`);
  }
  return effects;
};
