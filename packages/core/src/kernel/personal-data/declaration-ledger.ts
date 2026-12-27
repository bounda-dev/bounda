import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  AcceptedCategory,
  AcceptedDeclaration,
  AcceptedField,
  AcceptedFieldPlace,
  AcceptedRule,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger, ForgetLedgerMark } from "../../adapter/storage/forget-ledger.ts";
import { digest } from "../read-model/fingerprint.ts";
import { placesOf } from "./field-moves.ts";

type Rule = Omit<AcceptedRule, "acceptedAt">;

// What a forget ledger holds of the declarations the database accepted, in marks, whose values are
// numbers. Each change is kept whole, every category's rule under the change's time, so the latest
// one alone says what was accepted last. `CHANGES` takes its time once the rest is there: one the
// ledger took part of reads as never accepted, and no other change takes its time.
const CHANGES = "personal-data:declaration";
const begunAt = (at: number): string => `${CHANGES}:${at}`;
const ruleAt = (at: number, category: string): string => `${CHANGES}:${at}:${category}`;
// The same of each rule the category had before, numbered from `0`, the oldest.
const ruleBeforeAt = (at: number, category: string, nth: number): string =>
  `${CHANGES}:${at}:rule-before:${category}:${nth}`;
// A field's categories, one mark each, numbered from `0`: what a mark holds is a number, so each
// names its category by a digest, which the reader tells among the names it knows.
const fieldAt = (at: number, field: string, nth: number): string =>
  `${CHANGES}:${at}:field:${field}:${nth}`;
// The same of each place the field was in before, numbered from `0`, the oldest.
const placeAt = (at: number, field: string, place: number, nth: number): string =>
  `${CHANGES}:${at}:before:${field}:${place}:${nth}`;
// How far its walk went in each of those places, and in the one it is in, numbered last.
const walkedAt = (at: number, field: string, place: number): string =>
  `${CHANGES}:${at}:walked:${field}:${place}`;
// What it left in an older shape short of there.
const SKIPPED = ["first", "last", "version"] as const;
const skippedAt = (
  at: number,
  field: string,
  place: number,
  each: (typeof SKIPPED)[number],
): string => `${CHANGES}:${at}:skipped:${field}:${place}:${each}`;
// What it took past there, numbered from `0`.
const aheadAt = (at: number, field: string, place: number, nth: number): string =>
  `${CHANGES}:${at}:ahead:${field}:${place}:${nth}`;
// Whether it is one that left a move unanswered.
const unansweredAt = (at: number, field: string, place: number): string =>
  `${CHANGES}:${at}:unanswered:${field}:${place}`;
// When the code first marked the field, where it was then.
const renamedAt = (at: number, field: string, place: number): string =>
  `${CHANGES}:${at}:renamed:${field}:${place}`;
// The fields it was so for, numbered from `0`, as a copy from before knows none of their names:
// each in as many marks as its name takes, some bytes in each.
const nameAt = (at: number, index: number, nth: number): string =>
  `${CHANGES}:${at}:name:${index}:${nth}`;
const NAME_BYTES = 6;
const spelled = (name: string): readonly number[] => {
  const bytes = [...new TextEncoder().encode(name)];
  return Array.from({ length: Math.ceil(bytes.length / NAME_BYTES) }, (_, nth) =>
    // Past a leading one, so as not to lose a zero.
    bytes
      .slice(nth * NAME_BYTES, (nth + 1) * NAME_BYTES)
      .reduce((value, byte) => value * 256 + byte, 1),
  );
};
const spelledIn = (marks: readonly number[]): string => {
  const bytes = marks.flatMap((mark) => {
    const few: number[] = [];
    for (let left = mark; left > 1; left = Math.floor(left / 256)) few.unshift(left % 256);
    return few;
  });
  return new TextDecoder().decode(new Uint8Array(bytes));
};
const named = (category: string): number => Number.parseInt(digest(category).slice(0, 12), 16);

