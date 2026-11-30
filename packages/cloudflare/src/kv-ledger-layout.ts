// Where the KV forget ledger keeps its keys, shared by the ledger and the sweep of what lands
// after a forgotten tenant's clear.

/**
 * Where every object's entries live, each under its own name.
 */
export const KV_FORGET_LEDGER_ROOT = "bounda/forget-ledger/";

export const MARKS_PREFIX = "bounda/forget-ledger-marks/";

// A key for each forgotten tenant's ledger its clear emptied, `<prefix>` after it: what a put still
// under way when the object was reset lands under after it is removed by
// `sweepForgottenKvForgetLedger`. Its metadata is a `ClearedSweep`.
export const CLEARED_PREFIX = "bounda/forget-ledger-cleared/";

// How long after a clear its ledger is first looked at again, doubling each time nothing landed, up
// to the most.
export const CLEARED_SWEEP_FIRST_MS = 60 * 60_000;
export const CLEARED_SWEEP_MAX_MS = 24 * 60 * 60_000;

// When the sweep last looked at a cleared ledger, and how long it waits until it looks again.
export interface ClearedSweep {
  readonly sweptAt: number;
  readonly every: number;
}

export interface LandedPrefixOfFunction {
  (prefix: string): string;
}

// Where the copy of each entry under where it landed is kept, for a ledger keeping its own under
// `prefix`.
export const landedPrefixOf: LandedPrefixOfFunction = (prefix) =>
  `${KV_FORGET_LEDGER_ROOT}%landed/${prefix}`;

// The binding each `kvForgetLedger` names, by the definition it returns.
const bindings = new WeakMap<object, string>();

export interface BoundToFunction {
  (definition: object, binding: string): void;
}

export const boundTo: BoundToFunction = (definition, binding) => {
  bindings.set(definition, binding);
};

export interface KvForgetLedgerBindingOfFunction {
  (value: unknown): string | null;
}

// The binding of a ledger `kvForgetLedger` defined, `null` for any other value: a `WeakMap` holds
// no primitive.
export const kvForgetLedgerBindingOf: KvForgetLedgerBindingOfFunction = (value) =>
  bindings.get(value as object) ?? null;

export interface IsKvNamespaceFunction {
  (value: unknown): value is KVNamespace;
}

export const isKvNamespace: IsKvNamespaceFunction = (value): value is KVNamespace =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "put") === "function" &&
  typeof Reflect.get(value, "list") === "function";
