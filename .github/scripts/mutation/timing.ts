export interface ShardClock {
  readonly setupMinutes: number | undefined;
  readonly mutateMinutes: number;
}

export interface ShardClockArgs {
  // When the job started and when Stryker ended or the job was cut, in milliseconds since the
  // epoch.
  readonly started: number;
  readonly ended: number;
  // Stryker's log of the shard, its lines stamped with the time of day in UTC.
  readonly log: string;
}

export interface ShardClockFunction {
  (args: ShardClockArgs): ShardClock;
}

const DAY_MS = 86_400_000;
// The time of day starts the line; Stryker colours the line's head even in a file, so its escape
// codes may come before the time and after the logger's name.
const INITIAL_RUN_ENDED =
  /(\d{2}):(\d{2}):(\d{2}) \(\d+\) INFO DryRunExecutor\S* Initial test run succeeded/;

// Splits a shard job's minutes at the end of Stryker's initial test run, the last of its setup:
// what came before is the same for any files the shard mutates, what came after is their work.
export const shardClock: ShardClockFunction = ({ started, ended, log }) => {
  const minutes = (ms: number): number => Math.max(0, ms) / 60_000;
  const match = INITIAL_RUN_ENDED.exec(log);
  if (match === null) return { setupMinutes: undefined, mutateMinutes: 0 };
  const [, hours = 0, mins = 0, seconds = 0] = match.map(Number);
  // The log has the time of day only: the first such time at or after the job started.
  let at = started - (started % DAY_MS) + ((hours * 60 + mins) * 60 + seconds) * 1000;
  if (at < started - 1000) at += DAY_MS;
  return { setupMinutes: minutes(at - started), mutateMinutes: minutes(ended - at) };
};

export interface CutShortArgs {
  readonly started: number;
  readonly ended: number;
  readonly timeoutMinutes: number;
}

export interface CutShortFunction {
  (args: CutShortArgs): boolean;
}

// The job starts a little before its first step stamps `started`, so a job its timeout cut can
// measure a little less than the timeout.
const CUT_MARGIN_MS = 60_000;

// Whether a shard job that Stryker did not end ran into its timeout rather than failing.
export const cutShort: CutShortFunction = ({ started, ended, timeoutMinutes }) =>
  ended - started >= timeoutMinutes * 60_000 - CUT_MARGIN_MS;
