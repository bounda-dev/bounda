import { createNodeSqliteAdapter } from "../../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../../memory/index.ts";
import { createTestKeys } from "../../../testing/index.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "../backfill.ts";
import { type Category, DAY, deployment, type Held, runningClock } from "../moves.test-support.ts";

// A field split in two ends as two fields would that were stored apart from the first. One history is
// played both ways and read through the export after each step, and `unlike` says where they part,
// but for what the docs promise of a field split:
//
// - while the first half waits for its operator the event keeps the whole value, so until then a half
//   may be elsewhere, outlive its own end, or be read in force as long as the other is;
// - a forgetting that names the category the new half is marked in reaches it, though it waits, and
//   so does one of the first category that no law keeps, which the new half outlives in its own;
// - a half that never left the first category goes once neither that one nor its own keeps it.

const HALVES = ["a", "b"] as const;
type Half = (typeof HALVES)[number];

export type HalfStep =
  | { readonly do: "deploy"; readonly fields: readonly [a: Category, b: Category] }
  // The person as a whole when it names no category.
  | { readonly do: "forget"; readonly only: Category | null; readonly objection: boolean }
  | { readonly do: "wait"; readonly days: number }
  | { readonly do: "accept" };

// The field `a`, in a category from the first, and `b`, which the first deploy splits it into.
export interface HalfHistory {
  readonly first: Category;
  readonly steps: readonly HalfStep[];
}

// How the two are held: one value until the split, or two from the first. Of two, one deploy moves
// `b` to where it is marked at once, as a new field asks nobody; or, `straight`, the first leaves it
// where it was and the second moves it from there.
type Storing = "split" | "apart" | "straight";

interface Reading {
  readonly category: string;
  readonly kept: boolean;
}

export interface Sight extends Readonly<Record<Half, Reading | null>> {
  readonly waits: boolean;
}

const DAYS: Readonly<Record<Category, number>> = {
  offers: 7,
  contact: 30,
  receipts: 365,
  invoices: 2190,
  books: 2190,
  census: 2190,
  archive: 3650,
};

const byLaw = (category: Category): boolean =>
  ["receipts", "invoices", "books", "archive"].includes(category);

const LONGEST_PAUSE_MS = 5 * 60_000;

const isDeploy = (step: HalfStep): step is Extract<HalfStep, { do: "deploy" }> =>
  step.do === "deploy";

const play = async ({ first, steps }: HalfHistory, held: Storing): Promise<readonly Sight[]> => {
  const clock = runningClock();
  const deploy = deployment(memory(), clock, createTestKeys());
  const { adapter, db } = createNodeSqliteAdapter();
  const shapeOf = (a: Category, b: Category) => ({
    fields: { a, b },
    ...(held === "split" && { upcast: (payload: Held) => ({ ...payload, b: payload.a }) }),
  });
  let live = await deploy(
    adapter,
    held === "split" ? { fields: { a: first } } : shapeOf(first, first),
  );
  const settle = async (): Promise<void> => {
    await live.app.runUntilIdle();
    for (;;) {
      const due = (await live.app.nextDueAt())?.getTime() ?? Number.POSITIVE_INFINITY;
      const pause = due - clock.now().getTime();
      if (pause > LONGEST_PAUSE_MS) return;
      clock.advance(Math.max(pause, 0) + 1);
      await live.app.runUntilIdle();
    }
  };
  const work = async (): Promise<void> => {
    await settle();
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await settle();
  };
  const waiting = async (): Promise<readonly string[]> =>
    (await live.app.personalDataChanges()).flatMap(({ moved }) =>
      (moved?.fields ?? []).map((field) => field.slice(-1)),
    );
  const sight = async (): Promise<Sight> => {
    const { events } = await live.app.exportPersonalData("c-1");
    const event = events.find(({ type }) => type === "Ordered");
    const data = event?.data as Held | undefined;
    const readingOf = (half: Half): Reading | null =>
      data?.[half] == null
        ? null
        : {
            category: event?.categories[half] ?? "default",
            kept: event?.restricted.includes(half) === true,
          };
    return { a: readingOf("a"), b: readingOf("b"), waits: (await waiting()).length > 0 };
  };
  const sights: Sight[] = [];
  let [deploys, firstWaits] = [0, false];
  try {
    await live.order();
    await work();
    for (const step of steps) {
      if (step.do === "deploy") {
        const [a, b] = step.fields;
        await live.app.stop();
        live = await deploy(adapter, shapeOf(a, held === "straight" && deploys === 0 ? first : b));
        deploys += 1;
        // The new half asks nobody, though its move waits with that of the first.
        const asked = held === "split" ? [] : await waiting();
        const isNew = deploys === 1 || (firstWaits && (await sight()).a !== null);
        if (isNew && asked.length > 0 && !asked.includes("a")) {
          await live.app.acceptPersonalDataChanges();
        }
      }
      if (step.do === "forget") {
        await live.app.forget("c-1", {
          ...(step.only !== null && { categories: [step.only as never] }),
          ...(step.objection && { objection: true }),
        });
      }
      if (step.do === "wait") clock.advance(step.days * DAY);
      if (step.do === "accept") await live.app.acceptPersonalDataChanges();
      await work();
      if (step.do === "deploy" || step.do === "accept")
        firstWaits = (await waiting()).includes("a");
      if (deploys > 0) sights.push(await sight());
    }
  } finally {
    await live.app.stop();
    db.close();
  }
  return sights;
};

const said = (reading: Reading | null): string =>
  reading === null ? "gone" : `in ${reading.category}, ${reading.kept ? "kept" : "in force"}`;

