import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Category } from "../moves.test-support.ts";
import {
  type Change,
  type CopyStep,
  type Difference,
  differences,
  differs,
  givingNoNameTwice,
  type History,
  isKeptUnasked,
  type Remedy,
  type Reshape,
  undoneBy,
} from "./copies.ts";
import { env, foundBy, limitsOf, report, SEARCHES, SEED, shortest, TIMEOUT_MS } from "./search.ts";

// A copy restored holds what its database does, whatever the declaration changed since and however
// often one is restored: `copies.ts` says how the two are told apart.

const CATEGORIES = [
  "invoices",
  "books",
  "receipts",
  "contact",
  "offers",
  "archive",
  "census",
] as const satisfies readonly Category[];

const some = <Value>(weight: number, arbitrary: fc.Arbitrary<Value>) =>
  fc.oneof(
    { weight: 10 - weight, arbitrary: fc.constant(undefined) },
    { weight, arbitrary: arbitrary as fc.Arbitrary<Value | undefined> },
  );

// Leaves out what is not declared, as a change says nothing of it.
const said = <Value extends object>(value: Value): Value =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as Value;

// Few categories in each history, so that fields meet, leave and come back.
const historyOf = (length: number): fc.Arbitrary<History> =>
  fc.uniqueArray(fc.constantFrom(...CATEGORIES), { minLength: 2, maxLength: 4 }).chain((pool) => {
    const category = fc.constantFrom(...pool);
    const who = fc.constantFrom("c-1" as const, "c-1" as const, "c-2" as const);
    const kinds = fc.constantFrom<Reshape["kind"]>("rename", "rename", "split", "exchange", "same");
    const changeOf = (reshaped: number) =>
      fc
        .record({
          reshape: some(
            reshaped,
            fc.record({
              kind: kinds,
              field: fc.nat({ max: 2 }),
              other: fc.nat({ max: 3 }),
            }),
          ),
          fields: some(
            8,
            fc.array(
              fc.oneof(
                { weight: 7, arbitrary: category as fc.Arbitrary<Category | null> },
                { weight: 3, arbitrary: fc.constant(null) },
              ),
              { minLength: 3, maxLength: 3 },
            ),
          ),
          reminding: some(5, category),
          noting: some(5, category),
          as: some(1, fc.tuple(category, fc.constantFrom(...CATEGORIES))),
          exempt: some(1, category),
        })
        .map((drawn) => said(drawn) as Change);
    const change = changeOf(3);
    const changes = fc.oneof(
      { weight: 4, arbitrary: fc.tuple(change) as fc.Arbitrary<readonly Change[]> },
      { weight: 1, arbitrary: fc.tuple(change, change) },
    );
    const step: fc.Arbitrary<CopyStep> = fc.oneof(
      { weight: 3, arbitrary: fc.record({ do: fc.constant("order" as const), who }) },
      {
        weight: 1,
        arbitrary: fc.record({ do: fc.constant("remind" as const), who, soon: fc.boolean() }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          do: fc.constant("forget" as const),
          who,
          only: fc.oneof({ weight: 2, arbitrary: category }, fc.constant(null)),
          objection: fc.constantFrom(false, false, true),
        }),
      },
      { weight: 3, arbitrary: fc.constant({ do: "accept" as const }) },
      {
        weight: 3,
        arbitrary: fc.record({
          do: fc.constant("wait" as const),
          days: fc.constantFrom(1, 1, 5, 8, 20, 29, 32, 32, 366, 400),
        }),
      },
      { weight: 6, arbitrary: fc.record({ do: fc.constant("deploy" as const), changes }) },
    );
    const steps = (minLength: number, maxLength: number) =>
      fc.array(step, { minLength, maxLength, size: "max" });
    // One event changed by two deploys, as what happens between them is told in the names of the first.
    const reshape = fc.record({
      do: fc.constant("deploy" as const),
      changes: fc.tuple(changeOf(10)),
    });
    const twice = fc
      .tuple(reshape, steps(1, 3), reshape, steps(0, 2))
      .map(([first, between, second, after]): CopyStep[] => [first, ...between, second, ...after]);
    const round = fc
      .tuple(
        steps(0, 2),
        fc.oneof({ weight: 2, arbitrary: steps(1, 4) }, { weight: 1, arbitrary: twice }),
        fc.nat({ max: 3 }),
        fc.oneof({ weight: 2, arbitrary: fc.constant([]) }, { weight: 1, arbitrary: changes }),
        steps(0, 3),
      )
      .map(([before, since, nth, by, after]): readonly CopyStep[] => [
        ...before,
        { do: "backUp" },
        ...since,
        { do: "restore", nth, changes: by },
        ...after,
      ]);
    return fc.record({
      first: fc
        .array(
          fc.oneof(
            { weight: 3, arbitrary: category as fc.Arbitrary<Category | null> },
            { weight: 1, arbitrary: fc.constant(null) },
          ),
          { minLength: 1, maxLength: 2 },
        )
        .map((drawn) => Object.fromEntries(drawn.map((each, at) => ["ab"[at], each]))),
      reminding: some(4, category).map((drawn) => drawn ?? null),
      noting: some(3, category).map((drawn) => drawn ?? null),
      steps: fc
        .array(round, { minLength: 1, maxLength: length })
        .map((drawn) => [
          { do: "order" as const, who: "c-1" as const },
          { do: "order" as const, who: "c-2" as const },
          ...drawn.flat(),
        ]),
    });
  });

const changesOf = (steps: readonly CopyStep[]): readonly Change[] =>
  steps.flatMap((step) => ("changes" in step ? step.changes : []));

// What sets the copy apart, by whether it is known for what it is, whatever brought it. The rest of
// the history goes on being compared.
const apart = async (history: History, remedies: readonly Remedy[] = []) => {
  const found = await differences(history, remedies);
  for (const one of found) {
    if (!(await isKeptUnasked(history, one, remedies))) return { left: one, excused: null };
  }
  return { left: null, excused: found[0] ?? null };
};

const endsRight = async (history: History, remedies: readonly Remedy[] = []): Promise<boolean> =>
  (await apart(history, remedies)).left === null;

const REMEDIES: readonly (readonly Remedy[])[] = [
  ["accepting at once"],
  ["catching up first"],
  ["catching up first", "accepting at once"],
];

// Whether the remedy is one of what is known: accepting ends what a copy takes for another change
// that waits between the same categories, of a command or of a process; and starting it first on the
// code of its database, what newer code makes of a copy that has yet to catch up.
const isKnown = ({ steps }: History, remedy: Remedy): boolean =>
  remedy === "accepting at once"
    ? changesOf(steps).some(
        ({ reminding, noting }) => reminding !== undefined || noting !== undefined,
      )
    : steps.some((step) => step.do === "restore" && step.changes.length > 0);

