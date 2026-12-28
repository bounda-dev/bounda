import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Killers } from "./killers.ts";
import { NOT_TESTED_AGAIN } from "./mask.ts";
import type { Mode } from "./mode.ts";
import type { Planned } from "./planned.ts";
import { type MutantResult, mutantKey, type Report } from "./report.ts";

// The plan, shard and report scripts as the mutation workflow runs them, on a package of two
// functions and with Stryker itself in between. The mask stands on what Stryker's incremental
// mode does with the file it is handed, which no type or changelog promises: these runs are
// where an upgrade of Stryker that changes it fails.

const scripts = join(import.meta.dirname, "..");
const stryker = join(
  dirname(createRequire(import.meta.url).resolve("@stryker-mutator/core/package.json")),
  "bin",
  "stryker.js",
);
// Stryker's runs are Vitest runs of their own: they must not take themselves for this one's.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
);

const SOURCE = `export function add(a: number, b: number): number {
  return a + b;
}

export function isPositive(n: number): boolean {
  return n > 0;
}

export function countTo(n: number): number {
  let count = 0;
  while (count < n) {
    count += 1;
  }
  return count;
}
`;

// `add` edited where its sum is, and a function no test reaches.
const SOURCE_CHANGED = `${SOURCE.replace("a + b", "b + a")}
export function negate(n: number): number {
  return -n;
}
`;

// One more function below, which reaches no mutant there was.
const SOURCE_APPENDED = `${SOURCE_CHANGED}
export function double(n: number): number {
  return n * 2;
}
`;

const spec = (subject: string, name: string, assertion: string): string =>
  `import { expect, it } from "vitest";
import { ${subject} } from "../src/math.ts";

it("${name}", () => {
  ${assertion}
});
`;

const ADDS = spec("add", "adds", "expect(add(1, 2)).toBe(3);");
// Kills no longer the mutant that subtracts.
const ADDS_WEAKER = spec("add", "adds", 'expect(add(1, 2)).toBeTypeOf("number");');
// Leaves alive the mutants that take zero for positive.
const POSITIVE = spec("isPositive", "tells a positive number", "expect(isPositive(1)).toBe(true);");
const ZERO = spec("isPositive", "tells zero apart", "expect(isPositive(0)).toBe(false);");
// The mutants that never leave the loop run out of time on it.
const COUNTS = spec("countTo", "counts up to a number", "expect(countTo(3)).toBe(3);");
const COUNTS_ONCE = spec("countTo", "counts once", "expect(countTo(1)).toBe(1);");

const SUBTRACTS = "ArithmeticOperator a - b";
const ALWAYS = "ConditionalExpression true";
const OR_ZERO = "EqualityOperator n >= 0";
const SUBTRACTS_SWAPPED = "ArithmeticOperator b - a";

interface Exit {
  readonly stdout: string;
  readonly code: number;
}

interface Round {
  readonly planned: string;
  // What Stryker itself reported, before the report script; none when the plan took no shard.
  readonly raw: Report | undefined;
  // What it reported of each shard, for a plan that takes several.
  readonly raws: readonly Report[];
  // Which test file the shard told each mutant to meet first; none when the plan took no shard.
  readonly killers: Killers | undefined;
  readonly report: Report;
  readonly summary: string;
  readonly code: number;
  readonly tree: string;
  // The pace the report left for the next run, read raw.
  readonly pace: string | undefined;
}

let root = "";
// The most shards the round's plan takes. Of more than one, the target is too short for any, so the
// plan shares the file out between them.
let maxShards = 1;
// When the job of the round's shard started, in seconds since the epoch.
let started = "";
const rounds: Record<string, Round> = {};

const at = (...path: readonly string[]): string => join(root, ...path);
const write = (path: string, content: string): void => {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), content);
};
const readReport = (path: string): Report => JSON.parse(readFileSync(path, "utf8")) as Report;