interface Parted {
  readonly at: number;
  readonly why: string;
  // Whether it is what is known and not fixed: a value nobody forgot ends as kept, not in force, once
  // the one it was stored with was kept in the category it goes through.
  readonly known: boolean;
}

// Where the two part first, each read after every step since the split.
export const parting = (
  { first, steps }: HalfHistory,
  split: readonly Sight[],
  apart: readonly Sight[],
): Parted | null => {
  let [marked, days, at]: [Record<Half, Category>, number, number] = [
    { a: first, b: first },
    0,
    -1,
  ];
  const named = new Set<Half>();
  const forgotten = new Set<Category>();
  let whole = false;
  let outlives = false;
  const keepsNothing = (category: Category): boolean =>
    days > DAYS[category] || ((whole || forgotten.has(category)) && !byLaw(category));
  for (const [index, step] of steps.entries()) {
    if (isDeploy(step)) marked = { a: step.fields[0], b: step.fields[1] };
    if (step.do === "wait") days += step.days;
    if (step.do === "forget") {
      const since = steps.slice(0, index).some(isDeploy);
      whole ||= step.only === null;
      if (step.only !== null) forgotten.add(step.only);
      if (since && step.only === marked.b) named.add("b");
      if (since && step.only === first && !byLaw(first)) outlives = true;
    }
    if (!steps.slice(0, index + 1).some(isDeploy)) continue;
    at += 1;
    const [ours, theirs] = [split[at] as Sight, apart[at] as Sight];
    for (const half of HALVES) {
      const [one, other] = [ours[half], theirs[half]];
      if (said(one) === said(other)) continue;
      const beside = theirs[half === "a" ? "b" : "a"];
      const why = `after step ${index + 1}, ${half} is ${said(one)}; stored apart, ${said(other)}`;
      const differs: Parted = { at, why, known: false };
      if (one === null) {
        if (named.has(half)) continue;
        if (theirs.waits && keepsNothing(first) && keepsNothing(marked[half])) continue;
        return differs;
      }
      if (ours.waits) {
        if (!one.kept && other?.kept === true && beside?.kept !== false) return differs;
        continue;
      }
      if (other === null) {
        if (half === "b" && outlives) return null;
        return differs;
      }
      if (one.kept === other.kept) return differs;
      if (!one.kept) return differs;
      if (named.has(half)) continue;
      return { ...differs, known: whole || forgotten.size > 0 };
    }
  }
  return null;
};

export const unlike = async (history: HalfHistory): Promise<Omit<Parted, "at"> | null> => {
  const [split, apart] = [await play(history, "split"), await play(history, "apart")];
  const parted = parting(history, split, apart);
  const [one, two] = history.steps.flatMap((step, at) => (isDeploy(step) ? [at] : []));
  if (parted === null || one === undefined || two === undefined || parted.at < two - one) {
    return parted;
  }
  // From the second deploy on, one that had yet to leave goes straight to where that one marks it.
  return parting(history, split, await play(history, "straight")) === null ? null : parted;
};

const TABLED = ["invoices", "receipts", "contact", "offers"] as const satisfies readonly Category[];

const LATER: readonly HalfStep[] = [40, 400, 2600].map((days) => ({ do: "wait", days }));

/**
 * Every history of a split, a second deploy, a forgetting, some days and an acceptance, in each
 * order, over two categories the law keeps and two it does not: some 66,000.
 */
export const everyHistory = (): readonly HalfHistory[] => {
  const forgettings: readonly (readonly HalfStep[])[] = [
    [],
    [{ do: "forget", only: null, objection: false }],
    [{ do: "forget", only: null, objection: true }],
    ...TABLED.map((only): HalfStep[] => [{ do: "forget", only, objection: false }]),
  ];
  const waits: readonly (readonly HalfStep[])[] = [
    [],
    ...[40, 400].map((days): HalfStep[] => [{ do: "wait", days }]),
  ];
  const accept: HalfStep = { do: "accept" };
  const deploying = (a: Category, b: Category): HalfStep => ({ do: "deploy", fields: [a, b] });
  const nextAfter = (
    first: Category,
    a: Category,
    b: Category,
  ): readonly (readonly HalfStep[])[] => {
    const pairs = new Map<string, HalfStep>();
    for (const other of TABLED) {
      for (const [x, y] of [
        [other, b],
        [a, other],
      ] as const) {
        if (x !== a || y !== b) pairs.set(`${x} ${y}`, deploying(x, y));
      }
    }
    pairs.set(`${first} ${first}`, deploying(first, first));
    return [[], ...[...pairs.values()].map((step) => [step])];
  };
  const histories: HalfHistory[] = [];
  for (const first of TABLED)
    for (const a of TABLED)
      for (const b of TABLED) {
        if (a === first && b === first) continue;
        const split = deploying(a, b);
        for (const next of nextAfter(first, a, b))
          for (const forget of forgettings)
            for (const wait of waits) {
              const orders: readonly (readonly HalfStep[])[] = [
                [split, ...forget, ...wait, ...next],
                [split, accept, ...forget, ...wait, ...next],
                ...(forget.length === 0 ? [] : [[...forget, split, ...wait, ...next]]),
                ...(forget.length === 0 || next.length === 0
                  ? []
                  : [
                      [split, ...wait, ...next, ...forget],
                      [split, accept, ...wait, ...next, ...forget],
                    ]),
              ];
              for (const order of orders) {
                histories.push({ first, steps: [...order, ...LATER] });
                if (order[1] !== accept) {
                  histories.push({ first, steps: [...order, accept, ...LATER] });
                }
              }
            }
      }
  return histories;
};
