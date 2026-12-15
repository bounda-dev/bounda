import { codePointOrder } from "../../adapter/sql/order.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Upcast, UpcastContext } from "../../modules/upcast.ts";
import { fieldCategory, type PersonalMarks } from "../personal-data/marks.ts";
import { PROCESS_STATE_EVENTS, processAggregateType } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { everyAggregate, everyProcessState } from "./build-aggregates.ts";
import type { AggregateRuntime, AggregatesRuntime, EventRuntime, ShapeRuntime } from "./runtime.ts";

// The field of the probed payload each value of a probe came from, whatever was read or called on
// it since.
const origins = new WeakMap<object, string>();

const EMPTY_ITERATOR = (): Iterator<never> => ({ next: () => ({ done: true, value: undefined }) });

// The reads and calls of probes one run may make, far past what any upcast makes of a value.
export const PROBE_BUDGET = 10_000;

// What the run under way has left of `PROBE_BUDGET`; `null` outside a run, where nothing counts.
let left: number | null = null;

const spend = (): void => {
  if (left === null) return;
  left -= 1;
  if (left < 0) throw new RangeError("A probe was read more than any upcast reads a value");
};

export interface ProbingFunction {
  <Result>(run: () => Result): Result;
}

// `run`, every read and call of a probe in it counted: past the budget each throws, so a run that
// never ends on a probe, as a loop on what it reads of one does, ends as one that throws.
export const probing: ProbingFunction = (run) => {
  const outer = left;
  left = PROBE_BUDGET;
  try {
    return run();
  } finally {
    left = outer;
  }
};

export interface ProbeValueFunction {
  (origin: string): unknown;
}

// A value that takes any read, call or conversion and gives another such value, so the upcasts run
// over it as over any value the field could hold, as far as `probing` lets them, and `probedFrom`
// tells `origin` of each. Never a thenable, so awaiting a shape that holds one settles.
export const probeValue: ProbeValueFunction = (origin) => {
  const tolerant: object = new Proxy(function probe() {}, {
    get: (_target, property) => {
      spend();
      if (property === Symbol.toPrimitive) {
        return (hint: string) => (hint === "number" ? 0 : "0");
      }
      if (property === Symbol.iterator) return EMPTY_ITERATOR;
      if (typeof property === "symbol" || property === "then") return undefined;
      return probeValue(origin);
    },
    apply: () => {
      spend();
      return probeValue(origin);
    },
  });
  origins.set(tolerant, origin);
  return tolerant;
};

export interface ProbedFromFunction {
  (value: unknown): string | null;
}

// The field of the probed payload a value of a probe's shape came from, as it is or as what was
// read or called on it; `null` for any other value, a primitive made of one included.
export const probedFrom: ProbedFromFunction = (value) => origins.get(value as object) ?? null;

// Unlike the values it holds, the payload is a plain object to what its prototype gives, as
// `toString`. Each other field read goes to `strays`.
const payloadOf = (
  fields: readonly string[],
  nulled: ReadonlySet<string>,
  held: (field: string) => unknown,
  strays: Set<string>,
): object =>
  new Proxy(
    Object.fromEntries(fields.map((field) => [field, nulled.has(field) ? null : held(field)])),
    {
      get: (held, property, receiver) => {
        if (typeof property === "symbol" || property in held) {
          return Reflect.get(held, property, receiver);
        }
        strays.add(property);
        return probeValue(property);
      },
    },
  );

export interface ProbeUpcastsArgs {
  readonly upcasts: readonly Upcast<never, unknown>[];
  // The schema version the probed payload is stored in: the upcasts from index `from - 1` on run.
  readonly from: number;
  readonly context: UpcastContext;
  // The payload's own fields; any other it is read for gives a value too.
  readonly fields: readonly string[];
  // Those of `fields` that hold `null`, as forgetting or redacting them leaves them.
  readonly nulled: ReadonlySet<string>;
  // What each other of `fields` holds; a probe of it by default.
  readonly held?: (field: string) => unknown;
}

// What the upcasts made of the probe, with the fields they read that it does not hold, or the
// index of the one that threw.
export type UpcastProbe =
  | { readonly shape: unknown; readonly strays: ReadonlySet<string>; readonly threw?: never }
  | { readonly threw: number; readonly shape?: never; readonly strays?: never };

