import { type StreamOwner, streamLineageProblems } from "@bounda-dev/core";
import { readExports } from "./literal-export.ts";
import type { ProblemCollector } from "./problems.ts";

const FORMERLY = "formerly";
const RETIRED = "retired";
const INITIAL_STATE = "initialState";
const AGGREGATE_ID = "aggregateId";

// The declaration `readExports` reads a literal from.
export const LONE_CONST =
  "declared alone in a const statement of its own, with nothing after the literal but as or satisfies";

const FILE: Readonly<Record<StreamOwner, string>> = { aggregate: "state.ts", process: "index.ts" };

const EXAMPLE: Readonly<Record<StreamOwner, string>> = {
  aggregate: "order",
  process: "orderPayment",
};

// What an aggregate's state.ts, or a process's index.ts, declares of its lineage.
export interface StreamModule {
  readonly retired: boolean;
  readonly initialState: boolean;
  readonly aggregateId: boolean;
  // What it exports as `formerly`, as written, for the rules boot holds it to; left out for none.
  readonly declared?: string | readonly string[];
  // As the model keeps it: empty without `formerly`.
  readonly formerly: readonly string[];
}

export interface ReadStreamModuleArgs {
  readonly problems: ProblemCollector;
  readonly path: string;
  readonly text: string;
  readonly of: StreamOwner;
}

export interface ReadStreamModuleFunction {
  (args: ReadStreamModuleArgs): StreamModule | null;
}

// `formerly` as a literal, and whether the module retires its aggregate or process, which then
// exports nothing else: `null` once that is refused.
export const readStreamModule: ReadStreamModuleFunction = ({ problems, path, text, of }) => {
  const exports = readExports(text);
  if (exports.reExportsAll) {
    problems.add(
      path,
      `re-exports a module with "export *", whose exports bounda generate cannot read: export "${FORMERLY}" and "${RETIRED}" by name`,
    );
    return null;
  }
  const formerly = exports.literalOf(FORMERLY);
  if (formerly.kind === "computed") {
    problems.add(
      path,
      `export "${FORMERLY}" as an array of string literals, oldest first, ${LONE_CONST}, so bounda generate can read it: export const formerly = ["${EXAMPLE[of]}"]`,
    );
    return null;
  }
  const retired = exports.names.has(RETIRED);
  const besides = [...exports.names].filter((name) => name !== RETIRED && name !== FORMERLY);
  if (retired && besides.length > 0) {
    problems.add(
      path,
      `exports "${RETIRED}" and ${besides.map((name) => `"${name}"`).join(", ")} besides: the ${FILE[of]} of a retired ${of} exports only "${RETIRED}" and "${FORMERLY}"`,
    );
    return null;
  }
  const declared = formerly.kind === "literal" ? formerly.value : undefined;
  return {
    retired,
    initialState: exports.names.has(INITIAL_STATE),
    aggregateId: exports.names.has(AGGREGATE_ID),
    ...(declared === undefined ? {} : { declared }),
    // `checkStreamLineage` refuses a string.
    formerly: Array.isArray(declared) ? declared : [],
  };
};

export interface CheckStreamLineageArgs {
  readonly problems: ProblemCollector;
  readonly of: StreamOwner;
  // For processes, the aggregate they are of.
  readonly within?: string;
  // By key, current and retired ones apart.
  readonly current: ReadonlyMap<string, StreamLineageEntry>;
  readonly retired: ReadonlyMap<string, StreamLineageEntry>;
  readonly reserved: readonly string[];
}

export interface StreamLineageEntry {
  // The module that declares its lineage, which a problem with it is reported on.
  readonly path: string;
  readonly declared?: string | readonly string[];
}

export interface CheckStreamLineageFunction {
  (args: CheckStreamLineageArgs): void;
}

// Holds the names aggregates, or the processes of one aggregate, declare in `formerly` to boot's
// rules, in boot's words.
export const checkStreamLineage: CheckStreamLineageFunction = ({
  problems,
  of,
  within,
  current,
  retired,
  reserved,
}) => {
  const entries = new Map([...current, ...retired]);
  const declared = Object.fromEntries(
    [...entries].flatMap(([key, { declared }]) =>
      declared === undefined ? [] : [[key, declared] as const],
    ),
  );
  for (const { key, message } of streamLineageProblems({
    of,
    ...(within === undefined ? {} : { within }),
    declared,
    current: [...current.keys()],
    retired: [...retired.keys()],
    reserved,
  })) {
    problems.add((entries.get(key) as StreamLineageEntry).path, message);
  }
};

export interface RetiredFolderProblemFunction {
  (of: StreamOwner): string;
}

// A retired one's folder holds only its module: nothing else of it runs.
export const retiredFolderProblem: RetiredFolderProblemFunction = (of) =>
  `a retired ${of} holds only its ${FILE[of]}, exporting "${RETIRED}" and "${FORMERLY}": its ${of === "aggregate" ? "events" : "instances"} stay in the store, read as stored, and nothing else of it runs`;

export interface RetiredSourceProblemFunction {
  (aggregate: string): string;
}

// Nothing reacts to, nor projects, a retired aggregate's events, in boot's words.
export const retiredSourceProblem: RetiredSourceProblemFunction = (aggregate) =>
  `the aggregate "${aggregate}" is retired, and nothing projects or reacts to a retired aggregate's events`;