const run = (file: string, args: readonly string[], cwd: string): Promise<Exit> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [file, ...args],
      {
        cwd,
        env: {
          ...env,
          MUTATION_MAX_SHARDS: String(maxShards),
          MUTATION_TARGET_MINUTES: maxShards === 1 ? "8" : "0.001",
          MUTATION_TIMEOUT_MINUTES: "60",
          MUTATION_STARTED: started,
          MUTATION_FINISHED: "true",
          // As the workflow has it: the shard's timing reads the times of day of Stryker's log.
          TZ: "UTC",
        },
      },
      (error, stdout, stderr) => {
        if (error === null) resolve({ stdout, code: 0 });
        else if (typeof error.code === "number") {
          resolve({ stdout: `${stdout}${stderr}`, code: error.code });
        } else reject(error);
      },
    );
  });

const succeed = async (file: string, args: readonly string[], cwd = root): Promise<string> => {
  const { stdout, code } = await run(file, args, cwd);
  if (code !== 0) throw new Error(`${file} ${args.join(" ")} exited with ${code}:\n${stdout}`);
  return stdout;
};

// One run of the workflow: the plan, the shards it takes if any, less one that left no report, the
// report, and the report kept
// where the next run looks for it, as the workflow's cache does.
const round = async (
  mode: Mode,
  tree: string,
  { lost, stale }: { readonly lost?: number; readonly stale?: number } = {},
): Promise<Round> => {
  for (const left of ["plan", "shards", "mutation/out", "mutation/view"]) {
    rmSync(at(left), { recursive: true, force: true });
  }
  const planned = await succeed(join(scripts, "mutation-plan.ts"), [
    "fixture",
    mode,
    tree,
    "mutation/pr/fixture.json",
  ]);
  const { shards } = JSON.parse(readFileSync(at("plan/fixture/plan.json"), "utf8")) as Planned;
  const raws: Report[] = [];
  let killers: Killers | undefined;
  for (const shard of shards.keys()) {
    if (shard + 1 === lost) continue;
    const left = `shards/mutation-fixture-${shard + 1}-of-${shards.length}`;
    started = String(Math.floor(Date.now() / 1000));
    await succeed(join(scripts, "mutation-shard.ts"), ["fixture", String(shard + 1)]);
    const log = await succeed(
      stryker,
      ["run", "reports/mutation/stryker.shard.json"],
      at("packages/fixture"),
    );
    write("packages/fixture/reports/mutation/stryker.log", log);
    await succeed(join(scripts, "mutation-timing.ts"), ["fixture"]);
    cpSync(at("packages/fixture/reports/mutation"), at(left), {
      recursive: true,
    });
    raws.push(readReport(at(left, "mutation.json")));
    // As an earlier attempt that shared the file out between three may have left it.
    if (shard + 1 === stale) {
      write(
        `${left}/files.json`,
        JSON.stringify({ files: shards[shard], parts: { "src/math.ts": { index: 0, of: 3 } } }),
      );
    }
    killers = JSON.parse(
      readFileSync(at("packages/fixture/reports/mutation/killers.json"), "utf8"),
    ) as Killers;
  }
  const { stdout: summary, code } = await run(
    join(scripts, "mutation-report.ts"),
    ["fixture"],
    root,
  );
  cpSync(at("mutation/out"), at("mutation/pr"), { recursive: true });
  return {
    planned,
    raw: raws[0],
    raws,
    killers,
    report: readReport(at("mutation/out/fixture.json")),
    summary,
    code,
    tree: readFileSync(at("mutation/out/fixture.tree"), "utf8").trim(),
    pace: existsSync(at("mutation/out/fixture.pace.json"))
      ? readFileSync(at("mutation/out/fixture.pace.json"), "utf8")
      : undefined,
  };
};

const mutantsOf = (report: Report | undefined): Readonly<Record<string, MutantResult>> =>
  Object.fromEntries(
    (report?.files["src/math.ts"]?.mutants ?? []).map((mutant) => [
      `${mutant.mutatorName} ${mutant.replacement}`,
      mutant,
    ]),
  );

