import { mutantKey, type Report } from "./report.ts";

// By source file, then by mutant (`mutantKey`), the test file that killed it.
export type Killers = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface KillersOfArgs {
  // The report of an earlier run, when there is one.
  readonly report: Report | undefined;
  readonly files: readonly string[];
  // A file's current source, undefined once it is gone.
  readonly sourceOf: (path: string) => string | undefined;
}

export interface KillersOfFunction {
  (args: KillersOfArgs): Killers;
}

// The tests that cover a mutant are hundreds, and a run that knows nothing of it walks them until
// one fails: what most mutants cost, and more with every test added. The test that killed it in an
// earlier run nearly always kills it again. Only where to look first is taken from that run, never
// its verdict, so a killer that no longer kills costs nothing but its place in the order.
export const killersOf: KillersOfFunction = ({ report, files, sourceOf }) => {
  const fileOf = new Map(
    Object.entries(report?.testFiles ?? {}).flatMap(([path, { tests }]) =>
      tests.map(({ id }) => [id, path] as const),
    ),
  );
  return Object.fromEntries(
    files.flatMap((path) => {
      const result = report?.files[path];
      // Where its mutants are is known only while the source is the same.
      if (result === undefined || result.source !== sourceOf(path)) return [];
      const killers = result.mutants.flatMap((mutant) => {
        const killer = fileOf.get(mutant.killedBy?.[0] ?? "");
        return killer === undefined ? [] : [[mutantKey(mutant), killer] as const];
      });
      return [[path, Object.fromEntries(killers)] as const];
    }),
  );
};
