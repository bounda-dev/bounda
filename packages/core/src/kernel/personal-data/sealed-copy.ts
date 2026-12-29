import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { categoryOf, heldFingerprint, isSealed, type PersonalKey, seal, unseal } from "./crypto.ts";
import type { SealedAt, SealedPlace } from "./sealed-place.ts";

// Another category of the person a value was copied from, with the key it was under there.
export interface CopySource {
  readonly category: string;
  readonly key: PersonalKey;
}

export interface SealCopyArgs {
  readonly key: PersonalKey;
  readonly place: SealedPlace;
  readonly person: string;
  readonly category: string;
  readonly value: unknown;
  // As `seal` takes it.
  readonly sealedIn?: readonly string[] | undefined;
  readonly sources?: readonly CopySource[] | undefined;
}

export interface SealCopyFunction {
  (args: SealCopyArgs): Promise<SealedValue>;
}

// As `seal`, under the key of every source too, one inside the other: losing any of them loses the
// value. The category's own goes outside, since a reader of the envelope takes the value for one of
// that category.
export const sealCopy: SealCopyFunction = async ({ sources = [], value, ...args }) => {
  const { place, person } = args;
  let inside = value;
  for (const { category, key } of sources) {
    // Under one key twice it would open no less.
    if (key.fingerprint === args.key.fingerprint) continue;
    inside = await seal({ key, place, person, category, value: inside });
  }
  return seal({ ...args, value: inside });
};

export interface OpenedCopy {
  readonly value: unknown;
  readonly key: PersonalKey;
  readonly sources: readonly CopySource[];
}

export interface OpenCopyFunction {
  (args: {
    readonly sealed: SealedValue;
    readonly at: SealedAt;
    readonly keyOf: (person: string, fingerprint: string) => Promise<PersonalKey | null>;
  }): Promise<OpenedCopy | null>;
}

// Undoes `sealCopy`, `null` once any of its keys is gone. No one but the runtime stores an envelope,
// so one found inside another is a source's.
export const openCopy: OpenCopyFunction = async ({ sealed, at, keyOf }) => {
  const layers: CopySource[] = [];
  let value: unknown = sealed;
  while (isSealed(value)) {
    const { person, key: fingerprint } = value.$personal;
    const key = await keyOf(person, fingerprint);
    if (key === null) return null;
    layers.push({ category: categoryOf(value), key });
    value = await unseal({ key, sealed: value, ...at });
  }
  const [own, ...sources] = layers as [CopySource, ...CopySource[]];
  return { value, key: own.key, sources: sources.toReversed() };
};

export interface MergedSourcesFunction {
  (all: readonly CopySource[]): readonly CopySource[];
}

// Each once, by the key the person holds for it.
export const mergedSources: MergedSourcesFunction = (all) => [
  ...new Map(all.map((source) => [heldFingerprint(source.key), source])).values(),
];