// The mutants that start on a line of `src/math.ts`.
const startingAt = (report: Report | undefined, line: number): readonly MutantResult[] =>
  (report?.files["src/math.ts"]?.mutants ?? []).filter(
    ({ location }) => location?.start.line === line,
  );

// The two mutants of `countTo` that never leave its loop: its body emptied, and its count
// taken down.
const endless = (report: Report | undefined): readonly MutantResult[] => [
  ...startingAt(report, 11).filter(({ mutatorName }) => mutatorName === "BlockStatement"),
  ...startingAt(report, 12),
];

const namesOf = (report: Report, tests: readonly string[] = []): readonly string[] => {
  const names = new Map(
    Object.values(report.testFiles ?? {}).flatMap(({ tests: listed }) =>
      listed.map(({ id, name }): [string, string] => [id, name]),
    ),
  );
  return tests.map((id) => names.get(id) ?? id).sort();
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bounda-mutation-")));
  symlinkSync(join(scripts, "..", "..", "node_modules"), at("node_modules"), "junction");
  write("packages/fixture/src/math.ts", SOURCE);
  write("packages/fixture/test/add.spec.ts", ADDS);
  write("packages/fixture/test/positive.spec.ts", POSITIVE);
  write("packages/fixture/test/count.spec.ts", COUNTS);
  write(
    "packages/fixture/vitest.config.ts",
    `import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["test/*.spec.ts"] } });
`,
  );
  write(
    "packages/fixture/stryker.config.json",
    JSON.stringify({
      testRunner: "vitest",
      // The runner the packages take, so an upgrade of Stryker or Vitest is seen through it too.
      plugins: [join(scripts, "..", "..", "scripts", "stryker", "runner.ts")],
      vitest: { configFile: "vitest.config.ts" },
      mutate: ["src/**/*.ts"],
      incremental: true,
      incrementalFile: ".stryker-tmp/incremental.json",
      tempDirName: ".stryker-tmp",
      // As the packages: the runner names a file by its path from where the tests run.
      inPlace: true,
      concurrency: 2,
      timeoutMS: 3000,
      thresholds: { high: 90, low: 80, break: 78 },
    }),
  );

  rounds.first = await round("regressions", "tree-1");
  rounds.again = await round("regressions", "tree-1");

  write("packages/fixture/test/add.spec.ts", ADDS_WEAKER);
  write("packages/fixture/test/zero.spec.ts", ZERO);
  write("packages/fixture/test/count-once.spec.ts", COUNTS_ONCE);
  rounds.changed = await round("regressions", "tree-2");
  rounds.exact = await round("incremental", "tree-2");
  rounds.settled = await round("incremental", "tree-2");

  write("packages/fixture/src/math.ts", SOURCE_CHANGED);
  rounds.edited = await round("regressions", "tree-3");

  write("packages/fixture/src/math.ts", SOURCE_APPENDED);
  rounds.appended = await round("regressions", "tree-4");
  maxShards = 2;
  // Under the setup these runs measured, so short a file is not worth a second shard.
  write("mutation/pr/fixture.pace.json", JSON.stringify({ setupMinutes: 0, factor: 1 }));
  rounds.shared = await round("full", "tree-4");
  write("mutation/pr/fixture.pace.json", JSON.stringify({ setupMinutes: 0, factor: 1 }));
  rounds.short = await round("full", "tree-4", { lost: 2 });
  write("mutation/pr/fixture.pace.json", JSON.stringify({ setupMinutes: 0, factor: 1 }));
  rounds.stale = await round("full", "tree-4", { stale: 2 });
}, 300_000);

afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