const WITHOUT_END = 0;
const IN_MONTHS = 1;
const IN_MS = 2;
// The kind of the retention and the three exemptions, below its amount.
const FLAGS = 32;

const encoded = ({
  retention,
  survivesRequest,
  survivesObjection,
  survivesTenant,
}: Rule): number => {
  // A retention no mark can hold lasts for thousands of years.
  const amount = retention === null ? 0 : retention.months || retention.ms;
  const endless = retention === null || !Number.isSafeInteger((amount + 1) * FLAGS);
  const kind = endless ? WITHOUT_END : retention.months > 0 ? IN_MONTHS : IN_MS;
  return (
    (endless ? 0 : amount * FLAGS) +
    kind +
    (survivesRequest ? 4 : 0) +
    (survivesObjection ? 8 : 0) +
    (survivesTenant ? 16 : 0)
  );
};

const decoded = (value: number): Rule => {
  const flags = value % FLAGS;
  const amount = (value - flags) / FLAGS;
  const kind = flags % 4;
  return {
    retention:
      kind === WITHOUT_END
        ? null
        : { months: kind === IN_MONTHS ? amount : 0, ms: kind === IN_MONTHS ? 0 : amount },
    survivesRequest: (flags & 4) !== 0,
    survivesObjection: (flags & 8) !== 0,
    survivesTenant: (flags & 16) !== 0,
  };
};

const ruleIn = ({ value, raisedAt }: ForgetLedgerMark): AcceptedRule => ({
  ...decoded(value),
  acceptedAt: raisedAt,
});

type Told = Pick<ForgetLedgerMark, "value" | "ended" | "endedOwn">;

// How far the walk of a place went, with what it ended once it ended whole.
const packed = ({
  walked = 0,
  whole,
  ended = 0,
  own,
}: Pick<AcceptedFieldPlace, "walked" | "whole" | "ended" | "own">): Told => ({
  value: walked,
  ...(whole === true ? { ended, ...(own ? { endedOwn: true as const } : {}) } : {}),
});

// The same of the marks under one name, the highest first: what it ended, only when every one
// raised as of when the place was accepted says the same, as two databases may each have ended it.
const unpacked = ([first, ...rest]: readonly ForgetLedgerMark[]): Pick<
  AcceptedFieldPlace,
  "walked" | "whole" | "ended" | "own"
> => {
  if (first === undefined) return {};
  const { value, raisedAt, ended, endedOwn } = first;
  const agreed = rest.every(
    (one) => one.raisedAt !== raisedAt || (one.ended === ended && one.endedOwn === endedOwn),
  );
  return ended === undefined || !agreed
    ? { walked: value }
    : { walked: value, whole: true, ended, ...(endedOwn ? { own: true as const } : {}) };
};

type MarkStore = Pick<ForgetLedger, "readMark" | "raiseMark">;

// Whether the walk that brings a field's values where it is reached the end, with none left on the
// way: a field that never moved tells of no walk.
const walkEnded = ({ walked, skipped, behind, brought }: AcceptedField): boolean =>
  walked !== undefined && skipped === undefined && behind === undefined && brought === undefined;

export interface EndedWalksFunction {
  (declaration: AcceptedDeclaration | null): number;
}

/**
 * A digest of how far the walks of the declaration's fields that ended went, and of when the
 * declaration last changed, `0` when none ended: what a ledger was told of them holds while it is
 * the same, as a change since may have been recorded without them.
 */
export const endedWalks: EndedWalksFunction = (declaration) => {
  const ended = Object.entries(declaration?.fields ?? {})
    .filter(([, field]) => walkEnded(field))
    .map(([id, field]) => [id, field.acceptedAt, packed(field)] as const)
    .sort(([one], [other]) => codePointOrder(one, other));
  // Past zero, which stands for none.
  return ended.length === 0 ? 0 : named(JSON.stringify([latestOf(declaration), ended])) + 1;
};

export interface FormerDeclarationLedgersFunction {
  (): Promise<{
    readonly ledgers: readonly { readonly ledger: MarkStore }[];
    readonly failure: { readonly error: unknown } | null;
  }>;
}