export interface ProbeUpcastsFunction {
  (args: ProbeUpcastsArgs): UpcastProbe;
}

// Runs the upcasts over a payload whose fields, but those `nulled`, hold what `held` gives, by
// default a value that takes any read, call or conversion. A probe that nulls a field against one
// that nulls nothing tells whether the upcasts read that field's `null`; `probedFrom` tells which
// field each value of the shape came from. A probe that throws with nothing nulled tells nothing.
export const probeUpcasts: ProbeUpcastsFunction = ({
  upcasts,
  from,
  context,
  fields,
  nulled,
  held = probeValue,
}) =>
  probing((): UpcastProbe => {
    const strays = new Set<string>();
    let shape: unknown = payloadOf(fields, nulled, held, strays);
    for (let step = from - 1; step < upcasts.length; step += 1) {
      try {
        shape = (upcasts[step] as (payload: unknown, context: UpcastContext) => unknown)(
          shape,
          context,
        );
      } catch {
        return { threw: step };
      }
    }
    return { shape, strays };
  });

interface Throw {
  readonly fields: readonly string[];
  // The index of the upcast that threw.
  readonly step: number;
}

interface NullRead extends Throw {
  // The name the probed events are stored under.
  readonly stored: string;
  readonly from: number;
}

export interface ProbeContextFunction {
  (stored: string, strays?: Set<string>): UpcastContext;
}

// The context a probe runs the upcasts of an event stored under the name `stored` in: what else it
// says holds for no event in particular. Each read of it goes to `strays`.
export const probeContext: ProbeContextFunction = (stored, strays) => {
  const stray = <Value>(name: string, value: Value): Value => {
    strays?.add(name);
    return value;
  };
  return Object.freeze({
    get type() {
      return stray("type", stored);
    },
    get aggregateId() {
      return stray("aggregateId", "");
    },
    get timestamp() {
      return stray("timestamp", "2000-01-01T00:00:00.000Z");
    },
    get version() {
      return stray("version", 1);
    },
  });
};

type Nulling = (nulled: readonly string[]) => number | undefined;

// Past this many fields that may hold a personal value, or past as many categories of them, the
// sets of them forgetting and redacting can leave `null` are too many to try each.
export const EVERY_UNION_UP_TO = 8;

// Fewest fields first, then in code-point order.
const fewestFirst = (a: readonly string[], b: readonly string[]): number =>
  a.length - b.length || codePointOrder(a.join("\0"), b.join("\0"));

// The fields of `units`, each once, in code-point order.
const unionOf = (units: readonly Iterable<string>[]): readonly string[] =>
  [...new Set(units.flatMap((unit) => [...unit]))].sort(codePointOrder);

// Every union of some of `units`.
const unionsOf = (units: readonly (readonly string[])[]): readonly (readonly string[])[] =>
  units.flatMap((unit, at) => [
    unit,
    ...unionsOf(units.slice(at + 1)).map((union) => unionOf([unit, union])),
  ]);

// The sets of the candidates a probe nulls, fewest first, as forgetting the person or some of
// their categories, or redacting some fields, leaves them: every one, or, past
// `EVERY_UNION_UP_TO` candidates, each alone, every union of whole categories and all of them.
const nullingsOf = (
  candidates: readonly string[],
  categories: readonly (readonly string[])[],
): readonly (readonly string[])[] => {
  const units =
    candidates.length <= EVERY_UNION_UP_TO ? candidates.map((field) => [field]) : categories;
  const sets = [
    ...candidates.map((field) => [field]),
    ...(units.length <= EVERY_UNION_UP_TO ? unionsOf(units) : units),
    candidates,
  ];
  return [...new Map(sets.map((set) => [JSON.stringify(set), set])).values()].sort(fewestFirst);
};

// What the probed fields hold, tried in turn until the upcasts read them: a probe, then, for an
// upcast that throws on one, as one that checks what it reads does, plain text, then a plain number.
const HELD: readonly ((field: string) => unknown)[] = [probeValue, () => "1", () => 1];