describe("the mutation pipeline, on Stryker", () => {
  it("tests every mutant of a package no report knows", () => {
    const { planned, report, summary, code, tree } = rounds.first ?? ({} as Round);
    expect(planned).toContain("fixture: no earlier report, every mutant is tested");
    expect(
      (report.files["src/math.ts"]?.mutants ?? [])
        .map(
          ({ location, mutatorName, replacement, status }) =>
            `${location?.start.line} ${mutatorName} ${replacement}: ${status}`,
        )
        .sort((one, other) => one.localeCompare(other, "en", { numeric: true })),
    ).toEqual([
      "1 BlockStatement {}: Killed",
      `2 ${SUBTRACTS}: Killed`,
      "5 BlockStatement {}: Killed",
      "6 ConditionalExpression false: Killed",
      `6 ${ALWAYS}: Survived`,
      "6 EqualityOperator n <= 0: Killed",
      `6 ${OR_ZERO}: Survived`,
      "9 BlockStatement {}: Killed",
      "11 BlockStatement {}: Timeout",
      "11 ConditionalExpression false: Killed",
      "11 EqualityOperator count <= n: Killed",
      "11 EqualityOperator count >= n: Killed",
      "12 AssignmentOperator count -= 1: Timeout",
    ]);
    expect(summary).toContain("### fixture: 84.62");
    expect(summary).toContain("2 undetected mutants this run found");
    expect(code).toBe(0);
    expect(tree).toBe("tree-1");
  });

  it("measures the setup of a shard for the next run's plan", () => {
    const { pace } = rounds.first ?? ({} as Round);
    const { setupMinutes, factor } = JSON.parse(pace ?? "{}") as Record<string, number>;
    expect(setupMinutes).toBeTypeOf("number");
    // Too little work to measure what a minute of it takes.
    expect(factor).toBe(1);
    expect(rounds.again?.planned).not.toContain("no run has measured it yet");
    expect(rounds.again?.pace).toBe(pace);
  });

  it("takes no shard for a tree a report already holds", () => {
    const { planned, raw, report, summary, code } = rounds.again ?? ({} as Round);
    expect(planned).toContain("fixture: nothing to test");
    expect(raw).toBeUndefined();
    expect(report).toEqual(rounds.first?.report);
    expect(summary).toContain("Nothing to test");
    expect(code).toBe(0);
  });

  it("has Stryker reuse a masked survivor that a test left as it was still covers", () => {
    const raw = mutantsOf(rounds.changed?.raw);
    for (const survivor of [ALWAYS, OR_ZERO]) {
      expect(raw[survivor]).toMatchObject({
        status: "Killed",
        statusReason: expect.stringContaining("bounda:masked:"),
      });
      expect(raw[survivor]).not.toHaveProperty("duration");
    }
  });

  it("has Stryker reuse a masked timeout a new test covers, and gives it its verdict back", () => {
    const { raw, report } = rounds.changed ?? ({} as Round);
    expect(endless(rounds.first?.raw).map(({ status }) => status)).toEqual(["Timeout", "Timeout"]);
    expect(endless(raw)).toHaveLength(2);
    for (const masked of endless(raw)) {
      expect(masked).toMatchObject({
        status: "Killed",
        statusReason: expect.stringContaining("bounda:masked:"),
      });
      expect(masked).not.toHaveProperty("duration");
    }
    expect(endless(report)).toHaveLength(2);
    for (const timedOut of endless(report)) {
      expect(timedOut.status).toBe("Timeout");
      expect(timedOut.statusReason ?? "").not.toContain("bounda:masked:");
      expect(timedOut.statusReason).not.toBe(NOT_TESTED_AGAIN);
      expect(timedOut).not.toHaveProperty("killedBy");
      expect(namesOf(report, timedOut.coveredBy)).toEqual(["counts once", "counts up to a number"]);
    }
  });

  it("gives the survivor its verdict back, owing it the tests new since", () => {
    const { report, summary } = rounds.changed ?? ({} as Round);
    const mutants = mutantsOf(report);
    for (const survivor of [ALWAYS, OR_ZERO]) {
      expect(mutants[survivor]).toMatchObject({
        status: "Survived",
        statusReason: NOT_TESTED_AGAIN,
      });
      expect(mutants[survivor]).not.toHaveProperty("killedBy");
      expect(namesOf(report, mutants[survivor]?.coveredBy)).toEqual(["tells a positive number"]);
    }
    expect(summary).toContain("The score is a floor: 2 survivors");
  });

  it("still finds, under the mask, the mutant a weaker test no longer kills", () => {
    const { report, summary, code, tree } = rounds.changed ?? ({} as Round);
    const subtracts = mutantsOf(report)[SUBTRACTS];
    expect(subtracts).toMatchObject({ status: "Survived" });
    expect(subtracts?.duration).toBeTypeOf("number");
    expect(subtracts?.statusReason).toBeUndefined();
    expect(summary).toContain("1 undetected mutants this run found");
    expect(summary).toContain("src/math.ts:2:10 Survived ArithmeticOperator a - b");
    expect(tree).toBe("tree-2");
    // Ten of thirteen detected: the score is held to the merged report, not to the shard's,
    // which counts the three survivors as killed.
    expect(summary).toContain("### fixture: 76.92");
    expect(summary).toContain("**Under the break threshold of 78.**");
    expect(code).toBe(2);
  });

  it("tells each mutant the test file that killed it in the run before", () => {
    const { killers } = rounds.exact ?? ({} as Round);
    const survivor = mutantsOf(rounds.changed?.report)[SUBTRACTS];
    const killed = mutantsOf(rounds.changed?.report)["ConditionalExpression false"];
    expect(rounds.first?.killers).toEqual({});
    expect(killed?.status).toBe("Killed");
    expect(killers?.["src/math.ts"]).toMatchObject({
      [mutantKey(killed as MutantResult)]: expect.stringMatching(
        /^test\/(positive|count)\.spec\.ts$/,
      ),
    });
    expect(killers?.["src/math.ts"]).not.toHaveProperty([mutantKey(survivor as MutantResult)]);
  });

  it("tests the survivors owed, and only those, in an incremental run of the same tree", () => {
    const { planned, raw, report, summary, code } = rounds.exact ?? ({} as Round);
    expect(planned).not.toContain("nothing to test");
    const mutants = mutantsOf(report);
    for (const survivor of [ALWAYS, OR_ZERO]) {
      expect(mutants[survivor]).toMatchObject({ status: "Killed" });
      expect(namesOf(report, mutants[survivor]?.killedBy)).toEqual(["tells zero apart"]);
      expect(mutantsOf(raw)[survivor]?.duration).toBeTypeOf("number");
    }
    expect(mutants[SUBTRACTS]).toMatchObject({ status: "Survived" });
    expect(mutantsOf(raw)[SUBTRACTS]).not.toHaveProperty("duration");
    expect(summary).not.toContain("The score is a floor");
    expect(summary).toContain("### fixture: 92.31");
    expect(code).toBe(0);
  });

  it("takes no shard once an incremental run owes the tree nothing", () => {
    const { planned, report } = rounds.settled ?? ({} as Round);
    expect(planned).toContain("fixture: nothing to test");
    expect(report).toEqual(rounds.exact?.report);
  });

  it("has Stryker test, of a changed file, the mutants the change reaches and the code it adds", () => {
    const { raw, summary, code } = rounds.edited ?? ({} as Round);
    // The body of `add`, which the edited line is in, and the edited line's own mutant.
    const reached = [...startingAt(raw, 1), ...startingAt(raw, 2)];
    expect(reached.map(({ status }) => status).sort()).toEqual(["Killed", "Survived"]);
    expect(reached.every(({ duration }) => duration !== undefined)).toBe(true);
    // `isPositive`, which the change does not reach, is reused.
    const beyond = [...startingAt(raw, 5), ...startingAt(raw, 6)];
    expect(beyond).toHaveLength(5);
    expect(beyond.every(({ status }) => status === "Killed")).toBe(true);
    expect(beyond.some(({ duration }) => duration !== undefined)).toBe(false);
    const added = [...startingAt(raw, 17), ...startingAt(raw, 18)];
    expect(added.length).toBeGreaterThan(0);
    expect(added.every(({ status }) => status === "NoCoverage")).toBe(true);
    expect(summary).toContain(`${1 + added.length} undetected mutants this run found`);
    expect(code).toBe(0);
  });

  it("keeps the mask on the survivor of a changed file that the change does not reach", () => {
    const { raw, report, summary } = rounds.appended ?? ({} as Round);
    expect(mutantsOf(rounds.edited?.report)[SUBTRACTS_SWAPPED]).toMatchObject({
      status: "Survived",
    });
    expect(mutantsOf(raw)[SUBTRACTS_SWAPPED]).toMatchObject({
      status: "Killed",
      statusReason: expect.stringContaining("bounda:masked:"),
    });
    expect(mutantsOf(raw)[SUBTRACTS_SWAPPED]).not.toHaveProperty("duration");
    const survivor = mutantsOf(report)[SUBTRACTS_SWAPPED];
    expect(survivor).toMatchObject({ status: "Survived" });
    expect(survivor?.statusReason).toBeUndefined();
    expect(summary).not.toContain("The score is a floor");
  });

  // Each mutant of `src/math.ts` and what became of it.
  const verdicts = (report: Report | undefined): readonly string[] =>
    (report?.files["src/math.ts"]?.mutants ?? [])
      .map((mutant) => `${mutantKey(mutant)}: ${mutant.status}`)
      .sort();
  // A timeout comes without the tests it completed, and a mutant left to the other shard with none.
  const isTested = ({ status, testsCompleted }: MutantResult): boolean =>
    status !== "NoCoverage" && testsCompleted !== 0;

  it("shares a file out between two shards, each mutant tested by one of them", () => {
    const { planned, raws, report, summary, tree } = rounds.shared ?? ({} as Round);
    expect(planned).toContain("part 1 of 2 of src/math.ts");
    expect(planned).toContain("part 2 of 2 of src/math.ts");
    expect(raws).toHaveLength(2);
    const [one = [], other = []] = raws.map((raw) =>
      (raw.files["src/math.ts"]?.mutants ?? []).filter(isTested).map(mutantKey),
    );
    expect(one.length).toBeGreaterThan(0);
    expect(other.length).toBeGreaterThan(0);
    const covered = (report.files["src/math.ts"]?.mutants ?? []).filter(
      ({ status }) => status !== "NoCoverage",
    );
    expect([...one, ...other].sort()).toEqual(covered.map(mutantKey).sort());
    // A full run finds by itself what the runs before it left in the report.
    expect(verdicts(report)).toEqual(verdicts(rounds.appended?.report));
    const found = covered.filter(({ status }) => status === "Survived").length;
    const uncovered = (report.files["src/math.ts"]?.mutants ?? []).length - covered.length;
    expect(found).toBeGreaterThan(0);
    expect(summary).toContain(`${found} survived, ${uncovered} without coverage`);
    expect(tree).toBe("tree-4");
  });

  it("keeps the earlier verdicts of the part whose shard left no report", () => {
    const { raws, report, summary, tree } = rounds.short ?? ({} as Round);
    expect(raws).toHaveLength(1);
    expect(verdicts(report)).toEqual(verdicts(rounds.shared?.report));
    expect(summary).toContain("1 of 2 shards left no report");
    expect(tree).toBe("");
  });

  it("takes for no report one whose parts are not the plan's", () => {
    const { report, summary, tree } = rounds.stale ?? ({} as Round);
    expect(verdicts(report)).toEqual(verdicts(rounds.shared?.report));
    expect(summary).toContain("1 of 2 shards left no report");
    expect(tree).toBe("");
  });
});
