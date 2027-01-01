import { createNodeSqliteAdapter } from "../../../adapter/sqlite/node-sqlite.ts";
import { memory } from "../../../memory/index.ts";
import { createTestKeys } from "../../../testing/index.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "../backfill.ts";
import {
  type Category,
  cleanups,
  DAY,
  deployment,
  type Held,
  runningClock,
  type Shape,
  type Upcast,
} from "../moves.test-support.ts";
import { type Copy, copyOf, MOMENT_MS, restoredFrom } from "./world.ts";

// One history played twice, on a database that is never restored and on one that is: a copy has to
// hold what its database does. Nothing here says what that is, so it reaches what `model.ts` has no
// word for: several fields, renamed, exchanged, joined or split as they move, a scheduled command
// and a process that hold a value too, and one copy restored after another.

const CUSTOMERS = ["c-1", "c-2"] as const;
type Customer = (typeof CUSTOMERS)[number];

const NAMES = ["a", "b", "c", "d", "e"] as const;

/**
 * How a deploy reads the orders of the code before it. `field` and `other` count, round, the fields
 * of that code, and `other` the names free for a new one. `same` changes something of no field here.
 */
export interface Reshape {
  readonly kind: "rename" | "split" | "exchange" | "join" | "same";
  readonly field: number;
  readonly other: number;
}

/**
 * What a deploy declares unlike the one before it. `as` and `exempt` last until the next.
 */
export interface Change {
  readonly reshape?: Reshape;
  // Where each field goes, in the order of the code, `null` where it is.
  readonly fields?: readonly (Category | null)[];
  // Where the address of the command goes, and that of the process.
  readonly reminding?: Category;
  readonly noting?: Category;
  // A category with what another declares, and one the law keeps through a forgetting.
  readonly as?: readonly [Category, Category];
  readonly exempt?: Category;
}

export type CopyStep =
  | { readonly do: "order"; readonly who: Customer }
  // A command that fails in a second, and leaves a dead letter, or that waits for years.
  | { readonly do: "remind"; readonly who: Customer; readonly soon: boolean }
  | {
      readonly do: "forget";
      readonly who: Customer;
      readonly only: Category | null;
      readonly objection: boolean;
    }
  | { readonly do: "accept" }
  | { readonly do: "wait"; readonly days: number }
  // Each replaced by the next before it does any work.
  | { readonly do: "deploy"; readonly changes: readonly Change[] }
  | { readonly do: "backUp" }
  // Of the copies taken, the `nth`, round, started under the first of the changes, or the same code.
  | { readonly do: "restore"; readonly nth: number; readonly changes: readonly Change[] };

export interface History {
  // `null` for a field not marked yet, which a deploy may mark.
  readonly first: Readonly<Record<string, Category | null>>;
  // `null` for an app without that command, or that process.
  readonly reminding: Category | null;
  readonly noting: Category | null;
  readonly steps: readonly CopyStep[];
}

type Fields = Readonly<Record<string, Category | null>>;

interface Code extends Pick<History, "reminding" | "noting"> {
  readonly fields: Fields;
  readonly upcasts: readonly Upcast[];
  readonly as?: readonly [Category, Category] | undefined;
  readonly exempt?: Category | undefined;
}

const shapeOf = ({ fields, upcasts, reminding, noting, as, exempt }: Code): Shape => ({
  fields,
  ...(upcasts.length > 0 && { upcast: upcasts }),
  ...(reminding && { reminding }),
  // Longer than any history, as its end is an event, which counts as activity of the customer.
  ...(noting && { noting, notingFor: "36500d" }),
  ...(as && { as: { [as[0]]: as[1] } }),
  ...(exempt && { exempt }),
});

const without = (held: Held, gone: string): Held =>
  Object.fromEntries(Object.entries(held).filter(([name]) => name !== gone));

const joined = (one: unknown, other: unknown): string | null =>
  one == null || other == null ? null : `${one}, ${other}`;

