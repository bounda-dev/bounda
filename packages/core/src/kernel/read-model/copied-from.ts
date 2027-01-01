import { SEVERAL_SOURCES } from "../../adapter/storage/sealed-fields.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import { type OpenedField, openedFieldsOf } from "../personal-data/event-store.ts";
import {
  type Leaf,
  leavesIn,
  matches,
  type Needle,
  needlesOf,
  sameValueText,
  wordPattern,
} from "../shared/value-search.ts";
import type { SealingKeys } from "./sealing-keys.ts";
import type { Handling, ReadValue } from "./written-key.ts";

// Someone other than the row's person whom a value of the row comes from, by the key of theirs it
// was read under.
export interface Source {
  readonly person: string;
  // `null` once its key is gone, which alone says it, for a value in the clear.
  readonly category: string | null;
  readonly fingerprint: string;
}

// A source whose key is looked up: `null` once no store holds it.
export type HeldSource =
  | (Source & { readonly category: string; readonly key: PersonalKey })
  | (Source & { readonly key: null });

const { gt: SEVERAL } = SEVERAL_SOURCES;

type Named = Pick<Source, "person" | "fingerprint">;

export interface FromTextFunction {
  (sources: readonly Named[]): string | null;
}

// What a field's `fromField` holds. One source is a text of its own, so a forgetting finds what it
// reaches by equality; a fingerprint has no space in it. The person is told as JSON, which every
// database gives back as it took it, a NUL or half a surrogate pair included.
export const fromText: FromTextFunction = (sources) => {
  const [only] = sources;
  if (only === undefined) return null;
  if (sources.length === 1) return `${only.fingerprint} ${JSON.stringify(only.person)}`;
  return `${SEVERAL}${JSON.stringify(sources.map(({ person, fingerprint }) => ({ person, fingerprint })))}`;
};

export interface SourcesInFunction {
  (text: unknown): readonly Named[];
}

export const sourcesIn: SourcesInFunction = (text) => {
  if (typeof text !== "string") return [];
  if (text.startsWith(SEVERAL)) return JSON.parse(text.slice(SEVERAL.length)) as readonly Named[];
  const space = text.indexOf(" ");
  return [
    { fingerprint: text.slice(0, space), person: JSON.parse(text.slice(space + 1)) as string },
  ];
};

export interface HeldSourcesFunction {
  (args: {
    readonly keys: Pick<SealingKeys, "forOpen" | "categoryOf">;
    // What the `fromField` holds.
    readonly text: unknown;
  }): Promise<readonly HeldSource[]>;
}

const heldAs = (source: Source, key: PersonalKey | null): HeldSource => {
  const { category } = source;
  return key === null || category === null
    ? { ...source, key: null }
    : { ...source, category, key };
};

export const heldSources: HeldSourcesFunction = ({ keys, text }) =>
  Promise.all(
    sourcesIn(text).map(async ({ person, fingerprint }) =>
      heldAs(
        { person, fingerprint, category: await keys.categoryOf(person, fingerprint) },
        await keys.forOpen(person, fingerprint),
      ),
    ),
  );

type Met = ReadValue | OpenedField;

// Kept by the value itself: a projection may read many rows and write many.
const searched = new WeakMap<object, readonly Needle[]>();

// The texts of the values, and each without the space around it, which a copy often loses.
const textsOf = (values: readonly unknown[], personId: string | readonly string[]) =>
  needlesOf({
    values: [...values, ...needlesOf({ values, personId }).map(({ value }) => value.trim())],
    personId,
  });

const needlesIn = (of: Met): readonly Needle[] => {
  const known = searched.get(of);
  if (known !== undefined) return known;
  const needles = textsOf([of.value], of.person);
  searched.set(of, needles);
  return needles;
};

export interface CopiedFromArgs {
  readonly keys: Pick<SealingKeys, "forOpen" | "keptAsMuch">;
  readonly handlings: readonly Handling[];
  readonly event: StoredEvent | null;
  // Whom the row names.
  readonly person: string;
  // The column's.
  readonly category: string;
  readonly value: unknown;
}

export interface CopiedFromFunction {
  (args: CopiedFromArgs): Promise<readonly HeldSource[]>;
}

const fromOf = (of: Met): readonly HeldSource[] => ("from" in of ? (of.from ?? []) : []);

const isUnsure = (of: Met): boolean => "unsure" in of && of.unsure === true;

interface Span {
  readonly start: number;
  readonly end: number;
}

// Where the leaf holds the text looked for.
const spansIn = (needle: Needle, leaf: Leaf): readonly Span[] => {
  if (!matches(needle, leaf)) return [];
  const { lower, opaque, document } = leaf;
  if (document || opaque) return [{ start: 0, end: lower.length }];
  if (needle.word !== null) {
    // Lower case may be longer, as that of a dotted capital I is.
    return [...lower.matchAll(wordPattern(needle.lower, "giu"))].map(
      ({ index, 0: { length } }) => ({
        start: index,
        end: index + length,
      }),
    );
  }
  const spans: Span[] = [];
  for (let start = lower.indexOf(needle.lower); start !== -1; ) {
    spans.push({ start, end: start + needle.lower.length });
    start = lower.indexOf(needle.lower, start + 1);
  }
  return spans;
};