const remedied = async (history: History): Promise<readonly Remedy[] | null> => {
  for (const remedies of REMEDIES) {
    if (!remedies.every((remedy) => isKnown(history, remedy))) continue;
    if (await endsRight(history, remedies)) return remedies;
  }
  return null;
};

const changing = (history: History, by: (change: Change) => Change): History => ({
  ...history,
  steps: history.steps.map((step) =>
    "changes" in step ? { ...step, changes: step.changes.map(by) } : step,
  ),
});

interface Cause {
  readonly name: string;
  // Whether it is no excuse for a copy that shows what its database ended.
  readonly showsNothing?: true;
  // The history without it, or `null` where it has none.
  without(history: History): History | null;
}

const CAUSES: readonly Cause[] = [
  // A copy follows a value by its name, so it takes one for another's once a field has the name that
  // one had.
  { name: "giving no field the name another had", without: givingNoNameTwice },
  // An event with a value that waits is left whole, and nothing in the ledger says which of its other
  // values went on alone.
  {
    name: "accepting what each new shape asks",
    showsNothing: true,
    without: (history) => {
      let shaped = false;
      let added = false;
      const steps = history.steps.flatMap((step, at): readonly CopyStep[] => {
        if (!("changes" in step)) return [step];
        shaped ||= step.changes.some(({ reshape }) => reshape !== undefined);
        if (!shaped || history.steps[at + 1]?.do === "accept") return [step];
        added = true;
        return [step, { do: "accept" }];
      });
      return added ? { ...history, steps } : null;
    },
  },
  // Code replaced before its worker did anything leaves in the ledger what it declared, as any other,
  // and nothing says that no walk of it ran.
  {
    name: "letting each deploy work before the next",
    without: (history) => {
      const steps = history.steps.flatMap((step): readonly CopyStep[] => {
        if (!("changes" in step)) return [step];
        const [first, ...rest] = step.changes;
        return [
          { ...step, changes: first === undefined ? [] : [first] },
          ...rest.map((change): CopyStep => ({ do: "deploy", changes: [change] })),
        ];
      });
      return steps.length === history.steps.length ? null : { ...history, steps };
    },
  },
  // Once somebody was forgotten, a copy judges a move by what the category left keeps now.
  {
    name: "keeping the retention of each category",
    without: (history) => {
      const forgotten = history.steps.findIndex(({ do: what }) => what === "forget");
      const since = forgotten === -1 ? [] : history.steps.slice(forgotten);
      return changesOf(since).some(({ as }) => as !== undefined)
        ? changing(history, ({ as: _, ...change }) => change)
        : null;
    },
  },
  // A copy that holds nothing of someone forgotten since does not know they were.
  {
    name: "scheduling nothing for someone forgotten",
    without: (history) => {
      const { undone } = undoneBy(history.steps);
      const forgotten = new Set<string>();
      const steps = history.steps.filter((step, at) => {
        if (step.do === "forget" && undone.has(at)) forgotten.add(step.who);
        if (step.do === "order" && !undone.has(at)) forgotten.delete(step.who);
        return step.do !== "remind" || undone.has(at) || !forgotten.has(step.who);
      });
      return steps.length === history.steps.length ? null : { ...history, steps };
    },
  },
  // What was stored before its field was marked keeps no time of its person's last activity, so its
  // database does not end it on its days, and a copy that seals it anew may.
  {
    name: "waiting for no days of a field not marked at first",
    without: (history) => {
      const steps = history.steps.filter((step) => step.do !== "wait");
      return steps.length < history.steps.length && Object.values(history.first).includes(null)
        ? { ...history, steps }
        : null;
    },
  },
  // The database's retention names the key of what it ended in a category, which in a copy still seals
  // what the law kept there on its way to another.
  {
    name: "waiting for no days once what a forgetting kept moved twice",
    without: (history) => {
      const forgotten = history.steps.findIndex(({ do: what }) => what === "forget");
      const moves = forgotten === -1 ? [] : changesOf(history.steps.slice(forgotten));
      const times = [
        ...[0, 1, 2].map((at) => moves.filter(({ fields }) => fields?.[at] != null).length),
        moves.filter(({ noting }) => noting !== undefined).length,
        moves.filter(({ reminding }) => reminding !== undefined).length,
      ];
      const steps = history.steps.filter((step) => step.do !== "wait");
      return steps.length < history.steps.length && Math.max(...times) > 1
        ? { ...history, steps }
        : null;
    },
  },
  // A forgetting that found a key in the category is taken to have reached what is there now, though
  // a field stored in the clear was in another category by then and came since.
  {
    name: "forgetting no category alone that a field not marked at first moved to since",
    without: (history) => {
      const fields = ["a", "b"].flatMap((name, at) => (history.first[name] === null ? [at] : []));
      const isTo = (change: Change, category: Category, noted: boolean): boolean =>
        fields.some((at) => change.fields?.[at] === category) ||
        (noted && [change.noting, change.reminding, change.fields?.[2]].includes(category));
      const markedBy = (at: number): readonly Change[] => [
        {
          fields: Object.values(history.first),
          ...(history.noting !== null && { noting: history.noting }),
          ...(history.reminding !== null && { reminding: history.reminding }),
        },
        ...changesOf(history.steps.slice(0, at)),
      ];
      const steps = history.steps.filter((step, at) => {
        if (step.do !== "forget" || step.only === null) return true;
        const { only } = step;
        const before = markedBy(at);
        const moves = before.some(({ fields: to }) => fields.some((one) => to?.[one] != null));
        const since = changesOf(history.steps.slice(at)).some((change) =>
          isTo(change, only, false),
        );
        const held = before.some(
          (change) => isTo(change, only, true) || Object.values(change.fields ?? []).includes(only),
        );
        return !(moves && since && held);
      });
      return steps.length === history.steps.length ? null : { ...history, steps };
    },
  },
  // The rare ones left once a copy follows a field by its names: the last tried, as it says little.
  {
    name: "keeping the name of each field",
    showsNothing: true,
    without: (history) =>
      changesOf(history.steps).some(({ reshape }) => reshape !== undefined)
        ? changing(history, ({ reshape: _, ...change }) => change)
        : null,
  },
];

// Whether the copy holds a value its database holds in no category.
const shows = ({ database, copy }: Pick<Difference, "database" | "copy">): boolean => {
  const shown = (held: string): string => held.slice(0, held.lastIndexOf(" in "));
  const held = new Set(database.map(shown));
  return copy.some((one) => !held.has(shown(one)));
};

// What is known to set a copy apart from its database, and not fixed, by what makes the copy end
// right; `null` for something new. Once it is fixed, take it from here, and its history below goes
// to `PINNED`.
const knownBy = async (
  history: History,
  difference: Pick<Difference, "database" | "copy">,
): Promise<string | null> => {
  const tried = [{ names: [] as readonly string[], history }];
  for (const { name, without, showsNothing = false } of CAUSES) {
    if (showsNothing && shows(difference)) continue;
    for (const { names, history: before } of [...tried]) {
      const after = without(before);
      if (after !== null) tried.push({ names: [...names, name], history: after });
    }
  }
  for (const { names, history: one } of tried) {
    if (names.length > 0 && (await endsRight(one))) return names.join(" and ");
    const remedies = await remedied(one);
    if (remedies !== null) return [...names, ...remedies].join(" and ");
  }
  return null;
};