export interface DeclarationLedger {
  /**
   * When the latest declaration they hold was accepted, in milliseconds, `0` without one.
   */
  readonly latest: number;
  /**
   * The rule the latest declaration they hold has of each of `categories`, with those before it.
   */
  rules(categories: readonly string[]): Promise<ReadonlyMap<string, AcceptedCategory>>;
  /**
   * Where the latest declaration they hold has each of `fields`, of the categories `known` names.
   */
  fields(
    fields: readonly string[],
    known: readonly string[],
  ): Promise<ReadonlyMap<string, AcceptedField>>;
  /**
   * Of `fields` as a database holds them, how far the latest declaration they hold tells the walk
   * of the place each is in went, for those it tells went further than the database holds: read
   * of that place's own marks, where `fields` reads every place of a field, unless they number
   * the field's places otherwise.
   */
  further(
    fields: Readonly<Record<string, AcceptedField>>,
  ): Promise<ReadonlyMap<string, Pick<AcceptedFieldPlace, "walked" | "skipped">>>;
  /**
   * The fields the code began to mark in place of others, in the latest declaration they hold.
   */
  renamed(): Promise<readonly string[]>;
  /**
   * Records the declaration in the ledger in force, whole or not at all, unless it holds one as
   * late. `committing` runs before the write that puts it in force: when this rejects without
   * it, the ledger holds what it held.
   */
  record(declaration: AcceptedDeclaration, committing?: () => void): Promise<void>;
  /**
   * Tells the ledger in force how far the walks of the declaration's fields that ended went: the
   * declaration whole when it holds none as late. Otherwise, under the latest it holds, of each
   * field that is still where that one has it, with nothing left in an older shape, and of the
   * place a field has left there since, when the ledger already tells of that place's walk. A
   * ledger that already tells as much takes no write.
   */
  walked(declaration: AcceptedDeclaration): Promise<void>;
}

export interface ReadDeclarationLedgerArgs {
  /**
   * The forget ledger in force, `null` without one.
   */
  readonly ledger: MarkStore | null;
  /**
   * The stores the ledger was kept in before.
   */
  readonly formers?: FormerDeclarationLedgersFunction | undefined;
}

export interface ReadDeclarationLedgerFunction {
  (args: ReadDeclarationLedgerArgs): Promise<DeclarationLedger>;
}

type WalkTold = Pick<AcceptedFieldPlace, "acceptedAt" | "walked" | "skipped">;

// Whether the walk of the place a field is in left values behind there, or events in an older
// shape. A field whose values are being brought from the ledger does not count, since that says
// where they go.
const cutShort = ({ behind, skipped, brought }: AcceptedField): boolean =>
  brought === undefined && (behind !== undefined || skipped !== undefined);

// Whether the walk of the place a field is in went further in the database the ledger was told
// by than in this one, which it was cut short in: as far with no event left counts. A database
// tells the ledger only what it noted itself, so this one is a copy taken while that walk ran. A
// ledger told of no walk there tells of none that went further: a walk that has yet to note how
// far it went may already hold events left in an older shape.
export const wentFurther = (
  held: AcceptedField | undefined,
  told: WalkTold | undefined,
): boolean => {
  if (held === undefined || told?.acceptedAt !== held.acceptedAt || !cutShort(held)) return false;
  const { skipped, walked = 0 } = held;
  const there = told.walked ?? 0;
  return (
    there > walked ||
    (there > 0 && there === walked && skipped !== undefined && told.skipped === undefined)
  );
};

/**
 * When the latest of the declaration's categories was accepted, in milliseconds.
 */
export const latestOf = (accepted: AcceptedDeclaration | null): number =>
  Math.max(
    0,
    ...[...Object.values(accepted?.categories ?? {}), ...Object.values(accepted?.fields ?? {})].map(
      ({ acceptedAt }) => Date.parse(acceptedAt),
    ),
  );

