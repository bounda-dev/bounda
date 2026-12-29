export interface StepsOfFunction {
  (source: string): number;
}

/** How many migrations a `migrations.ts` lists, in every set of tables it has. */
export const stepsOf: StepsOfFunction = (source) => source.match(/\bversion: \d+,/g)?.length ?? 0;

export interface MigrationsFile {
  readonly path: string;
  readonly published: number;
  readonly next: number;
}

export interface MigratedByAPatchArgs {
  readonly published: string;
  readonly next: string;
  readonly files: readonly MigrationsFile[];
}

export interface MigratedByAPatchFunction {
  (args: MigratedByAPatchArgs): readonly string[];
}

const lineOf = (version: string): string => version.split(".").slice(0, 2).join(".");

/** The files with a migration the published version lacks, when the next version is a patch of it. */
export const migratedByAPatch: MigratedByAPatchFunction = ({ published, next, files }) =>
  lineOf(published) === lineOf(next)
    ? files.filter((file) => file.next > file.published).map(({ path }) => path)
    : [];