const sourcesOf = (of: Met): readonly Source[] => [
  { person: of.person, category: of.category, fingerprint: heldFingerprint(of.key) },
  ...fromOf(of).map(({ key, fingerprint, ...source }) => ({
    ...source,
    fingerprint: key === null ? fingerprint : heldFingerprint(key),
  })),
];

interface HeldInArgs {
  readonly value: unknown;
  readonly leaves: readonly Leaf[];
  // Whose value the one written may be.
  readonly others: readonly Met[];
  // What makes of the same text no copy.
  readonly own: () => readonly unknown[];
}

// Those of the others whose value the one written is, or holds.
const heldIn = ({ value, leaves, others, own }: HeldInArgs): readonly Met[] => {
  if (others.length === 0) return [];
  // One read or given whole is that one, whatever else it quotes.
  const text = sameValueText(value);
  const whole = others.filter((of) => sameValueText(of.value) === text);
  const held = (whole.length > 0 ? whole : others).flatMap((of) => {
    const needles = needlesIn(of).filter((needle) => leaves.some((leaf) => matches(needle, leaf)));
    return needles.length === 0 ? [] : [{ of, needles }];
  });
  if (held.length === 0) return [];
  const ownTexts = textsOf(own(), []);
  const written = leaves.map((leaf) => ({
    leaf,
    theirs: ownTexts.flatMap((needle) => spansIn(needle, leaf)),
  }));
  // Found only within what is the row's own, it is a word they share.
  return held.flatMap(({ of, needles }) =>
    needles.some((needle) =>
      written.some(({ leaf, theirs }) =>
        spansIn(needle, leaf).some(
          ({ start, end }) => !theirs.some((one) => one.start <= start && end <= one.end),
        ),
      ),
    )
      ? [of]
      : [],
  );
};

const textsIn = (all: readonly Met[]): readonly string[] =>
  all.flatMap((of) => leavesIn(of.value).map(({ text }) => text));

// Everyone but the row's person whose value the one written is, or holds in it as a redaction finds
// a copy: read of a row of theirs, or given by a field of theirs of the event. What the row's person
// gives too is no copy: nothing tells the two apart, and binding it to someone else would destroy
// with them what is the person's own. A field of the event that is nobody's gives nothing: it may
// say the same of something else.
//
// And the row's person, for each other category of theirs the value is of: the column's keeps it
// no longer than that one does, as the event that gave it would not. What they give in the column's
// category too is of that one, a field on its way there included, unless a forgetting kept what it
// holds or the column's category keeps less: that move may wait for the operator, and what it holds
// goes with the category it is still in. And what the event gives in another is of that one,
// whatever a row read held alike.
export const copiedFrom: CopiedFromFunction = async ({
  keys,
  handlings,
  event,
  person,
  category,
  value,
}) => {
  const events = new Set([event, ...handlings.map((one) => one.event)]);
  const reads = handlings.flatMap((one) => one.reads);
  const byGiver = [...events].map((of) => (of === null ? [] : openedFieldsOf(of)));
  const given = byGiver.flat();
  const met: readonly Met[] = [...reads, ...given];
  const leaves = leavesIn(value);

  const isTheirs = (source: Source): boolean => source.person !== person;
  const isMoved = (source: Source): boolean =>
    source.person === person && source.category !== category;
  const isOfOthers = (of: Met): boolean => of.person !== person || fromOf(of).some(isTheirs);
  const arriving = new Set<Met>();
  for (const of of given) {
    const { declared, key } = of;
    if (of.person !== person || declared !== category || of.category === category) continue;
    if (!key.retained && (await keys.keptAsMuch(of.category, category))) arriving.add(of);
  }
  const isGivenHere = (of: Met): boolean =>
    of.person === person &&
    fromOf(of).length === 0 &&
    (of.category === category || arriving.has(of));

  const theirs = heldIn({
    value,
    leaves,
    others: met.filter(isOfOthers),
    // Ids stay by design, so the person's own in someone else's value is no copy of it.
    own: () => [...textsIn(met.filter((of) => !isOfOthers(of) && !isUnsure(of))), person],
  }).flatMap((of) => sourcesOf(of).filter(isTheirs));

  const moved = (of: Met): boolean => !isGivenHere(of) && sourcesOf(of).some(isMoved);
  const byEvent = given.filter(moved);
  // What an upcast made of several values, one of elsewhere among them, is not given here alone.
  const joined = new Set<Met>(
    byGiver.flatMap((fields) => {
      const elsewhere = new Set(fields.filter(moved).map(({ field }) => field));
      return fields.filter(({ field }) => elsewhere.has(field));
    }),
  );
  const again = new Set(byEvent.map((of) => sameValueText(of.value)));
  const ofPerson = heldIn({
    value,
    leaves,
    others: [...byEvent, ...reads.filter((of) => moved(of) && !again.has(sameValueText(of.value)))],
    own: () => textsIn(met.filter((of) => isGivenHere(of) && !isUnsure(of) && !joined.has(of))),
  }).flatMap((of) => sourcesOf(of).filter(isMoved));

  const sources = new Map(
    [...theirs, ...ofPerson].map((source) => [
      JSON.stringify([source.person, source.fingerprint]),
      source,
    ]),
  );
  return Promise.all(
    [...sources.values()].map(async (source) =>
      heldAs(source, await keys.forOpen(source.person, source.fingerprint)),
    ),
  );
};
