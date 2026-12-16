/**
 * The names a rebuild fences itself with: the lock every step of it takes, the checkpoint that
 * counts the rebuilds opened for the read model, and the prefix of the checkpoints its rebuilds
 * keep their progress under.
 */
export interface RebuildFencing {
  readonly lock: string;
  readonly generation: string;
  readonly progress: string;
}

export interface RebuildFencingFunction {
  (readModel: string): RebuildFencing;
}

/**
 * Opening a rebuild takes `lock`, bumps the `generation` checkpoint and keeps the value it set.
 * Every later step takes `lock` again and goes ahead only while the checkpoint still holds that
 * value; otherwise another rebuild has taken over, and a batch or the commit throws
 * `RebuildSupersededError` without writing while the abort does nothing. The newest rebuild
 * always wins, and a crashed one needs no timeout to be replaced. The checkpoint must only ever
 * grow, never reset when a rebuild finishes: a later rebuild could otherwise draw a number an
 * older one still holds and let that one write again. `generation` does not start with
 * `rebuild:`, so `pendingRebuilds` never mistakes it for progress.
 *
 * A rebuild keeps its progress under a checkpoint named under `progress`. The read model has one
 * shadow, so opening a fresh one leaves, in the same step, its own progress at 0 as the only
 * checkpoint under `progress`: a rebuild whose code differs keeps its progress under another name,
 * and would otherwise resume on the fresh shadow as if it held what it projected.
 */
export const rebuildFencing: RebuildFencingFunction = (readModel) => ({
  lock: `rebuild:${readModel}`,
  generation: `rebuilding:${readModel}`,
  progress: `rebuild:${readModel}:`,
});