// Each set `nullingsOf` gives that the upcasts throw on and that holds none found before it, as
// the fewest of its fields they still throw on.
const throwsOf = (
  candidates: readonly string[],
  categories: readonly (readonly string[])[],
  threw: Nulling,
): readonly Throw[] => {
  const found: Throw[] = [];
  for (const nulled of nullingsOf(candidates, categories)) {
    if (found.some(({ fields }) => fields.every((field) => nulled.includes(field)))) continue;
    if (threw(nulled) === undefined) continue;
    let fields = nulled;
    for (const field of nulled) {
      const without = fields.filter((other) => other !== field);
      if (threw(without) !== undefined) fields = without;
    }
    found.push({ fields, step: threw(fields) as number });
  }
  return found;
};

// Every upcast that throws once fields of a probe read `null` but not before, each as the probes
// of the names the events may be stored under and the schema versions they may be stored in find
// it first: `candidatesAt` gives the fields probed in each.
const nullReadsIn = (
  upcasts: readonly Upcast<never, unknown>[],
  names: readonly string[],
  categories: readonly (readonly string[])[],
  candidatesAt: (from: number, context: UpcastContext) => readonly string[],
): readonly NullRead[] => {
  const found = new Map<string, NullRead>();
  for (const stored of names) {
    const context = probeContext(stored);
    for (let from = 1; from <= upcasts.length; from += 1) {
      const candidates = candidatesAt(from, context);
      const run = (held: (field: string) => unknown, nulled: ReadonlySet<string>) =>
        probeUpcasts({ upcasts, from, context, fields: candidates, nulled, held }).threw;
      const held = HELD.find((each) => run(each, new Set()) === undefined);
      if (held === undefined) continue;
      const threw: Nulling = (nulled) => run(held, new Set(nulled));
      for (const { fields, step } of throwsOf(candidates, categories, threw)) {
        const key = JSON.stringify([fields, step]);
        if (!found.has(key)) found.set(key, { stored, from, fields, step });
      }
    }
  }
  return [...found.values()];
};

// Adds to `origins` the field of the probed payload each value `value` holds came from, those of
// the records and arrays in it too, however deep, each value once, so a shape that holds itself
// ends.
const addOrigins = (value: unknown, origins: Set<string>, seen: Set<unknown>): void => {
  if (seen.has(value)) return;
  seen.add(value);
  const origin = probedFrom(value);
  if (origin !== null) origins.add(origin);
  else if (isRecord(value) || Array.isArray(value)) {
    for (const each of Object.values(value)) addOrigins(each, origins, seen);
  }
};

// The fields of a state stored in version `from` that may hold a personal value: those `marked`,
// and those the probe tells the upcasts carry into one its state marks `now`, as a renamed field no
// set the store recorded may name.
const stateCandidatesAt = (
  upcasts: readonly Upcast<never, unknown>[],
  now: PersonalMarks | null,
  marked: readonly string[],
  from: number,
  context: UpcastContext,
): readonly string[] => {
  const origins = new Set(marked);
  if (now !== null) {
    const { fields } = now;
    const { shape } = probeUpcasts({ upcasts, from, context, fields, nulled: new Set() });
    const seen = new Set<unknown>();
    if (isRecord(shape)) for (const field of fields) addOrigins(shape[field], origins, seen);
  }
  return unionOf([origins]);
};

interface Marked {
  readonly fields: readonly string[];
  // The fields of each category.
  readonly categories: readonly (readonly string[])[];
}

// What `sets` mark, each list of fields in code-point order.
const markedBy = (sets: readonly (PersonalMarks | null)[]): Marked => {
  const byCategory = new Map<string, Set<string>>();
  for (const set of sets) {
    if (set === null) continue;
    for (const field of set.fields) {
      const category = fieldCategory(set, field);
      byCategory.set(category, (byCategory.get(category) ?? new Set()).add(field));
    }
  }
  const categories = [...byCategory.values()].map((fields) => unionOf([fields]));
  return { fields: unionOf(categories), categories };
};

// By the runtime of what was probed, which a start builds once, and what was marked of it.
const probed = new WeakMap<ShapeRuntime, Map<string, readonly NullRead[]>>();