// `null` where the code has no other field, or no name free, for it.
const upcastOf = (fields: Fields, { kind, field, other }: Reshape): Upcast | null => {
  if (kind === "same") return (held) => ({ ...held });
  const names = Object.keys(fields);
  const one = names[field % names.length] as string;
  const rest = names.filter((name) => name !== one);
  const free = NAMES.filter((name) => !(name in fields));
  const others = kind === "rename" || kind === "split" ? free : rest;
  const two = others[other % others.length];
  if (two === undefined) return null;
  switch (kind) {
    case "rename":
      return (held) => ({ ...without(held, one), [two]: held[one] });
    case "split":
      return (held) => ({ ...held, [two]: held[one] });
    case "exchange":
      return (held) => ({ ...held, [one]: held[two], [two]: held[one] });
    case "join":
      return (held) => ({ ...without(held, two), [one]: joined(held[one], held[two]) });
  }
};

const changed = (code: Code, change: Change): Code => {
  const upcast = change.reshape === undefined ? null : upcastOf(code.fields, change.reshape);
  // Each field starts where what it is made of was, one of two joined where the first was.
  const reshaped =
    upcast === null
      ? code.fields
      : change.reshape?.kind === "join"
        ? Object.fromEntries(
            Object.keys(upcast(code.fields)).map((name) => [name, code.fields[name]]),
          )
        : upcast(code.fields);
  return {
    fields: Object.fromEntries(
      Object.entries(reshaped).map(([name, category], at) => [
        name,
        change.fields?.[at] ?? (category as Category | null),
      ]),
    ),
    upcasts: upcast === null ? code.upcasts : [...code.upcasts, upcast],
    reminding: code.reminding && (change.reminding ?? code.reminding),
    noting: code.noting && (change.noting ?? code.noting),
    as: change.as,
    exempt: change.exempt,
  };
};

/**
 * The history without what gives a field a name that another had, `null` where nothing does.
 */
export const givingNoNameTwice = (history: History): History | null => {
  let code: Code = { ...history, fields: history.first, upcasts: [] };
  const had = new Set(Object.keys(history.first));
  let given = false;
  const steps = history.steps.map((step) => {
    if (!("changes" in step)) return step;
    const changes = step.changes.map((change) => {
      const { reshape, ...rest } = change;
      const next = changed(code, change);
      const added = Object.keys(next.fields).filter((name) => !(name in code.fields));
      const again = reshape?.kind === "exchange" || added.some((name) => had.has(name));
      const left = again ? rest : change;
      given ||= again;
      code = again ? changed(code, rest) : next;
      for (const name of added) had.add(name);
      return left;
    });
    return { ...step, changes };
  });
  return given ? { ...history, steps } : null;
};

/**
 * The copy each restore puts back, by the places of both in the history, and the steps undone.
 */
export const undoneBy = (steps: readonly CopyStep[]) => {
  const taken: number[] = [];
  const copies = new Map<number, number>();
  const undone = new Set<number>();
  for (const [at, step] of steps.entries()) {
    if (step.do === "backUp") taken.push(at);
    if (step.do !== "restore" || taken.length === 0) continue;
    const from = taken[step.nth % taken.length] as number;
    copies.set(at, from);
    for (let each = from; each < at; each += 1) undone.add(each);
  }
  return { copies, undone };
};

type Deployed = Awaited<ReturnType<ReturnType<typeof deployment>>>;

interface ExportedRecord {
  readonly type: string;
  readonly data: Held;
  readonly categories: Readonly<Record<string, string>>;
  readonly restricted: readonly string[];
}

// Every value the export reads of the customer, with the category it is in.
const holdsOf = async ({ app }: Deployed, who: Customer): Promise<readonly string[]> => {
  const { events, scheduledCommands, deadLetters } = (await app.exportPersonalData(
    who,
  )) as unknown as Readonly<Record<string, readonly ExportedRecord[]>>;
  const held = [events, scheduledCommands, deadLetters].flatMap((records = []) =>
    records.flatMap(({ type, data, categories, restricted }) =>
      Object.entries(data)
        .filter(([field, value]) => field in categories && value != null)
        .map(([field, value]) => {
          const kept = restricted.includes(field) ? ", kept" : "";
          return `${type ?? "dead letter"} ${field}: ${value} in ${categories[field]}${kept}`;
        }),
    ),
  );
  return [...new Set(held)].sort();
};

/**
 * What an operator may do once a copy is restored: start it first on the code its database ran, and
 * go on once its worker has caught up; or accept at once what waits.
 */