// What a store tells a place's walk left in an older shape. A walk that ended since left none: its
// first is told past its last.
const skippedIn = async (
  store: MarkStore,
  at: number,
  field: string,
  place: number,
): Promise<AcceptedFieldPlace["skipped"]> => {
  const [first, last, version] = await Promise.all(
    SKIPPED.map(async (each) => (await store.readMark(skippedAt(at, field, place, each)))[0]),
  );
  return first === undefined ||
    last === undefined ||
    version === undefined ||
    first.value > last.value
    ? undefined
    : { first: first.value, last: last.value, version: version.value };
};

const latestIn = async (store: MarkStore): Promise<number> =>
  (await store.readMark(CHANGES))[0]?.value ?? 0;

/**
 * Reads when the forget ledgers last took a declaration: the rules themselves are read only by
 * `rules`, as the database holds them too unless it went back to a copy.
 */
export const readDeclarationLedger: ReadDeclarationLedgerFunction = async ({ ledger, formers }) => {
  let inForce = ledger === null ? 0 : await latestIn(ledger);
  let last = { store: ledger, at: inForce };
  // A former store takes none once the ledger in force holds one, so one that is down then is not
  // waited for.
  if (inForce === 0 && formers !== undefined) {
    const opened = await formers();
    if (opened.failure !== null) throw opened.failure.error;
    for (const { ledger: store } of opened.ledgers) {
      const at = await latestIn(store);
      if (at > last.at) last = { store, at };
    }
  }
  const { store, at: latest } = last;
  const held: DeclarationLedger = {
    latest,
    rules: async (categories) => {
      const rules = new Map<string, AcceptedCategory>();
      if (store === null || latest === 0) return rules;
      for (const category of categories) {
        const [mark] = await store.readMark(ruleAt(latest, category));
        if (mark === undefined) continue;
        const before: AcceptedRule[] = [];
        for (;;) {
          const [earlier] = await store.readMark(ruleBeforeAt(latest, category, before.length));
          if (earlier === undefined) break;
          before.push(ruleIn(earlier));
        }
        rules.set(category, { ...ruleIn(mark), ...(before.length === 0 ? {} : { before }) });
      }
      return rules;
    },
    renamed: async () => {
      const names: string[] = [];
      if (store === null || latest === 0) return names;
      for (;;) {
        const marks: number[] = [];
        for (;;) {
          const [mark] = await store.readMark(nameAt(latest, names.length, marks.length));
          if (mark === undefined) break;
          marks.push(mark.value);
        }
        if (marks.length === 0) return names;
        names.push(spelledIn(marks));
      }
    },
    fields: async (fields, known) => {
      const read = new Map<string, AcceptedField>();
      if (store === null || latest === 0) return read;
      const byDigest = new Map(known.map((category) => [named(category), category]));
      const placed = async (
        name: (nth: number) => string,
      ): Promise<AcceptedFieldPlace | undefined> => {
        const categories: string[] = [];
        let acceptedAt: string | undefined;
        for (let nth = 0; ; nth += 1) {
          const [mark] = await store.readMark(name(nth));
          if (mark === undefined) break;
          acceptedAt = mark.raisedAt;
          const category = byDigest.get(mark.value);
          if (category !== undefined) categories.push(category);
        }
        return acceptedAt === undefined ? undefined : { categories, acceptedAt };
      };
      const whole = async (
        place: AcceptedFieldPlace,
        field: string,
        nth: number,
      ): Promise<AcceptedFieldPlace> => {
        const [walkedMarks, [unanswered], [renamed]] = await Promise.all([
          store.readMark(walkedAt(latest, field, nth)),
          store.readMark(unansweredAt(latest, field, nth)),
          store.readMark(renamedAt(latest, field, nth)),
        ]);
        const skipped =
          walkedMarks.length === 0 ? undefined : await skippedIn(store, latest, field, nth);
        const ahead: number[] = [];
        for (;;) {
          const [mark] = await store.readMark(aheadAt(latest, field, nth, ahead.length));
          if (mark === undefined) break;
          ahead.push(mark.value);
        }
        return {
          ...place,
          ...unpacked(walkedMarks),
          ...(skipped === undefined ? {} : { skipped }),
          ...(ahead.length === 0 ? {} : { ahead }),
          ...(unanswered === undefined ? {} : { unanswered: true }),
          ...(renamed === undefined ? {} : { renamed: renamed.raisedAt }),
        };
      };
      for (const field of fields) {
        const place = await placed((nth) => fieldAt(latest, field, nth));
        if (place === undefined) continue;
        const before: AcceptedFieldPlace[] = [];
        for (;;) {
          const at = before.length;
          const earlier = await placed((nth) => placeAt(latest, field, at, nth));
          if (earlier === undefined) break;
          before.push(await whole(earlier, field, at));
        }
        read.set(field, {
          ...(await whole(place, field, before.length)),
          ...(before.length === 0 ? {} : { before }),
        });
      }
      return read;
    },
    further: async (fields) => {
      const further = new Map<string, Pick<AcceptedFieldPlace, "walked" | "skipped">>();
      if (store === null || latest === 0) return further;
      for (const [id, field] of Object.entries(fields)) {
        if (!cutShort(field)) continue;
        const { acceptedAt, before = [] } = field;
        // The latest declaration holds no place accepted since.
        if (Date.parse(acceptedAt) > latest) continue;
        const place = before.length;
        // The mark of how far the walk of a place went is raised as of when that place was
        // accepted: one there under the place's number is of this place.
        const [mark] = await store.readMark(walkedAt(latest, id, place));
        let told: WalkTold | undefined;
        if (mark?.raisedAt === acceptedAt) {
          // Whatever it left in an older shape, it went no further.
          if (!wentFurther(field, { acceptedAt, walked: mark.value })) continue;
          const skipped = await skippedIn(store, latest, id, place);
          told = { acceptedAt, walked: mark.value, ...(skipped === undefined ? {} : { skipped }) };
        } else {
          // No mark of this place under its number says no walk of it was told only where the
          // ledger numbers it so, with as many places before it: a ledger that never took a
          // place the database was in, or took one it never was in, has it under another.
          const [next, last] = await Promise.all([
            store.readMark(placeAt(latest, id, place, 0)),
            place === 0 ? undefined : store.readMark(placeAt(latest, id, place - 1, 0)),
          ]);
          if (next.length === 0 && last?.length !== 0) continue;
          told = (await held.fields([id], [])).get(id);
        }
        if (told !== undefined && wentFurther(field, told)) {
          const { walked, skipped } = told;
          further.set(id, {
            ...(walked === undefined ? {} : { walked }),
            ...(skipped === undefined ? {} : { skipped }),
          });
        }
      }
      return further;
    },
    record: async (declaration, committing) => {
      let at = latestOf(declaration);
      if (ledger === null || at <= inForce) return;
      // What a copy taken mid-walk records never takes back how far the database's walk went.
      const told = await held.further(declaration.fields ?? {});
      while ((await ledger.readMark(begunAt(at))).length > 0) at += 1;
      const raisedAt = new Date(at).toISOString();
      await ledger.raiseMark(begunAt(at), { value: 1, raisedAt });
      for (const [category, rule] of Object.entries(declaration.categories)) {
        await ledger.raiseMark(ruleAt(at, category), {
          value: encoded(rule),
          raisedAt: rule.acceptedAt,
        });
        for (const [nth, earlier] of (rule.before ?? []).entries()) {
          await ledger.raiseMark(ruleBeforeAt(at, category, nth), {
            value: encoded(earlier),
            raisedAt: earlier.acceptedAt,
          });
        }
      }
      const place = async (
        { categories, acceptedAt }: AcceptedFieldPlace,
        name: (nth: number) => string,
      ): Promise<void> => {
        for (const [nth, category] of categories.entries()) {
          await ledger.raiseMark(name(nth), { value: named(category), raisedAt: acceptedAt });
        }
      };
      for (const [field, accepted] of Object.entries(declaration.fields ?? {})) {
        await place(accepted, (nth) => fieldAt(at, field, nth));
        const before = accepted.before ?? [];
        for (const [index, earlier] of before.entries()) {
          await place(earlier, (nth) => placeAt(at, field, index, nth));
        }
        const further = told.get(field);
        for (const [index, each] of [...before, accepted].entries()) {
          const { ahead = [], unanswered, renamed, acceptedAt } = each;
          const { walked, skipped } = each === accepted ? (further ?? each) : each;
          if (walked !== undefined) {
            await ledger.raiseMark(walkedAt(at, field, index), {
              ...(further !== undefined && each === accepted ? { value: walked } : packed(each)),
              raisedAt: acceptedAt,
            });
          }
          if (skipped !== undefined) {
            for (const each of SKIPPED) {
              await ledger.raiseMark(skippedAt(at, field, index, each), {
                value: skipped[each],
                raisedAt: acceptedAt,
              });
            }
          }
          for (const [nth, position] of ahead.entries()) {
            await ledger.raiseMark(aheadAt(at, field, index, nth), {
              value: position,
              raisedAt: acceptedAt,
            });
          }
          if (unanswered === true) {
            await ledger.raiseMark(unansweredAt(at, field, index), {
              value: 1,
              raisedAt: acceptedAt,
            });
          }
          if (renamed !== undefined) {
            await ledger.raiseMark(renamedAt(at, field, index), { value: 1, raisedAt: renamed });
          }
        }
      }
      const renamed = Object.entries(declaration.fields ?? {}).filter(([, field]) =>
        placesOf(field).some((place) => place.renamed !== undefined),
      );
      for (const [index, [field]] of renamed.entries()) {
        for (const [nth, value] of spelled(field).entries()) {
          await ledger.raiseMark(nameAt(at, index, nth), { value, raisedAt });
        }
      }
      committing?.();
      await ledger.raiseMark(CHANGES, { value: at, raisedAt });
      inForce = at;
    },
    walked: async (declaration) => {
      if (ledger === null) return;
      if (latestOf(declaration) > inForce) return held.record(declaration);
      // `record` put one there since this was read.
      if (latest !== inForce) return (await readDeclarationLedger({ ledger })).walked(declaration);
      const ended = Object.entries(declaration.fields ?? {}).filter(([, field]) =>
        walkEnded(field),
      );
      for (const [id, field] of ended) {
        const { acceptedAt, before = [] } = field;
        // The mark of how far the walk of a place went is raised as of when that place was
        // accepted: one there under the place's number says the ledger holds the same places
        // before it, with no need to read them.
        const marks = await ledger.readMark(walkedAt(latest, id, before.length));
        const known =
          marks[0]?.raisedAt === acceptedAt
            ? { place: before.length, ...packed(unpacked(marks)) }
            : await (async () => {
                const told = (await held.fields([id], [])).get(id);
                // Another place there, as one accepted since, is told by its own walk.
                return told?.acceptedAt === acceptedAt
                  ? { place: told.before?.length ?? 0, ...packed(told) }
                  : undefined;
              })();
        if (known === undefined) continue;
        const mine = packed(field);
        // Another database told it otherwise: the ledger then says nothing of what it ended.
        const differs =
          known.ended !== undefined &&
          (known.ended !== mine.ended || known.endedOwn !== mine.endedOwn);
        if (known.value < mine.value || differs) {
          await ledger.raiseMark(walkedAt(latest, id, known.place), {
            ...mine,
            value: Math.max(known.value, mine.value),
            raisedAt: acceptedAt,
          });
        }
        // What it had left in an older shape when the ledger took that change is left no longer.
        const [first] = await ledger.readMark(skippedAt(latest, id, known.place, "first"));
        if (first === undefined) continue;
        const [last] = await ledger.readMark(skippedAt(latest, id, known.place, "last"));
        if (last !== undefined && first.value <= last.value) {
          await ledger.raiseMark(skippedAt(latest, id, known.place, "first"), {
            value: last.value + 1,
            raisedAt: acceptedAt,
          });
        }
      }
    },
  };
  return held;
};