const memoized = (
  shape: ShapeRuntime,
  key: string,
  reads: () => readonly NullRead[],
): readonly NullRead[] => {
  const byFields = probed.get(shape) ?? new Map<string, readonly NullRead[]>();
  probed.set(shape, byFields);
  const known = byFields.get(key);
  if (known !== undefined) return known;
  const found = reads();
  byFields.set(key, found);
  return found;
};

const eventNullReads = (
  aggregate: AggregateRuntime,
  event: EventRuntime,
  marked: Marked,
): readonly NullRead[] =>
  memoized(event, JSON.stringify(marked), () =>
    nullReadsIn(
      event.upcasts,
      [...aggregate.lineage.entries()]
        .filter(([, lineage]) => lineage.type === event.type)
        .map(([name]) => name)
        .sort(codePointOrder),
      marked.categories,
      () => marked.fields,
    ),
  );

// A state's upcasts are told the lifecycle event that carries it.
const STATE_NAMES = [...PROCESS_STATE_EVENTS].sort(codePointOrder);

const stateNullReads = (state: ShapeRuntime, marked: Marked): readonly NullRead[] =>
  memoized(state, JSON.stringify(marked), () =>
    nullReadsIn(state.upcasts, STATE_NAMES, marked.categories, (from, context) =>
      stateCandidatesAt(state.upcasts, state.personal, marked.fields, from, context),
    ),
  );

const fieldsText = ({ fields }: NullRead): string =>
  `${fields.map((field) => `"${field}"`).join(", ")} ${fields.length > 1 ? "are" : "is"} null`;

const problemOf = (aggregate: string, type: string, read: NullRead): string => {
  const stored = read.stored === type ? "" : ` as ${read.stored}`;
  return `${aggregate}.${type}: its upcaster from version ${read.step + 1} throws when ${fieldsText(read)} in an event stored in version ${read.from}${stored}`;
};

const stateProblemOf = (process: string, read: NullRead): string =>
  `the state of the process ${process}: its upcaster from version ${read.step + 1} throws when ${fieldsText(read)} in a state stored in version ${read.from}`;

export interface CheckNullReadsArgs {
  // With the marks the store recorded.
  readonly aggregates: AggregatesRuntime;
}

export interface CheckNullReadsFunction {
  (args: CheckNullReadsArgs): void;
}

// Refuses an event type whose upcasts read any value of a field marked personal, by its module or
// by a set the store recorded for its lineage, but throw once it is `null`, with the others that
// forgetting or redacting can leave `null` with it: every event they read would fail once
// forgotten. So too a process's state, whose upcasts read the fields it marks, or a set the store
// recorded for it marks, and those they carry into the fields it marks.
export const checkNullReads: CheckNullReadsFunction = ({ aggregates }) => {
  const sorted = [...everyAggregate(aggregates)].sort((a, b) => codePointOrder(a.name, b.name));
  const ofEvents = sorted.flatMap((aggregate) =>
    Object.values(aggregate.eventsByType)
      .sort((a, b) => codePointOrder(a.type, b.type))
      .flatMap((event) => {
        const marked = markedBy([
          event.personal,
          ...aggregates.storedMarks.of(aggregate.name, event.type),
        ]);
        if (marked.fields.length === 0) return [];
        return eventNullReads(aggregate, event, marked).map((read) =>
          problemOf(aggregate.name, event.type, read),
        );
      }),
  );
  const ofStates = sorted.flatMap((aggregate) =>
    [...everyProcessState(aggregate)]
      .sort(([a], [b]) => codePointOrder(a, b))
      .flatMap(([key, state]) => {
        const process = `${aggregate.name}.${key}`;
        const marked = markedBy([
          state.personal,
          ...PROCESS_STATE_EVENTS.flatMap((type) =>
            aggregates.storedMarks.of(processAggregateType(process), type),
          ),
        ]);
        if (marked.fields.length === 0) return [];
        return stateNullReads(state, marked).map((read) => stateProblemOf(process, read));
      }),
  );
  const problems = [...ofEvents, ...ofStates];
  if (problems.length > 0) {
    throw new ConfigurationError(
      `An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
};
