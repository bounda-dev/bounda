import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";

// Run after a read, before what it read is handed on: `false` when it has to be read again.
export interface ReadStands {
  (): Promise<boolean>;
}

// Vouches for what the runtime read before application code takes it, in an app with a forget
// ledger: the database did not go back to an earlier copy meanwhile, and the ledger is reconciled
// with every restore found. Both reject with `RestoreUnreconciledError` what they cannot vouch for.
export interface WorkVouch {
  // Before a command somebody waits for reads anything: one that finds a restore has the ledger
  // reconciled, and reads again.
  command(): ReadStands;
  // After work of a pass read what it runs on. It reconciles nothing, which waits for the pass: the
  // work waits, and a later pass reads it again.
  work(): Promise<void>;
}

// What holds the work of a pass to the database it read it from.
export interface WorkWaits {
  // Whether a restore this instance found waits for the ledger: no work is taken meanwhile.
  behind(): boolean;
  // Runs a pass, whose work is refused once this instance learns of a restore, though settled since.
  during<Result>(pass: () => Promise<Result>): Promise<Result>;
}

// What work an operator runs by hand waits for, as no pass comes after it: `ready` has the ledger
// reconciled with a restore found, and rejects with `RestoreUnreconciledError` when it cannot be.
export interface WorkByHand extends Pick<WorkWaits, "during"> {
  ready(): Promise<void>;
}

export interface ConcernsSomeoneFunction {
  (reads: {
    readonly opened: readonly KeyedPerson[];
    readonly touches?: readonly string[];
  }): boolean;
}

// Whether what some work read is about anyone, whom a restored copy may have brought back. Work that
// touches no personal data asks for no check, which reads the forget ledger.
export const concernsSomeone: ConcernsSomeoneFunction = ({ opened, touches = [] }) =>
  opened.length > 0 || touches.length > 0;
