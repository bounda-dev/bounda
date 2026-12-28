import type { StoredEvent } from "../../contracts/event.ts";
import { heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import { type OpenedField, openedFieldsOf } from "../personal-data/event-store.ts";
import {
  leavesIn,
  matches,
  type Needle,
  needlesOf,
  sameValueText,
} from "../shared/value-search.ts";
import type { SealingKeys } from "./sealing-keys.ts";
import type { Handling, ReadValue } from "./written-key.ts";

// Someone other than the row's person whom a value of the row comes from, by the key of theirs it
// was read under.
export interface Source {
  readonly person: string;
  readonly category: string;
  readonly fingerprint: string;
}

// A source whose key is looked up: `null` once no store holds it.
export interface HeldSource extends Source {
  readonly key: PersonalKey | null;
}

const SEVERAL = "several:";

// The texts between these name several sources, in a condition on the field.
export const SEVERAL_SOURCES: { readonly gt: string; readonly lt: string } = {
  gt: SEVERAL,
  lt: "several;",
};

type Named = Pick<Source, "person" | "fingerprint">;

export interface FromTextFunction {
  (sources: readonly Named[]): string | null;
}

// What a field's `fromField` holds. One source is a text of its own, so a forgetting finds what it
// reaches by equality; a fingerprint has no space in it.
export const fromText: FromTextFunction = (sources) => {
  const [only] = sources;
  if (only === undefined) return null;
  if (sources.length === 1) return `${only.fingerprint} ${only.person}`;
  return `${SEVERAL}${JSON.stringify(sources.map(({ person, fingerprint }) => ({ person, fingerprint })))}`;
};

export interface SourcesInFunction {
  (text: unknown): readonly Named[];
}

export const sourcesIn: SourcesInFunction = (text) => {
  if (typeof text !== "string") return [];
  if (text.startsWith(SEVERAL)) return JSON.parse(text.slice(SEVERAL.length)) as readonly Named[];
  const space = text.indexOf(" ");
  return [{ fingerprint: text.slice(0, space), person: text.slice(space + 1) }];
};

export interface HeldSourcesFunction {
  (args: {
    readonly keys: Pick<SealingKeys, "forOpen" | "categoryOf">;
    // What the `fromField` holds.
    readonly text: unknown;
    // Named for a source whose key is gone, which no longer says its own.
    readonly category: string;
  }): Promise<readonly HeldSource[]>;
}

export const heldSources: HeldSourcesFunction = ({ keys, text, category }) =>
  Promise.all(
    sourcesIn(text).map(async ({ person, fingerprint }) => ({
      person,
      fingerprint,
      category: (await keys.categoryOf(person, fingerprint)) ?? category,
      key: await keys.forOpen(person, fingerprint),
    })),
  );

// Kept by the value itself: a projection may read many rows and write many.
const searched = new WeakMap<object, readonly Needle[]>();

const needlesIn = (of: ReadValue | OpenedField): readonly Needle[] => {
  const known = searched.get(of);
  if (known !== undefined) return known;
  const needles = needlesOf({ values: [of.value], personId: of.person });
  searched.set(of, needles);
  return needles;
};

export interface CopiedFromArgs {
  readonly keys: Pick<SealingKeys, "forOpen">;
  readonly handlings: readonly Handling[];
  readonly event: StoredEvent | null;
  // Whom the row names.
  readonly person: string;
  readonly value: unknown;
}

export interface CopiedFromFunction {
  (args: CopiedFromArgs): Promise<readonly HeldSource[]>;
}

interface OwnTextsArgs extends Pick<CopiedFromArgs, "person"> {
  readonly reads: readonly ReadValue[];
  readonly given: readonly {
    readonly event: StoredEvent;
    readonly fields: readonly OpenedField[];
  }[];
}

// The texts the row's person gives, or no one does: read of a row of theirs, unless copied there,
// or in a field of the event that is not someone else's.
const ownTexts = ({ person, reads, given }: OwnTextsArgs): ReadonlySet<string> => {
  const values = [
    ...reads.filter((read) => read.person === person && read.from === undefined),
    ...given.flatMap(({ event: { payload }, fields }) => {
      const theirs = new Set(
        fields.filter((field) => field.person !== person).map(({ field }) => field),
      );
      return Object.entries(payload ?? {})
        .filter(([field]) => !theirs.has(field))
        .map(([, value]) => ({ value }));
    }),
  ];
  return new Set(values.flatMap(({ value }) => leavesIn(value)).map(({ lower }) => lower));
};

const sourcesOf = (of: ReadValue | OpenedField): readonly Source[] => [
  { person: of.person, category: of.category, fingerprint: heldFingerprint(of.key) },
  ...("from" in of ? (of.from ?? []) : []).map(({ key, fingerprint, ...source }) => ({
    ...source,
    fingerprint: key === null ? fingerprint : heldFingerprint(key),
  })),
];

// Everyone but the row's person whose value the one written is, or holds in it as a redaction finds
// a copy: read of a row of theirs, or given by a field of theirs of the event. What the row's person
// gives too, or a field of nobody's, is no copy: nothing tells the two apart, and binding it to
// someone else would destroy with them what is the person's own.
export const copiedFrom: CopiedFromFunction = async ({ keys, handlings, event, person, value }) => {
  const events = new Set([event, ...handlings.map((one) => one.event)]);
  const given = [...events].flatMap((of) =>
    of === null ? [] : [{ event: of, fields: openedFieldsOf(of) }],
  );
  const reads = handlings.flatMap((one) => one.reads);
  const others = [
    ...reads.filter((read) => read.person !== person || read.from !== undefined),
    ...given.flatMap(({ fields }) => fields.filter((field) => field.person !== person)),
  ];
  if (others.length === 0) return [];
  // One read or given whole is that one, whatever else it quotes.
  const text = sameValueText(value);
  const whole = others.filter((of) => sameValueText(of.value) === text);
  const written = leavesIn(value);
  const held = (whole.length > 0 ? whole : others).flatMap((of) => {
    const needles = needlesIn(of).filter((needle) => written.some((leaf) => matches(needle, leaf)));
    return needles.length === 0 ? [] : [{ of, needles }];
  });
  if (held.length === 0) return [];
  // Ids stay by design, so the person's own in someone else's value is no copy of it.
  const own = new Set([...ownTexts({ person, reads, given }), person.toLowerCase()]);
  const copies = written.filter((leaf) => !own.has(leaf.lower));
  const sources = new Map<string, Source>();
  for (const { of, needles } of held) {
    const isCopy = needles.some(
      (needle) => !own.has(needle.lower) && copies.some((leaf) => matches(needle, leaf)),
    );
    if (!isCopy) continue;
    for (const source of sourcesOf(of)) {
      if (source.person === person) continue;
      sources.set(JSON.stringify([source.person, source.fingerprint]), source);
    }
  }
  return Promise.all(
    [...sources.values()].map(async (source) => ({
      ...source,
      key: await keys.forOpen(source.person, source.fingerprint),
    })),
  );
};
