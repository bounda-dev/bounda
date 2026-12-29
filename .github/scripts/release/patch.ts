export interface StepsOfFunction {
  (source: string): number;
}

/** How many migrations a `migrations.ts` lists, in every set of tables it has. */
export const stepsOf: StepsOfFunction = (source) => source.match(/\bversion: \d+,/g)?.length ?? 0;

export interface MigrationsFile {
  readonly path: string;
  readonly before: number;
  readonly now: number;
}

export interface MigratedByAPatchArgs {
  readonly next: string;
  readonly files: readonly MigrationsFile[];
}

export interface MigratedByAPatchFunction {
  (args: MigratedByAPatchArgs): readonly string[];
}

// `0.10.1` is a patch; `0.10.0` and what comes before it, `0.10.0-next.1`, are a minor.
const isPatch = (version: string): boolean => !/^\d+\.\d+\.0(-|$)/.test(version);

/** The files with a migration the version before lacks, when the next one is a patch. */
export const migratedByAPatch: MigratedByAPatchFunction = ({ next, files }) =>
  isPatch(next) ? files.filter(({ before, now }) => now > before).map(({ path }) => path) : [];