interface Told {
  // What it is known to end right by, `null` for nothing.
  readonly known: string | null;
  readonly why: string;
}

// What sets the copy apart from its database, `null` for nothing.
const told = async (history: History): Promise<Told | null> => {
  try {
    const { left, excused } = await apart(history);
    if (left !== null) return { known: await knownBy(history, left), why: left.why };
    return excused && { known: "forgetting nothing of a value kept unasked", why: excused.why };
  } catch (error) {
    const why = error instanceof Error ? (error.stack ?? error.message) : String(error);
    return { known: null, why };
  }
};

const isNew = async (history: History): Promise<boolean> => (await told(history))?.known === null;

// The history with one thing less, each way there is.
const simpler = (history: History): readonly History[] => {
  const { first, steps } = history;
  const fields = Object.keys(first);
  return [
    ...(history.reminding === null ? [] : [{ ...history, reminding: null }]),
    ...(history.noting === null ? [] : [{ ...history, noting: null }]),
    ...(fields.length === 1 ? [] : fields).map((gone) => ({
      ...history,
      first: Object.fromEntries(Object.entries(first).filter(([field]) => field !== gone)),
    })),
    ...steps.flatMap((step, at) => {
      if (!("changes" in step)) return [];
      const taking = (changes: readonly Change[]): History => ({
        ...history,
        steps: steps.with(at, { ...step, changes }),
      });
      const fewer = step.changes.length > 1 || step.do === "restore" ? step.changes : [];
      return [
        ...fewer.map((_, nth) => taking(step.changes.toSpliced(nth, 1))),
        ...step.changes.flatMap((change, nth) =>
          (Object.keys(change) as (keyof Change)[]).map((key) => {
            const { [key]: _, ...rest } = change;
            return taking(step.changes.with(nth, rest));
          }),
        ),
      ];
    }),
  ];
};

const simplest = async (history: History): Promise<History> => {
  const steps = await shortest(history.steps, (left) => isNew({ ...history, steps: left }));
  let left: History = { ...history, steps };
  for (let again = true; again; ) {
    again = false;
    for (const one of simpler(left)) {
      if (!(await isNew(one))) continue;
      left = one;
      again = true;
      break;
    }
  }
  return left;
};

const RUNS = 40;
const ROUNDS = 2;

describe.runIf(SEARCHES)("random histories", () => {
  it(
    "leave in a copy restored what its database holds",
    async () => {
      const started = Date.now();
      let histories = 0;
      const known = new Map<string, number>();
      const result = await fc.check(
        fc.asyncProperty(historyOf(ROUNDS), async (history) => {
          histories += 1;
          const found = await told(history);
          if (found === null) return;
          if (found.known === null) throw new Error(found.why);
          known.set(found.known, (known.get(found.known) ?? 0) + 1);
        }),
        limitsOf(RUNS),
      );
      const found = result.counterexample?.[0];
      if (found === undefined) {
        const apart = [...known]
          .map(([name, times]) => `, but in ${times} known to end right by ${name}`)
          .join("");
        report(
          `A copy held what its database did in ${histories} histories${apart}, in ${Math.round((Date.now() - started) / 1_000)} s, seed \`${SEED}\`.`,
        );
        expect(histories).toBeGreaterThan(0);
        return;
      }
      const history = await simplest(found);
      const why = foundBy({
        title: "A copy restored unlike its database",
        steps: history.steps,
        why: (await told(history))?.why ?? "",
        replay: history,
        test: "a history replayed",
      });
      report(why);
      throw new Error(why);
    },
    TIMEOUT_MS,
  );
});

const history = (first: History["first"], ...steps: readonly (CopyStep | Change)[]): History => ({
  first,
  reminding: null,
  noting: null,
  steps: [
    order,
    ...steps.map((step): CopyStep => ("do" in step ? step : { do: "deploy", changes: [step] })),
  ],
});
const order: CopyStep = { do: "order", who: "c-1" };
const backUp: CopyStep = { do: "backUp" };
const accept: CopyStep = { do: "accept" };
const wait = (days: number): CopyStep => ({ do: "wait", days });
const forget = (only: Category | null = null, objection = false): CopyStep => ({
  do: "forget",
  who: "c-1",
  only,
  objection,
});
const restore = (...changes: readonly Change[]): CopyStep => ({ do: "restore", nth: 0, changes });
const shaped = (kind: Reshape["kind"], ...fields: readonly (Category | null)[]): Change => ({
  reshape: { kind, field: 0, other: 0 },
  ...(fields.length > 0 && { fields }),
});
const reshaped = (
  kind: Reshape["kind"],
  field: number,
  other: number,
  ...fields: readonly (Category | null)[]
): Change => ({ reshape: { kind, field, other }, ...(fields.length > 0 && { fields }) });
const to = (...fields: readonly (Category | null)[]): Change => ({ fields });

interface Pinned {
  readonly name: string;
  readonly history: History;
  readonly remedies?: readonly Remedy[];
}