export type Remedy = "catching up first" | "accepting at once";

export interface PlayArgs {
  readonly history: History;
  readonly restores: boolean;
  readonly remedies?: readonly Remedy[];
}

interface Seen {
  readonly step: number;
  readonly holds: Readonly<Record<Customer, readonly string[]>>;
  // The changes that wait for the operator, said and not compared.
  readonly asks: readonly string[];
}

const MAX_ROUNDS = 50;

/**
 * Plays the history, and says after each step since the first restore what is held of each customer.
 * Whoever orders between a copy and its restore is a customer of their own, not compared: a restore
 * undoes that, and the copy cannot know of who came back.
 */
export const play = async ({
  history,
  restores,
  remedies = [],
}: PlayArgs): Promise<readonly Seen[]> => {
  const clock = runningClock();
  const deploy = deployment(memory(), clock, createTestKeys());
  const { copies, undone } = undoneBy(history.steps);
  let { adapter, db } = createNodeSqliteAdapter();
  const opened = [db];
  const taken = new Map<number, Copy>();
  const seen: Seen[] = [];
  let code: Code = { ...history, fields: history.first, upcasts: [] };
  let app = await deploy(adapter, shapeOf(code));

  const idle = async (): Promise<void> => {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      await app.app.runUntilIdle();
      const due = (await app.app.nextDueAt())?.getTime() ?? Number.POSITIVE_INFINITY;
      const wait = due - clock.now().getTime();
      if (wait > MOMENT_MS) return;
      clock.advance(Math.max(wait, 0) + 1);
    }
  };
  // Twice, as the worker leaves something for its next look at what others wrote.
  const run = async (): Promise<void> => {
    await idle();
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await idle();
  };
  const start = async (by: Code): Promise<void> => {
    await app.app.stop();
    code = by;
    app = await deploy(adapter, shapeOf(code));
  };

  try {
    for (const [at, step] of history.steps.entries()) {
      switch (step.do) {
        case "order":
          await app.order(undone.has(at) ? `late-${at}` : step.who);
          break;
        case "remind": {
          if (code.reminding === null) break;
          const { remind } = app.app.commands as unknown as Readonly<
            Record<string, (payload: object, options: object) => Promise<unknown>>
          >;
          await remind?.(
            { customerId: undone.has(at) ? `late-${at}` : step.who, address: "the reminded" },
            { delay: step.soon ? "1s" : "9000d" },
          );
          break;
        }
        case "forget":
          await app.app.forget(step.who, {
            ...(step.only !== null && { categories: [step.only] as never }),
            ...(step.objection && { objection: true }),
          });
          break;
        case "accept":
          await app.app.acceptPersonalDataChanges();
          break;
        case "wait":
          clock.advance(step.days * DAY);
          break;
        case "deploy":
          for (const change of step.changes) await start(changed(code, change));
          break;
        case "backUp":
          taken.set(at, copyOf(db));
          break;
        case "restore": {
          const copy = taken.get(copies.get(at) ?? -1);
          if (copy === undefined) break;
          await app.app.stop();
          if (restores) {
            ({ adapter, db } = restoredFrom(copy));
            opened.push(db);
          }
          const caughtUp = remedies.includes("catching up first");
          if (caughtUp || step.changes.length === 0) await start(code);
          if (caughtUp) await run();
          for (const change of step.changes) await start(changed(code, change));
          if (remedies.includes("accepting at once")) {
            await app.app.acceptPersonalDataChanges();
          }
          break;
        }
      }
      await run();
      if (![...copies.keys()].some((restore) => restore <= at)) continue;
      seen.push({
        step: at,
        holds: { "c-1": await holdsOf(app, "c-1"), "c-2": await holdsOf(app, "c-2") },
        asks: await app.asked(),
      });
    }
  } finally {
    await app.app.stop();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    for (const each of opened) each.close();
  }
  return seen;
};

export interface Difference {
  // The step it is seen after, and of whom.
  readonly step: number;
  readonly who: Customer;
  readonly database: readonly string[];
  readonly copy: readonly string[];
  readonly why: string;
}

/**
 * Everywhere the copy holds other than its database, the first first.
 */
