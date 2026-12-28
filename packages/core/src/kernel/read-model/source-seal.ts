import {
  categoryOf,
  fingerprintOf,
  fromBase64,
  importRawKey,
  isSealed,
  type PersonalKey,
  type SealedValue,
  seal,
  toBase64,
  unseal,
} from "../personal-data/crypto.ts";
import type { SealedPlace } from "../personal-data/sealed-place.ts";
import type { HeldSource } from "./copied-from.ts";
import type { SealingKeys } from "./sealing-keys.ts";

const SHARE_BYTES = 32;

// A value that comes from several persons: sealed once under a key no one keeps, which takes the
// share of every one of them to make again. One envelope inside another would grow by a third with
// each person.
interface SharedValue {
  readonly $shared: {
    readonly shares: readonly SealedValue[];
    readonly value: SealedValue;
  };
}

const isShared = (value: unknown): value is SharedValue => {
  if (typeof value !== "object" || value === null) return false;
  const shared: unknown = Reflect.get(value, "$shared");
  if (typeof shared !== "object" || shared === null) return false;
  const shares: unknown = Reflect.get(shared, "shares");
  return Array.isArray(shares) && shares.every(isSealed) && isSealed(Reflect.get(shared, "value"));
};

export interface IsOfOthersFunction {
  (opened: unknown): boolean;
}

// Whether what the row's person's key opened was copied from others, whose keys it takes to read.
export const isOfOthers: IsOfOthersFunction = (opened) => isSealed(opened) || isShared(opened);

const keyOfShares = async (shares: readonly Uint8Array[]): Promise<PersonalKey> => {
  const raw = new Uint8Array(SHARE_BYTES);
  for (const share of shares) {
    for (const [index, byte] of share.entries()) raw[index] = (raw[index] ?? 0) ^ byte;
    share.fill(0);
  }
  const cryptoKey = await importRawKey({ raw, extractable: false });
  return { fingerprint: await fingerprintOf(cryptoKey), cryptoKey, retained: false };
};

export interface SealedForSourcesArgs {
  readonly sources: readonly HeldSource[];
  readonly place: SealedPlace;
  readonly value: unknown;
}

export interface SealedForSourcesFunction {
  (args: SealedForSourcesArgs): Promise<unknown>;
}

// The value so that it takes the key of every source to read it, which the row's person's then
// seals: losing any of them loses it, in every copy of the table. `null` once one is gone.
export const sealedForSources: SealedForSourcesFunction = async ({ sources, place, value }) => {
  const held = sources.flatMap(({ key, ...source }) => (key === null ? [] : [{ ...source, key }]));
  if (held.length < sources.length) return null;
  const [only] = held;
  if (only === undefined) return value;
  const sealFor = ({ key, person, category }: (typeof held)[number], given: unknown) =>
    seal({ key, place, person, category, value: given });
  if (held.length === 1) return sealFor(only, value);
  const raw = held.map(() => crypto.getRandomValues(new Uint8Array(SHARE_BYTES)));
  const shares: SealedValue[] = [];
  for (const [index, source] of held.entries()) {
    shares.push(await sealFor(source, toBase64(raw[index] as Uint8Array)));
  }
  const key = await keyOfShares(raw);
  const shared: SharedValue = {
    $shared: { shares, value: await seal({ key, place, person: "", category: "", value }) },
  };
  return shared;
};

export interface OpenedForSources {
  readonly value: unknown;
  readonly sources: readonly HeldSource[];
}

export interface OpenedForSourcesFunction {
  (args: {
    readonly keys: Pick<SealingKeys, "forOpen">;
    // Opens an envelope found inside the row person's.
    readonly open: (sealed: SealedValue, key: PersonalKey) => Promise<unknown>;
    // What the row's person's key opened.
    readonly opened: unknown;
  }): Promise<OpenedForSources>;
}

// Undoes `sealedForSources`: the value, `null` once the key of any source is gone, and whom it
// comes from.
export const openedForSources: OpenedForSourcesFunction = async ({ keys, open, opened }) => {
  const shared = isShared(opened) ? opened.$shared : null;
  const envelopes = shared?.shares ?? (isSealed(opened) ? [opened] : []);
  if (envelopes.length === 0) return { value: opened, sources: [] };
  const sources = await Promise.all(
    envelopes.map(async (sealed) => {
      const { person, key: fingerprint } = sealed.$personal;
      const key = await keys.forOpen(person, fingerprint);
      return { person, fingerprint, category: categoryOf(sealed), key };
    }),
  );
  const values: unknown[] = [];
  for (const [index, sealed] of envelopes.entries()) {
    const key = sources[index]?.key ?? null;
    if (key === null) return { value: null, sources };
    values.push(await open(sealed, key));
  }
  if (shared === null) return { value: values[0], sources };
  const key = await keyOfShares(values.map((share) => fromBase64(String(share))));
  return { value: await open(shared.value, key), sources };
};

export interface OpenInPlaceFunction {
  (place: SealedPlace): (sealed: SealedValue, key: PersonalKey) => Promise<unknown>;
}

// The row's person's envelope is authentic by then, and names whoever it was sealed for inside.
export const openInPlace: OpenInPlaceFunction = (place) => (sealed, key) =>
  unseal({ key, sealed, place, named: [sealed.$personal.person] });