const PINNED: readonly Pinned[] = [
  {
    name: "a field split while another of its event waits, kept past a forgetting by the category it left",
    history: history(
      { a: "receipts", b: "census" },
      backUp,
      reshaped("split", 0, 1, "contact", "books", null),
      accept,
      forget(),
      restore(),
    ),
  },
  {
    name: "a field split while another of its event waits, one half forgotten and the other kept longer",
    history: history(
      { a: "receipts", b: "offers" },
      backUp,
      reshaped("split", 0, 1, "contact", "books", "census"),
      forget("contact"),
      accept,
      wait(400),
      restore(),
    ),
  },
  {
    name: "a field split while another of its event waits, both halves forgotten and kept",
    history: history(
      { a: "offers", b: "archive" },
      backUp,
      reshaped("split", 0, 0, "invoices", "census", null),
      to("offers", "receipts", "census"),
      forget(),
      wait(201),
      restore(),
    ),
  },
  {
    name: "a field renamed and moved to where it is kept longer, in one deploy",
    history: history({ a: "contact" }, backUp, shaped("rename", "invoices"), wait(60), restore()),
  },
  {
    name: "a field renamed, and moved to where it is kept longer after",
    history: history(
      { a: "contact" },
      backUp,
      shaped("rename"),
      to("invoices"),
      wait(60),
      restore(),
    ),
  },
  {
    name: "a field split before the copy, half of it forgotten since",
    history: history(
      { a: "invoices" },
      shaped("split", null, "contact"),
      accept,
      backUp,
      forget("contact"),
      restore(),
    ),
  },
  {
    name: "a copy restored after another, of a field that moved between the two",
    history: history(
      { a: "contact" },
      backUp,
      to("invoices"),
      restore(),
      wait(32),
      to("archive"),
      restore(),
    ),
  },
  {
    name: "a field renamed and moved by newer code, once the copy caught up under the code of its database",
    history: history({ a: "receipts" }, backUp, to("books"), restore(shaped("rename", "offers"))),
    remedies: ["catching up first"],
  },
  {
    name: "a field renamed, and moved after to where it is kept shorter, which waits",
    history: history(
      { a: "receipts" },
      backUp,
      to("books"),
      shaped("rename"),
      to("offers"),
      restore(),
    ),
  },
  {
    name: "a field moved to where it is kept longer, and renamed after",
    history: history(
      { a: "contact" },
      backUp,
      to("invoices"),
      shaped("rename"),
      wait(60),
      restore(),
    ),
  },
  {
    name: "a field split since the copy, half of it forgotten",
    history: history(
      { a: "invoices" },
      backUp,
      shaped("split", null, "contact"),
      accept,
      forget("contact"),
      restore(),
    ),
  },
  {
    name: "a field split since the copy, half of it past its days",
    history: history(
      { a: "contact" },
      backUp,
      shaped("split", null, "invoices"),
      wait(60),
      restore(),
    ),
  },
  {
    name: "a value the law kept, ended once its field was renamed and moved, and moved again",
    history: history(
      { a: "offers" },
      backUp,
      to("archive"),
      forget("archive"),
      shaped("rename", "offers"),
      accept,
      to("receipts"),
      restore(),
    ),
  },
  {
    name: "a field renamed and moved by newer code before the copy caught up",
    history: history({ a: "receipts" }, backUp, to("books"), restore(shaped("rename", "offers"))),
  },
  {
    name: "a field split since the copy, half of it forgotten, and moved by newer code in between",
    history: history(
      { a: "archive", b: "contact" },
      backUp,
      reshaped("split", 1, 1),
      restore(to(null, "contact", "archive")),
      forget("contact"),
      restore(),
    ),
  },
  {
    name: "a field split since the copy, by newer code that moves a command and one half at once",
    history: {
      ...history(
        { a: "archive", b: "contact" },
        backUp,
        reshaped("split", 1, 1),
        restore({ reminding: "contact" }, to(null, null, "archive")),
      ),
      reminding: "archive",
    },
  },
  {
    name: "a field split since the copy, half of it past its days and the other forgotten with the person",
    history: history(
      { a: "offers" },
      backUp,
      reshaped("split", 0, 0, null, "contact", null),
      wait(8),
      forget(),
      restore(),
    ),
  },
  {
    name: "a field split since the copy, half of it past its days and the category of the other forgotten",
    history: history(
      { a: "offers" },
      backUp,
      reshaped("split", 0, 0, null, "contact", null),
      wait(8),
      forget("contact"),
      restore(),
    ),
  },
  {
    name: "a field split since the copy, half of it past its days and the other kept past a forgetting",
    history: history(
      { a: "receipts", b: "receipts" },
      wait(358),
      backUp,
      reshaped("split", 1, 1, null, null, "census"),
      wait(60),
      forget(),
      restore(),
    ),
  },
  {
    name: "a category of a field split forgotten that held nothing yet, and then the one it left",
    history: history(
      { a: "invoices" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 1, other: 3 }, fields: ["contact", "contact", null] },
        ],
      },
      { do: "forget", who: "c-1", only: "contact", objection: false },
      { do: "forget", who: "c-1", only: "invoices", objection: true },
      restore(),
    ),
  },
  {
    name: "a field split and kept whole past a forgetting, moved since to where the law kept the other",
    history: history(
      { a: "invoices" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 1, other: 2 }, fields: ["contact", "offers", null] },
        ],
      },
      { do: "forget", who: "c-1", only: null, objection: false },
      { do: "deploy", changes: [{ fields: [null, "invoices", null] }] },
      accept,
      restore(),
    ),
  },
  {
    name: "a field split past its days, its person then forgotten",
    history: history(
      { a: "receipts" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 1, other: 1 }, fields: ["offers", "archive", null] },
        ],
      },
      wait(366),
      { do: "forget", who: "c-1", only: null, objection: false },
      restore(),
    ),
  },
  {
    name: "a field split, both halves waiting, the category it left forgotten and theirs ended",
    history: history(
      { a: "invoices" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 2, other: 0 }, fields: ["offers", "offers", null] },
        ],
      },
      { do: "forget", who: "c-1", only: "invoices", objection: false },
      wait(32),
      restore(),
    ),
  },
  {
    name: "a field split, both halves waiting, objected to where it was and theirs ended",
    history: history(
      { a: "census" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 2, other: 3 }, fields: ["offers", "offers", null] },
        ],
      },
      { do: "forget", who: "c-1", only: "census", objection: true },
      wait(400),
      restore(),
    ),
  },
  {
    name: "a field split, both halves kept by the law apart",
    history: history(
      { a: "offers" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 0, other: 2 }, fields: ["census", "invoices", null] },
        ],
      },
      { do: "forget", who: "c-1", only: null, objection: false },
      { do: "deploy", changes: [{ fields: ["offers", null, null] }] },
      restore(),
    ),
  },
  {
    name: "a field split and kept whole past a forgetting, one half moved to where the law keeps it",
    history: history(
      { a: "books" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 2, other: 3 }, fields: ["census", "offers", null] },
        ],
      },
      { do: "forget", who: "c-1", only: null, objection: false },
      { do: "deploy", changes: [{ fields: ["books", "invoices", null] }] },
      restore(),
    ),
  },
  {
    name: "a field split, both halves waiting, objected to where the law keeps it",
    history: history(
      { a: "books" },
      backUp,
      {
        do: "deploy",
        changes: [
          { reshape: { kind: "split", field: 0, other: 0 }, fields: ["census", "census", null] },
        ],
      },
      { do: "forget", who: "c-1", only: "books", objection: true },
      restore(),
    ),
  },
  {
    name: "a field split in three steps, one half past its days and the rest kept by the law",
    history: {
      ...history(
        { a: "census", b: "contact" },
        backUp,
        {
          do: "deploy",
          changes: [
            {
              reshape: { kind: "split", field: 0, other: 3 },
              fields: ["census", "census", "contact"],
              exempt: "receipts",
            },
          ],
        },
        wait(32),
        { do: "deploy", changes: [{ fields: [null, "books", "books"], exempt: "receipts" }] },
        { do: "forget", who: "c-1", only: null, objection: false },
        restore(),
      ),
      reminding: "census",
      noting: null,
    },
  },
  {
    name: "a field split, one half kept by the law and the other ended years after",
    history: {
      ...history(
        { a: "receipts" },
        { do: "remind", who: "c-1", soon: false },
        backUp,
        {
          do: "deploy",
          changes: [
            {
              reshape: { kind: "split", field: 0, other: 2 },
              fields: ["invoices", "contact", "invoices"],
            },
          ],
        },
        { do: "forget", who: "c-1", only: "invoices", objection: true },
        { do: "forget", who: "c-1", only: "invoices", objection: false },
        wait(2000),
        { do: "order", who: "c-1" },
        restore(),
      ),
      reminding: "receipts",
      noting: null,
    },
  },
  {
    name: "two fields that exchange their names while one is forgotten, and one of them renamed after",
    history: history(
      { a: null, b: "archive" },
      backUp,
      forget("receipts"),
      reshaped("exchange", 1, 1, "offers", "receipts", "census"),
      forget(),
      reshaped("rename", 0, 2, "census", "books", "offers"),
      restore(),
    ),
  },
  {
    name: "a field that takes a name another had, and leaves it to a third, each forgotten on its way",
    history: history(
      { a: "invoices", b: null },
      backUp,
      forget("receipts", true),
      reshaped("rename", 1, 0, "invoices", "census", "offers"),
      forget(),
      reshaped("exchange", 0, 3, null, "contact", "books"),
      to("offers", "receipts", "receipts"),
      accept,
      restore(),
    ),
  },
  {
    name: "two fields that exchange their names, one marked again where the other waits",
    history: history(
      { a: "archive", b: "offers" },
      backUp,
      forget("invoices"),
      reshaped("exchange", 1, 2, null, "offers", null),
      forget(),
      to("offers", null, "census"),
      order,
      to("books", "offers", null),
      wait(400),
      restore(),
    ),
  },
  {
    name: "a field first marked before it exchanges its name with one kept past a request",
    history: history(
      { a: null, b: null },
      backUp,
      to("offers", "books", null),
      forget("offers"),
      reshaped("exchange", 1, 0, "archive", null, "census"),
      forget("invoices", true),
      restore(),
    ),
  },
  {
    name: "a value forgotten as the two names were exchanged, one of them marked again since",
    history: history(
      { a: null, b: null },
      backUp,
      reshaped("exchange", 1, 2, "receipts", "census", null),
      forget(null, true),
      to(null, "contact", null),
      restore(),
    ),
  },
  {
    name: "a field renamed twice onto names another had, and moved again once restored",
    history: history(
      { a: "offers", b: null },
      backUp,
      reshaped("rename", 0, 2, "books", null, "offers"),
      reshaped("rename", 0, 3, null, "offers", null),
      forget(),
      order,
      to("receipts", "census", null),
      restore(),
      to("books", "archive", null),
    ),
  },
  {
    name: "a value that swapped names while the move of its field waits from elsewhere",
    history: history(
      { a: "books", b: null },
      backUp,
      shaped("exchange", "offers", "invoices"),
      forget("offers", true),
      to(null, "receipts"),
      forget(),
      to("archive", "contact"),
      forget("books"),
      restore(),
      wait(400),
    ),
  },
  {
    name: "a half of a field split since the copy, renamed after",
    history: {
      ...history(
        { a: "census", b: "invoices" },
        backUp,
        accept,
        reshaped("split", 0, 2, "invoices", "census", "census"),
        restore(),
        reshaped("rename", 0, 3, null, "books", "invoices"),
      ),
      reminding: "census",
    },
  },
  {
    name: "a field split before the copy, the half the law kept forgotten since",
    history: history(
      { a: "archive", b: "archive" },
      { do: "order", who: "c-2" },
      accept,
      { ...reshaped("split", 0, 2, null, "books", "contact"), exempt: "contact" },
      backUp,
      { do: "forget", who: "c-2", only: "archive", objection: false },
      accept,
      restore(),
    ),
  },
  {
    name: "a field split by newer code once its days were over, and both halves moved after",
    history: history(
      { a: "books" },
      backUp,
      wait(366),
      restore(reshaped("split", 1, 2, "books", "receipts")),
      to(null, "invoices", "invoices"),
      restore(),
    ),
  },
  {
    name: "a field split since a copy taken once it was forgotten, under rules changed since",
    history: history(
      { b: "census" },
      forget(),
      backUp,
      { ...reshaped("split", 2, 0, null, "archive", "archive"), as: ["census", "offers"] },
      accept,
      restore(),
    ),
  },
  {
    name: "a field split and moved back to where it was, that category forgotten since",
    history: history(
      { b: "census" },
      backUp,
      reshaped("split", 1, 0, "census", "archive", "census"),
      forget("census"),
      restore(),
    ),
  },
  {
    name: "a field split after another moved to its category, and renamed once restored",
    history: history(
      { a: "invoices", b: "invoices" },
      backUp,
      to("receipts", null, "receipts"),
      reshaped("split", 2, 0),
      restore(),
      reshaped("rename", 1, 1, null, "books", "books"),
    ),
  },
  {
    name: "a field split past its days, both halves moved to where they are kept otherwise",
    history: history(
      { a: "invoices" },
      wait(400),
      backUp,
      reshaped("split", 1, 1, "offers", "archive", "offers"),
      restore(),
      accept,
    ),
  },
  {
    name: "a field moved, renamed and moved again",
    history: history(
      { a: "receipts" },
      backUp,
      to("books"),
      reshaped("rename", 0, 0),
      to("offers"),
      restore(),
    ),
  },
  {
    name: "a field moved to where it is kept longer, renamed and past its first days",
    history: history(
      { a: "contact" },
      backUp,
      to("invoices"),
      reshaped("rename", 0, 0),
      wait(60),
      restore(),
    ),
  },
  {
    name: "a field moved, renamed past its first days",
    history: history(
      { a: "contact" },
      backUp,
      to("invoices", "offers", "offers"),
      wait(400),
      reshaped("rename", 2, 1),
      restore(),
    ),
  },
  {
    name: "a field moved since the copy, renamed by newer code as it is restored",
    history: history(
      { a: "archive" },
      backUp,
      to("invoices", null, "archive"),
      accept,
      restore(reshaped("rename", 0, 1)),
    ),
  },
  {
    name: "a field moved and renamed in two deploys, the first of them replaced at once",
    history: history(
      { a: "contact" },
      backUp,
      { do: "deploy", changes: [to("invoices", "offers"), reshaped("rename", 0, 0)] },
      wait(400),
      restore(),
    ),
  },
  {
    name: "a field moved by newer code, renamed after, and restored again",
    history: history(
      { a: "contact" },
      backUp,
      restore(to("archive", "offers", "contact")),
      { do: "deploy", changes: [to("offers", "offers", "offers"), reshaped("rename", 0, 3)] },
      restore(),
    ),
  },
  {
    name: "a field split by newer code, moved after, and restored again",
    history: history(
      { a: "contact" },
      backUp,
      restore(reshaped("split", 0, 1, "contact", "archive")),
      to("books", "contact"),
      restore(),
    ),
  },
  {
    name: "a category forgotten that held nothing, before a field was split and moved to it",
    history: history(
      { b: "archive" },
      backUp,
      forget("books"),
      reshaped("split", 2, 2, "books", "books", "books"),
      to("archive", "archive", "books"),
      restore(),
      {},
    ),
  },
  {
    name: "a field split to where the law keeps it, and both halves moved after",
    history: history(
      { a: "receipts" },
      backUp,
      reshaped("split", 2, 2, null, "census", "census"),
      to("books", "receipts", "receipts"),
      restore(),
    ),
  },
  {
    name: "a field split, one half moved and the category of the other forgotten",
    history: history(
      { a: "contact" },
      backUp,
      reshaped("split", 2, 1, null, "receipts", "contact"),
      forget("contact"),
      restore(),
    ),
  },
  {
    name: "a field moved since the copy, split by newer code as it is restored",
    history: history(
      { a: "census" },
      backUp,
      to("books", "books", "books"),
      restore(reshaped("split", 0, 0, "offers", "offers", "books")),
    ),
  },
  {
    name: "a field renamed in a deploy replaced at once, objected to since",
    history: history(
      { a: "invoices", b: "invoices" },
      backUp,
      { do: "deploy", changes: [reshaped("rename", 1, 1), to("archive", "invoices")] },
      forget(null, true),
      restore(to("invoices", "archive", "invoices")),
    ),
  },
  {
    name: "a field forgotten, and split after it moved",
    history: history(
      { a: "books" },
      backUp,
      to("contact", "contact", "books"),
      forget(),
      reshaped("split", 1, 1, null, "books"),
      accept,
      restore(),
    ),
  },
  {
    name: "a category forgotten before the field in it was split and moved",
    history: history(
      { a: "invoices" },
      backUp,
      forget("invoices"),
      { do: "deploy", changes: [reshaped("split", 2, 3), to("contact", "invoices")] },
      accept,
      restore(),
    ),
  },
  {
    name: "a field split, and the half that moved brought back to the other",
    history: history(
      { a: "census" },
      backUp,
      reshaped("split", 1, 1, null, "invoices", "census"),
      to(null, "census", "census"),
      restore(),
    ),
  },
  {
    name: "a field renamed since a forgetting of a category it moved to only once restored",
    history: history(
      { a: "books", b: "books" },
      backUp,
      reshaped("rename", 2, 2),
      forget("invoices", true),
      restore(),
      reshaped("split", 2, 1, null, "invoices", "offers"),
    ),
  },
  {
    name: "a half of a field split since, brought back to where it was before a forgetting of the category it left",
    history: history(
      { a: "archive", b: "archive" },
      backUp,
      forget("books"),
      reshaped("split", 2, 2, "books", "books", "books"),
      to("archive", "archive", "books"),
      restore(),
      to("books", "archive", "archive"),
    ),
  },
  {
    name: "a field split and moved at once, both by newer code, and split again as it is restored",
    history: {
      ...history(
        { a: "census" },
        backUp,
        { do: "deploy", changes: [reshaped("split", 0, 0), to("books", "books", "books")] },
        order,
        order,
        {
          do: "restore",
          nth: 0,
          changes: [
            to(null, "books", null),
            { ...reshaped("split", 0, 0, "offers", "offers", "books"), as: ["offers", "contact"] },
          ],
        },
      ),
      reminding: "census",
      noting: "books",
    },
  },
  {
    name: "a field split, and one half forgotten where the law keeps it while the other was elsewhere",
    history: history(
      { a: "receipts" },
      backUp,
      reshaped("split", 0, 0, "invoices"),
      reshaped("rename", 0, 0, null, "receipts"),
      forget("receipts"),
      accept,
      restore(),
      wait(3),
    ),
  },
  {
    name: "a field split, one half ended where it went, and that half renamed since",
    remedies: ["accepting at once"],
    history: history(
      { a: "invoices" },
      backUp,
      reshaped("split", 0, 0, "offers", "contact"),
      wait(8),
      forget("offers"),
      accept,
      reshaped("rename", 0, 0, "contact", null),
      restore(),
      wait(3),
    ),
  },
  {
    name: "a field split, both halves kept by the law, and one renamed where nothing keeps it",
    remedies: ["accepting at once"],
    history: history(
      { a: "receipts" },
      reshaped("split", 0, 0, "offers", null),
      forget("receipts"),
      backUp,
      accept,
      reshaped("rename", 0, 0, null, null),
      restore(),
      wait(3),
    ),
  },
  {
    name: "a field split, one half kept by the law and ended where it went, and another event of the same person in force there",
    remedies: ["accepting at once"],
    history: history(
      { a: "invoices" },
      forget("invoices"),
      order,
      backUp,
      reshaped("split", 0, 0, "receipts", "invoices"),
      accept,
      reshaped("rename", 0, 0, null, "contact"),
      accept,
      forget("invoices"),
      restore(),
      wait(3),
    ),
  },
  {
    name: "two fields renamed one after the other, and one of them split as it is restored again",
    history: history(
      { a: "offers", b: "books" },
      to("books", "receipts", "receipts"),
      backUp,
      restore(reshaped("rename", 0, 0)),
      accept,
      reshaped("rename", 1, 0),
      {
        do: "restore",
        nth: 0,
        changes: [reshaped("split", 0, 0), to("offers", null, "offers")],
      },
    ),
  },
  {
    name: "what the law kept of someone forgotten, its field moved since to where it is kept longer",
    history: history(
      { b: "receipts" },
      wait(360),
      backUp,
      forget(),
      to("archive"),
      wait(8),
      restore(),
    ),
  },
  {
    name: "what the law kept of someone forgotten, half of it split since to where it is kept longer",
    history: history(
      { a: "receipts" },
      backUp,
      wait(31),
      forget("receipts"),
      reshaped("split", 0, 2, null, "archive", null),
      wait(358),
      restore(),
    ),
  },
  {
    name: "what the law kept of someone forgotten, split since and both halves kept longer",
    history: history(
      { a: "receipts" },
      backUp,
      wait(31),
      forget("receipts"),
      reshaped("split", 0, 2, "invoices", "archive", null),
      wait(358),
      forget("receipts"),
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, forgotten, moved and renamed",
    history: history(
      { a: null },
      backUp,
      to("contact"),
      forget(),
      { ...reshaped("rename", 0, 0), fields: ["invoices", null, null] },
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, kept by law, moved and renamed",
    history: history(
      { a: null },
      backUp,
      to("receipts"),
      forget(),
      { ...reshaped("rename", 0, 0), fields: ["archive", null, null] },
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, whose move waits, renamed after",
    history: history(
      { a: null },
      backUp,
      to("invoices"),
      to("offers"),
      reshaped("rename", 0, 0),
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, renamed twice before it moves",
    history: history(
      { a: null },
      backUp,
      to("invoices"),
      reshaped("rename", 0, 0),
      reshaped("rename", 0, 0),
      to("offers"),
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, as another is renamed and moved",
    history: history(
      { a: "invoices", b: null },
      backUp,
      reshaped("rename", 0, 2, "offers", "books"),
      {},
      order,
      restore(),
    ),
  },
  {
    name: "a field first marked beside another since the copy, both renamed as they move",
    history: history(
      { a: "contact", b: null },
      backUp,
      to("invoices", "census"),
      order,
      reshaped("rename", 1, 1, null, "contact"),
      reshaped("rename", 0, 3, "contact"),
      restore(),
      accept,
    ),
  },
  {
    name: "a field first marked since the copy, moved as another is renamed",
    history: history(
      { a: null, b: "offers" },
      wait(8),
      backUp,
      to("archive"),
      reshaped("rename", 1, 1, "offers"),
      restore(),
      forget(),
    ),
  },
  {
    name: "a field first marked since the copy, once another was forgotten and renamed",
    history: history(
      { a: "census", b: null },
      backUp,
      to("invoices"),
      forget("invoices"),
      reshaped("rename", 0, 2, null, "archive"),
      accept,
      {},
      to("census", "books"),
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy where another had moved to, that one renamed",
    history: history(
      { a: "books", b: null },
      backUp,
      reshaped("rename", 0, 0, "invoices", "invoices", "receipts"),
      order,
      {},
      restore(),
    ),
  },
  {
    name: "a field first marked since the copy, and moved to where it is kept longer, with an order since",
    history: history(
      { a: null, b: "archive" },
      backUp,
      reshaped("rename", 1, 0, "contact"),
      to("books"),
      order,
      restore(),
    ),
  },
  {
    name: "a category forgotten before a field was marked in it, where another field had moved to since and left",
    history: {
      first: { a: "receipts", b: null },
      reminding: null,
      noting: null,
      steps: [
        { do: "order", who: "c-1" },
        { do: "backUp" },
        { do: "forget", who: "c-1", only: "archive", objection: false },
        { do: "restore", nth: 3, changes: [{ fields: ["archive", null, null] }] },
        { do: "deploy", changes: [{ fields: ["receipts", "archive", null] }] },
      ],
    },
  },
  {
    name: "a category objected to before a field was marked in it, where a process had moved to since",
    history: {
      first: { a: null },
      reminding: null,
      noting: "archive",
      steps: [
        { do: "order", who: "c-1" },
        { do: "backUp" },
        { do: "forget", who: "c-1", only: "invoices", objection: true },
        { do: "restore", nth: 2, changes: [{ noting: "invoices" }] },
        { do: "accept" },
        { do: "deploy", changes: [{ fields: ["invoices", null, "invoices"] }] },
      ],
    },
  },
  {
    name: "a person forgotten before any field was marked, with an order of another since the copy",
    history: {
      first: { a: null },
      reminding: null,
      noting: null,
      steps: [
        order,
        backUp,
        forget(),
        restore(),
        { do: "order", who: "c-2" },
        { do: "deploy", changes: [to("archive")] },
      ],
    },
  },
  {
    name: "a category forgotten before any field was marked in it, with an order of another since the copy",
    history: {
      first: { a: "receipts", b: null },
      reminding: null,
      noting: null,
      steps: [
        order,
        backUp,
        forget("archive"),
        restore(),
        { do: "order", who: "c-2" },
        { do: "deploy", changes: [to("receipts", "archive")] },
      ],
    },
  },
  {
    name: "a person forgotten before any field was marked, with another forgotten since the copy",
    history: {
      first: { a: null },
      reminding: null,
      noting: null,
      steps: [
        order,
        backUp,
        forget(),
        restore(),
        { do: "forget", who: "c-2", only: null, objection: false },
        backUp,
        backUp,
        backUp,
        backUp,
        { do: "deploy", changes: [to("archive")] },
      ],
    },
  },
  {
    name: "a category objected to before a field was marked in it, with a command of another since the copy",
    history: {
      first: { a: null },
      reminding: null,
      noting: "archive",
      steps: [
        order,
        backUp,
        forget("invoices", true),
        restore(),
        { do: "forget", who: "c-2", only: null, objection: false },
        accept,
        backUp,
        { do: "remind", who: "c-2", soon: true },
        { do: "deploy", changes: [{ fields: ["invoices", null, "invoices"] }] },
      ],
    },
  },
  {
    name: "a person forgotten again before a field was marked, once a law kept what they had",
    history: history(
      { a: "books", b: null },
      forget("books"),
      backUp,
      forget(),
      restore(to("books", "census")),
    ),
  },
  {
    name: "a category forgotten before a field was marked in it, once a law kept what the person had in another",
    history: history(
      { a: "books", b: null },
      forget("books"),
      backUp,
      forget("census"),
      restore(to("books", "census")),
    ),
  },
  {
    name: "a half the law keeps, back under a name it had, once the other half's days ended",
    history: history(
      { a: "offers", b: "offers" },
      backUp,
      reshaped("rename", 1, 3, "offers", "books", "offers"),
      wait(366),
      reshaped("split", 1, 3, "offers", "offers", "offers"),
      { do: "forget", who: "c-1", only: null, objection: true },
      restore(),
      accept,
    ),
  },
  {
    name: "a half forgotten under the key of another the law keeps, two joined since",
    history: history(
      { a: "invoices", b: "books" },
      reshaped("split", 2, 2, "census", "books", "books"),
      backUp,
      reshaped("same", 2, 1, "contact", "invoices", "census"),
      { do: "forget", who: "c-1", only: "invoices", objection: true },
      reshaped("join", 1, 0, "invoices", null, "contact"),
      { do: "forget", who: "c-1", only: null, objection: true },
      restore(),
    ),
  },
  {
    name: "a half the law keeps, once the days of the other ended where it went",
    history: history(
      { a: "books" },
      reshaped("rename", 1, 3, null, "contact", null),
      backUp,
      reshaped("split", 2, 0, null, "contact", "books"),
      forget("books"),
      accept,
      restore(),
    ),
  },
  {
    name: "a half the law keeps, where its database had taken the one that ended",
    history: history(
      { a: "invoices", b: null },
      reshaped("split", 0, 1, "archive", "archive", "invoices"),
      backUp,
      reshaped("split", 0, 2, null, "invoices", "contact"),
      order,
      forget(),
      reshaped("split", 2, 3, "contact", "contact", null),
      accept,
      restore(),
    ),
  },
  {
    name: "a half the law keeps, where the other ended and both went to one category",
    history: history(
      { a: "receipts", b: "invoices" },
      backUp,
      reshaped("split", 0, 2, "receipts", "contact", "invoices"),
      forget(),
      wait(400),
      to("books", "contact", "books"),
      accept,
      restore(),
    ),
  },
];

describe.runIf(env("REPLAY") === undefined)("a history pinned", () => {
  it.each(PINNED)("$name", async ({ history: pinned, remedies = [] }) => {
    expect((await differs(pinned, remedies))?.why).toBeUndefined();
  });
});

const KEPT_UNASKED: Pinned = {
  name: "a value no forgetting reached, once another the law kept moved through its category",
  history: history(
    { a: "invoices", b: "archive" },
    forget("archive"),
    backUp,
    to(null, "invoices"),
    accept,
    to(null, "archive", "invoices"),
    restore(),
  ),
};

// Not fixed yet: once one is, its test here fails.
const DEFECTS: readonly Pinned[] = [
  {
    name: "a field first marked elsewhere that came to a category forgotten while a process had it there",
    history: {
      ...history(
        { a: null },
        backUp,
        to("census", null, "census"),
        forget("archive"),
        to("archive", null, "archive"),
        restore(),
      ),
      noting: "archive",
    },
  },
  {
    name: "two fields that exchange their names, the category one of them left forgotten",
    history: history(
      { a: "contact", b: "books" },
      shaped("exchange", "books", "contact"),
      backUp,
      accept,
      forget("books"),
      restore(),
    ),
  },
  {
    name: "a field that moved with a command waiting to move between the same categories",
    history: {
      ...history({ a: "census" }, to("offers"), backUp, accept, { reminding: "offers" }, restore()),
      reminding: "census",
    },
  },
  {
    name: "a field that moved, once somebody was forgotten, from a category that keeps longer since",
    history: history(
      { a: "offers" },
      { do: "order", who: "c-2" },
      backUp,
      { do: "forget", who: "c-2", only: null, objection: false },
      to("contact"),
      { as: ["offers", "invoices"] },
      restore(),
    ),
  },
  {
    name: "a value the law kept, on its way through where another it kept outlived its days",
    history: history(
      { a: "receipts", b: "books" },
      backUp,
      forget(),
      to(null, "receipts"),
      accept,
      to(null, "books"),
      to("census"),
      accept,
      wait(400),
      restore(),
    ),
  },
  {
    name: "a command scheduled for someone forgotten since a copy that holds nothing of them",
    history: {
      ...history({ a: "contact" }, backUp, wait(400), forget(), restore(), {
        do: "remind",
        who: "c-1",
        soon: true,
      }),
      reminding: "contact",
    },
  },
  {
    name: "a field split by code that newer code replaced before it did any work",
    history: {
      first: { a: "books", b: "books" },
      reminding: null,
      noting: null,
      steps: [
        { do: "deploy", changes: [to(null, "invoices", null)] },
        { do: "order", who: "c-2" },
        backUp,
        {
          do: "deploy",
          changes: [reshaped("split", 1, 3, null, "books", null), to(null, null, "offers")],
        },
        { do: "restore", nth: 1, changes: [] },
      ],
    },
  },
  KEPT_UNASKED,
  {
    name: "a value left whole with one that waits, which its database had moved alone",
    history: history(
      { a: "receipts", b: "receipts" },
      backUp,
      reshaped("rename", 2, 3, "archive", "contact", "contact"),
      restore(),
    ),
  },
];

describe.runIf(env("REPLAY") === undefined)("a value kept unasked", () => {
  const { history: unasked } = KEPT_UNASKED;
  const found = async (): Promise<Difference> => (await differs(unasked)) as Difference;
  const isKnown = async (by: Partial<Difference>, steps = unasked.steps): Promise<boolean> =>
    isKeptUnasked({ ...unasked, steps }, { ...(await found()), ...by });

  it("is known for what it is", async () => {
    expect(await isKnown({})).toBe(true);
    expect((await told(unasked))?.known).toBe("forgetting nothing of a value kept unasked");
  });

  it.each(["invoices", null] as const)(
    "is not where a forgetting of %s reached it",
    async (only) => {
      const [first, ...rest] = unasked.steps;
      expect(await isKnown({}, [first as CopyStep, forget(only), ...rest.slice(1)])).toBe(false);
    },
  );

  it("is not where a forgetting reached it on its way, by where the code marks it", async () => {
    const waiting = history(
      { a: "contact" },
      backUp,
      reshaped("split", 0, 0, "offers", "invoices"),
      forget("invoices"),
      restore(),
    );
    expect(await isKeptUnasked(waiting, unlike(4, "Ordered b: the a in contact"))).toBe(false);
  });

  const unlike = (step: number, held: string): Difference => ({
    step,
    who: "c-1",
    why: "",
    database: [`${held}, kept`],
    copy: [held],
  });

  it("is not where nothing tells whether a forgetting reached it, as of a field yet to mark", async () => {
    const unmarked = history(
      { a: null, b: "invoices" },
      backUp,
      forget("invoices"),
      to("invoices"),
      restore(),
    );
    expect(await isKeptUnasked(unmarked, unlike(4, "Ordered a: the a in invoices"))).toBe(false);
  });

  it("is not where a forgetting reached what two fields were before they joined", async () => {
    const joined = history(
      { a: "invoices", b: "invoices" },
      backUp,
      forget("invoices"),
      { reshape: { kind: "join", field: 0, other: 0 } },
      restore(),
    );
    const held = "Ordered a: the a, the b in invoices";
    expect(await isKeptUnasked(joined, unlike(4, held))).toBe(false);
  });

  it("is not where a forgetting reached it only once the operator had accepted its move", async () => {
    const accepting = history(
      { a: "invoices" },
      backUp,
      to("receipts"),
      restore(),
      to("contact"),
      forget("receipts"),
      to("receipts"),
    );
    const difference = unlike(6, "Ordered a: the a in receipts");
    expect(await isKeptUnasked(accepting, difference, ["accepting at once"])).toBe(false);
  });

  it("is not where the copy loses it, shows more or holds it elsewhere", async () => {
    const { copy, database } = await found();
    const [one = "", ...others] = copy.filter((held) => !database.includes(held));
    const same = copy.filter((held) => held !== one);
    expect(others).toEqual([]);
    expect(await isKnown({ copy: same })).toBe(false);
    expect(await isKnown({ copy: [...copy, "Ordered c: the c in contact"] })).toBe(false);
    expect(await isKnown({ copy: [...same, one.replace("invoices", "contact")] })).toBe(false);
  });

  it("is not where it is the copy that keeps it", async () => {
    const { copy, database } = await found();
    expect(await isKnown({ copy: database, database: copy })).toBe(false);
  });
});

describe.runIf(env("REPLAY") === undefined)("a defect known", () => {
  it.fails.each(DEFECTS)("$name", async ({ history: pinned }) => {
    expect((await differs(pinned))?.why).toBeUndefined();
  });
});

describe.runIf(env("REPLAY") !== undefined)("a history replayed", () => {
  it("leaves in a copy restored what its database holds", async () => {
    const found = await told(JSON.parse(env("REPLAY") ?? "") as History);
    if (found !== null) throw new Error(`${found.known ?? "new"}\n${found.why}`);
  });
});
