import { createHash } from "node:crypto";
import { type MutantResult, mutantKey, type Report } from "./report.ts";

// One of the `of` parts a file is shared out in between as many shards, counted from 0.
export interface Part {
  readonly index: number;
  readonly of: number;
}

// The files a shard holds a part of, by path. It holds whole any other file of its own.
export type Parts = Readonly<Record<string, Part>>;

export interface InPartFunction {
  (
    part: Part | undefined,
    mutant: Pick<MutantResult, "mutatorName" | "replacement" | "location">,
  ): boolean;
}

const numberOf = (text: string): number =>
  createHash("sha256").update(text).digest().readUInt32BE();

// A mutant is in one part and no other by what it is and where, which the runner that tests it and
// the report that takes its verdict both know, whatever an earlier report holds. Stryker's own
// ranges of lines would leave out every mutant that crosses from one to the next, as the body of a
// long function does. Neighbours, which cost much the same, go to different parts.
export const inPart: InPartFunction = (part, mutant) =>
  part === undefined || numberOf(mutantKey(mutant)) % part.of === part.index;

export interface OwnResultsArgs {
  readonly report: Report;
  readonly files: ReadonlySet<string>;
  readonly parts: Parts;
}

export interface OwnResultsFunction {
  (args: OwnResultsArgs): Report;
}

// A shard's report less what is not the shard's to give: the package's other files, as its
// incremental file handed them in, and the mutants of a file's other parts, which it never tested.
export const ownResults: OwnResultsFunction = ({ report, files, parts }) => ({
  ...report,
  files: Object.fromEntries(
    Object.entries(report.files)
      .filter(([path]) => files.has(path))
      .map(([path, result]) => [
        path,
        { ...result, mutants: result.mutants.filter((mutant) => inPart(parts[path], mutant)) },
      ]),
  ),
});
