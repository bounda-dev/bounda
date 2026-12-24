import type { Snapshot, SnapshotStore } from "../../adapter/storage/snapshot-store.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { fromBase64, PERSONAL_KEY_ALGORITHM, toBase64 } from "./crypto.ts";
import { snapshotPlace } from "./places.ts";
import { type SealedPlace, sealedElsewhere } from "./sealed-place.ts";

const SALT_BYTES = 16;
// Every record is sealed under a key of its own, so one nonce serves them all.
const RECORD_IV = new Uint8Array(12);
const INFO = new TextEncoder().encode("bounda:at-rest");
const LOOKUP_INFO = new TextEncoder().encode("bounda:idempotency-key");

/**
 * What the runtime keeps of several persons at once, or of nobody, sealed whole under the
 * database's key: a snapshot's state and a remembered answer that names nobody. It names no
 * person: forgetting the tenant, whose key wraps the database's, makes it unreadable in every copy.
 */
export interface SealedAtRest {
  readonly $sealed: {
    readonly salt: string;
    readonly data: string;
  };
}

export interface AtRestSealer {
  /**
   * Seals `text` for `place`: it opens nowhere else.
   */
  seal(text: string, place: SealedPlace): Promise<SealedAtRest>;
  /**
   * Throws `SealedElsewhereError` for what the key does not open there: sealed for another place,
   * under another key, or altered since.
   */
  open(sealed: SealedAtRest, place: SealedPlace): Promise<string>;
  /**
   * What an idempotency key is filed under: its HMAC under a key derived from the same base, so the
   * text a caller chose, which may quote someone, is never stored in the clear.
   */
  lookup(key: string): Promise<string>;
}

export interface IsSealedAtRestFunction {
  (value: unknown): value is SealedAtRest;
}

export const isSealedAtRest: IsSealedAtRestFunction = (value): value is SealedAtRest => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const sealed: unknown = Reflect.get(value, "$sealed");
  return (
    Object.keys(value).length === 1 &&
    typeof sealed === "object" &&
    sealed !== null &&
    typeof Reflect.get(sealed, "salt") === "string" &&
    typeof Reflect.get(sealed, "data") === "string"
  );
};

const boundTo = (place: SealedPlace): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify(place));

export interface CreateAtRestSealerFunction {
  (base: CryptoKey): AtRestSealer;
}

/**
 * Seals under a key WebCrypto derives for each record, by HKDF with a salt of its own, from the
 * database's key unwrapped as a base: no nonce is ever used twice under one key, however many
 * records are sealed, and no byte of a key reaches JavaScript.
 */
export const createAtRestSealer: CreateAtRestSealerFunction = (base) => {
  const keyOf = (salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> =>
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: INFO },
      base,
      { name: PERSONAL_KEY_ALGORITHM, length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  let lookupKey: Promise<CryptoKey> | undefined;
  return {
    lookup: async (key) => {
      lookupKey ??= crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: LOOKUP_INFO },
        base,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"],
      );
      const signed = await crypto.subtle.sign(
        "HMAC",
        await lookupKey,
        new TextEncoder().encode(key),
      );
      return toBase64(new Uint8Array(signed));
    },
    seal: async (text, place) => {
      const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const data = await crypto.subtle.encrypt(
        { name: PERSONAL_KEY_ALGORITHM, iv: RECORD_IV, additionalData: boundTo(place) },
        await keyOf(salt),
        new TextEncoder().encode(text),
      );
      return { $sealed: { salt: toBase64(salt), data: toBase64(new Uint8Array(data)) } };
    },
    open: async ({ $sealed }, place) => {
      try {
        return new TextDecoder().decode(
          await crypto.subtle.decrypt(
            { name: PERSONAL_KEY_ALGORITHM, iv: RECORD_IV, additionalData: boundTo(place) },
            await keyOf(fromBase64($sealed.salt)),
            fromBase64($sealed.data),
          ),
        );
      } catch (cause) {
        throw sealedElsewhere(place, cause);
      }
    },
  };
};

export interface SealedSnapshotsFunction {
  (
    store: SnapshotStore,
    sealer: AtRestSealer,
    aggregates: Pick<AggregatesRuntime, "storedStream">,
  ): SnapshotStore;
}

/**
 * The snapshot store with every state sealed at rest. A state kept in the clear, by a version of
 * Bounda that did not seal it, sealed under a key no longer held, or sealed for another snapshot
 * than the one that holds it, is taken for no snapshot: the stream is folded from its events.
 */
export const sealedSnapshots: SealedSnapshotsFunction = (store, sealer, aggregates) => ({
  ...store,
  get: async (stream) => {
    const snapshot = await store.get(stream);
    if (snapshot === null) return null;
    let stored: unknown;
    try {
      stored = JSON.parse(snapshot.state);
    } catch {
      return null;
    }
    if (!isSealedAtRest(stored)) return null;
    // Sealed under a key the database no longer holds, as a reseal leaves it: a cache gone.
    try {
      return { ...snapshot, state: await sealer.open(stored, snapshotPlace(aggregates, snapshot)) };
    } catch {
      return null;
    }
  },
  put: async (snapshot: Snapshot) =>
    store.put({
      ...snapshot,
      state: JSON.stringify(await sealer.seal(snapshot.state, snapshotPlace(aggregates, snapshot))),
    }),
});