export const differences = async (
  history: History,
  remedies: readonly Remedy[] = [],
): Promise<readonly Difference[]> => {
  const databases = await play({ history, restores: false, remedies });
  const copies = await play({ history, restores: true, remedies });
  return databases.flatMap((one, at) => {
    const other = copies[at] as Seen;
    return CUSTOMERS.flatMap((who): readonly Difference[] => {
      const [database, copy] = [one.holds[who], other.holds[who]];
      if (database.join() === copy.join()) return [];
      const said = (held: readonly string[], asks: readonly string[]) =>
        `holds of ${who} ${held.join("; ") || "nothing"}, and asks ${asks.join(", ") || "nothing"}`;
      const why = [
        `after step ${one.step + 1}, ${JSON.stringify(history.steps[one.step])}:`,
        `the database ${said(database, one.asks)}`,
        `the copy ${said(copy, other.asks)}`,
      ].join("\n");
      return [{ step: one.step, who, database, copy, why }];
    });
  });
};

/**
 * Where the copy first holds other than its database, `null` for nowhere.
 */
export const differs = async (
  history: History,
  remedies: readonly Remedy[] = [],
): Promise<Difference | null> => (await differences(history, remedies))[0] ?? null;

const KEPT = ", kept";
const placed = (held: string): string => (held.endsWith(KEPT) ? held.slice(0, -KEPT.length) : held);
const named = (held: string): string => held.slice(0, held.lastIndexOf(" in "));
const fieldOf = (held: string): string => named(held).split(": ")[0]?.split(" ").at(-1) ?? "";
const textOf = (held: string): string => named(held).slice(named(held).indexOf(": ") + 2);

/**
 * Whether all that sets the two apart is a value both hold in the same place, which the database has
 * as kept past a forgetting and the copy in force, and no forgetting reached: known and not fixed, it
 * loses and shows nothing. The database alone says where a value was at each forgetting.
 */
export const isKeptUnasked = async (
  { steps, ...rest }: History,
  { step, who, database, copy }: Difference,
  remedies: readonly Remedy[] = [],
): Promise<boolean> => {
  const [mine, theirs] = [new Set(database), new Set(copy)];
  const kept = database.filter((held) => !theirs.has(held));
  const inForce = copy.filter((held) => !mine.has(held));
  if (
    kept.length !== inForce.length ||
    !kept.every((held) => held.endsWith(KEPT) && inForce.includes(placed(held)))
  ) {
    return false;
  }
  let code: Code = { ...rest, fields: rest.first, upcasts: [] };
  for (const [at, one] of steps.slice(0, step + 1).entries()) {
    if ("changes" in one) code = one.changes.reduce(changed, code);
    if (one.do !== "forget" || one.who !== who) continue;
    const before = steps.slice(0, at);
    const nth = before.filter(({ do: what }) => what === "backUp").length;
    const isSeen = undoneBy(before).copies.size > 0;
    // What is held is seen since the first restore alone: without one yet, it starts again as it was.
    const seen = await play({
      history: {
        ...rest,
        steps: isSeen ? before : [...before, { do: "backUp" }, { do: "restore", nth, changes: [] }],
      },
      restores: false,
      remedies: isSeen ? remedies : [],
    });
    // A forgetting reaches too what waits to move to where the code marks it.
    const marks = [
      ...Object.entries(code.fields),
      ["address", code.reminding] as const,
      ["address", code.noting] as const,
    ];
    const marked = marks.flatMap(([field, category]) => (category === one.only ? [field] : []));
    const held = seen.at(-1)?.holds[who] ?? [];
    const reached = held.filter(
      (each) =>
        one.only === null ||
        placed(each).endsWith(` in ${one.only}`) ||
        marked.includes(fieldOf(each)),
    );
    // Once the code gives its fields other names, any that held the same may have been it, or a part
    // of it where two were joined.
    const renames = steps
      .slice(at, step + 1)
      .some((since) => "changes" in since && since.changes.some(({ reshape }) => reshape));
    const isOf = (value: string, each: string): boolean =>
      renames ? textOf(value).includes(textOf(each)) : named(value) === named(each);
    if (reached.some((each) => kept.some((value) => isOf(value, each)))) return false;
    // What the code marks nowhere yet is not among what is held, and a forgetting may reach it later.
    if (Object.values(code.fields).includes(null)) return false;
  }
  return true;
};
