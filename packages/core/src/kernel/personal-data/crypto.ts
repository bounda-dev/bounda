import { codePointOrder } from "../../adapter/sql/order.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type PersonalEnvelope,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { type SealedPlace, sealedElsewhere } from "./sealed-place.ts";

export type { PersonalEnvelope, SealedValue };

export const PERSONAL_KEY_ALGORITHM = "AES-GCM";
const KEY_BITS = 256;
const IV_BYTES = 12;

/**
 * A person's key as the kernel seals and opens with it, with the fingerprint envelopes name it by,
 * and whether a forgetting kept it past it, as the store said when it was read. The key can never
 * be exported: its raw bytes are not reachable from JavaScript.
 */
export interface PersonalKey {
  readonly fingerprint: string;
  readonly cryptoKey: CryptoKey;
  readonly retained: boolean;
  /**
   * For a key a reseal superseded: the fingerprint of the key in its place, which whatever it
   * opens is held under.
   */
  readonly successor?: string;
  /**
   * For a key chosen for a value of a field that waits in another category: that one, which the
   * value goes on being sealed in.
   */
  readonly category?: string;
}

export interface HeldFingerprintFunction {
  (key: Pick<PersonalKey, "fingerprint" | "successor">): string;
}

/**
 * The fingerprint of the key the person holds for what `key` opens: its own, or the key's that
 * took its place.
 */
export const heldFingerprint: HeldFingerprintFunction = (key) => key.successor ?? key.fingerprint;

export interface IsSealedFunction {
  (value: unknown): value is SealedValue;
}

const isNames = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every((name) => typeof name === "string"));

export const isSealed: IsSealedFunction = (value): value is SealedValue => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const envelope: unknown = Reflect.get(value, "$personal");
  return (
    keys.length === 1 &&
    keys[0] === "$personal" &&
    typeof envelope === "object" &&
    envelope !== null &&
    typeof Reflect.get(envelope, "person") === "string" &&
    ["string", "undefined"].includes(typeof Reflect.get(envelope, "category")) &&
    isNames(Reflect.get(envelope, "before")) &&
    typeof Reflect.get(envelope, "key") === "string" &&
    typeof Reflect.get(envelope, "iv") === "string" &&
    typeof Reflect.get(envelope, "data") === "string"
  );
};

// Where the first envelope is, at any depth, `null` without one.
const pathToSealed = (value: unknown): readonly (string | number)[] | null => {
  if (typeof value !== "object" || value === null) return null;
  if (isSealed(value)) return [];
  for (const [name, inner] of Object.entries(value)) {
    const path = pathToSealed(inner);
    if (path !== null) return [Array.isArray(value) ? Number(name) : name, ...path];
  }
  return null;
};

export interface HoldsSealedFunction {
  (payload: Record<string, unknown>): boolean;
}

export const holdsSealed: HoldsSealedFunction = (payload) => {
  for (const field in payload) {
    if (isSealed(payload[field])) return true;
  }
  return false;
};

export interface RefuseSealedArgs {
  readonly payload: Record<string, unknown>;
  /**
   * What is being stored, for the message: `Event OrderPlaced of order:o-1`.
   */
  readonly subject: string;
  readonly writer: "handler" | "caller";
}

export interface RefuseSealedFunction {
  (args: RefuseSealedArgs): void;
}

/**
 * Throws `ValidationError` when the payload holds an envelope, at any depth. What the kernel reads
 * is opened by its shape, whatever the schema marks, so a handler or caller must never write one: it
 * would read back as `null`, or not at all, and a reseal would wait at it.
 */
export const refuseSealed: RefuseSealedFunction = ({ payload, subject, writer }) => {
  const path = pathToSealed(payload);
  if (path === null) return;
  throw new ValidationError(
    `${subject} carries a sealed value in "${path.join(".")}": personal fields are sealed by the runtime, never by a ${writer}`,
    [{ path, message: "Expected a value, not an envelope" }],
  );
};

export interface ToBase64Function {
  (bytes: Uint8Array): string;
}

export const toBase64: ToBase64Function = (bytes) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export interface FromBase64Function {
  (text: string): Uint8Array<ArrayBuffer>;
}

export const fromBase64: FromBase64Function = (text) =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

/**
 * The usages every personal key is created or imported with: the fingerprint is computed by
 * encrypting, so even a key only ever used to open needs both.
 */
export const PERSONAL_KEY_USAGES: readonly KeyUsage[] = ["encrypt", "decrypt"];

// The fingerprint's nonce. Every nonce `seal` draws has its top bit set, so no value is ever
// encrypted under this one: the fingerprint is the encryption of a block nothing else uses.
const FINGERPRINT_IV = new Uint8Array(IV_BYTES);
const SEAL_IV_MARK = 0x80;

export interface FingerprintOfFunction {
  (key: CryptoKey): Promise<string>;
}

/**
 * What names a key in envelopes and in the key store, in base64: the AES-GCM tag of nothing under
 * a nonce reserved for it, a key check value. It reveals nothing of the key and is computed from
 * the key itself, so a key that can never be exported is fingerprinted, and checked against its
 * fingerprint, all the same.
 */
export const fingerprintOf: FingerprintOfFunction = async (key) =>
  toBase64(
    new Uint8Array(
      await crypto.subtle.encrypt(
        { name: PERSONAL_KEY_ALGORITHM, iv: FINGERPRINT_IV },
        key,
        new Uint8Array(),
      ),
    ),
  );

export interface GenerateWrappableKeyFunction {
  (): Promise<CryptoKey>;
}

/**
 * A fresh key that can be exported, so it can be wrapped: never used to seal, never kept past
 * wrapping it.
 */
export const generateWrappableKey: GenerateWrappableKeyFunction = async () =>
  crypto.subtle.generateKey({ name: PERSONAL_KEY_ALGORITHM, length: KEY_BITS }, true, [
    ...PERSONAL_KEY_USAGES,
  ]);

export interface CreateDisposableKeyFunction {
  (): Promise<PersonalKey>;
}

/**
 * A fresh key no store keeps, which cannot be exported: what is sealed under it can never be
 * opened once it is let go.
 */
export const createDisposableKey: CreateDisposableKeyFunction = async () => {
  const cryptoKey = await crypto.subtle.generateKey(
    { name: PERSONAL_KEY_ALGORITHM, length: KEY_BITS },
    false,
    [...PERSONAL_KEY_USAGES],
  );
  return { fingerprint: await fingerprintOf(cryptoKey), cryptoKey, retained: false };
};

/**
 * What a key is for: a person's or the database's, which seals and opens values, or a tenant's,
 * which only wraps and unwraps those.
 */
export type KeyKind = "personal" | "tenant";

export const TENANT_KEY_ALGORITHM = "AES-KW";

/**
 * The usages of a tenant key: it never seals a value, only wraps the keys that do.
 */
export const TENANT_KEY_USAGES: readonly KeyUsage[] = ["wrapKey", "unwrapKey"];

export interface KeyAlgorithmOfFunction {
  (kind: KeyKind): { readonly name: string; readonly usages: readonly KeyUsage[] };
}

export const keyAlgorithmOf: KeyAlgorithmOfFunction = (kind) =>
  kind === "tenant"
    ? { name: TENANT_KEY_ALGORITHM, usages: TENANT_KEY_USAGES }
    : { name: PERSONAL_KEY_ALGORITHM, usages: PERSONAL_KEY_USAGES };

export interface ImportRawKeyArgs {
  /**
   * Zeroed once imported, imported or not.
   */
  readonly raw: Uint8Array;
  readonly extractable: boolean;
  /**
   * Defaults to `"personal"`.
   */
  readonly kind?: KeyKind;
}

export interface ImportRawKeyFunction {
  (args: ImportRawKeyArgs): Promise<CryptoKey>;
}

export const importRawKey: ImportRawKeyFunction = async ({
  raw,
  extractable,
  kind = "personal",
}) => {
  const copy = Uint8Array.from(raw);
  const { name, usages } = keyAlgorithmOf(kind);
  try {
    return await crypto.subtle.importKey("raw", copy, name, extractable, [...usages]);
  } finally {
    copy.fill(0);
    raw.fill(0);
  }
};

export interface GenerateWrappableTenantKeyFunction {
  (): Promise<CryptoKey>;
}

/**
 * A fresh tenant key that can be exported, so the master key can wrap it: never used to wrap a
 * key, never kept past wrapping it.
 */
export const generateWrappableTenantKey: GenerateWrappableTenantKeyFunction = async () =>
  crypto.subtle.generateKey({ name: TENANT_KEY_ALGORITHM, length: KEY_BITS }, true, [
    ...TENANT_KEY_USAGES,
  ]);

// What a tenant key's check value wraps: a key every byte of which is zero, which nothing else uses.
const CHECK_KEY_BYTES = 16;

export interface TenantFingerprintOfFunction {
  (key: CryptoKey): Promise<string>;
}

/**
 * A tenant key's check value, in base64: the AES-KW wrapping of a key of zeroes, which reveals
 * nothing of the key and is computed from the key itself, so one that can never be exported is
 * checked all the same.
 */
// A public constant, imported once a process: no secret goes through it.
let checkKey: Promise<CryptoKey> | null = null;

export const tenantFingerprintOf: TenantFingerprintOfFunction = async (key) => {
  checkKey ??= crypto.subtle.importKey(
    "raw",
    new Uint8Array(CHECK_KEY_BYTES),
    PERSONAL_KEY_ALGORITHM,
    true,
    ["encrypt"],
  );
  return toBase64(
    new Uint8Array(await crypto.subtle.wrapKey("raw", await checkKey, key, TENANT_KEY_ALGORITHM)),
  );
};

export interface WrapUnderTenantKeyFunction {
  (key: CryptoKey, tenantKey: CryptoKey): Promise<Uint8Array>;
}

/**
 * `key`, which must be exportable, wrapped under a tenant key by WebCrypto: its raw bytes never
 * reach JavaScript.
 */
export const wrapUnderTenantKey: WrapUnderTenantKeyFunction = async (key, tenantKey) =>
  new Uint8Array(await crypto.subtle.wrapKey("raw", key, tenantKey, TENANT_KEY_ALGORITHM));

export interface UnwrapUnderTenantKeyArgs {
  readonly wrapped: Uint8Array;
  readonly tenantKey: CryptoKey;
  /**
   * Only to wrap the key again; a key to seal and open with never is.
   */
  readonly extractable?: boolean;
  /**
   * A key to seal and open with, the default, or a base keys are derived from.
   */
  readonly as?: "seal" | "derivation";
}

export interface UnwrapUnderTenantKeyFunction {
  (args: UnwrapUnderTenantKeyArgs): Promise<CryptoKey>;
}

export const unwrapUnderTenantKey: UnwrapUnderTenantKeyFunction = async ({
  wrapped,
  tenantKey,
  extractable = false,
  as = "seal",
}) =>
  as === "derivation"
    ? crypto.subtle.unwrapKey(
        "raw",
        Uint8Array.from(wrapped),
        tenantKey,
        TENANT_KEY_ALGORITHM,
        "HKDF",
        false,
        ["deriveKey"],
      )
    : crypto.subtle.unwrapKey(
        "raw",
        Uint8Array.from(wrapped),
        tenantKey,
        TENANT_KEY_ALGORITHM,
        PERSONAL_KEY_ALGORITHM,
        extractable,
        [...PERSONAL_KEY_USAGES],
      );

export interface WithRawKeyFunction {
  <T>(key: CryptoKey, use: (raw: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T>;
}

/**
 * Runs `use` on the raw bytes of an exportable key, and zeroes them once it settles.
 */
export const withRawKey: WithRawKeyFunction = async (key, use) => {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  try {
    return await use(raw);
  } finally {
    raw.fill(0);
  }
};

export interface AsReadFunction {
  <Value>(value: Value): Value | string;
}

/**
 * A text as every database gives it back, any other value as it is: SQLite cuts one at its first
 * NUL, and UTF-8 keeps no lone surrogate. An id of either is bound, and compared, as it will be read.
 */
export const asRead: AsReadFunction = (value) =>
  typeof value === "string" ? (value.split("\0", 1)[0] as string).toWellFormed() : value;

// What a value is authenticated with beside itself: where it is kept, and all its envelope says of
// it but the key, which opens nothing it did not seal. Nothing of it is stored: whoever opens the
// value says where they found it.
const boundTo = (
  place: SealedPlace,
  {
    person,
    category,
    redacted,
    before = [],
  }: Pick<PersonalEnvelope, "person" | "category" | "before"> & { readonly redacted?: boolean },
): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(
    JSON.stringify([
      place.map(asRead),
      person,
      category ?? DEFAULT_PERSONAL_CATEGORY,
      redacted === true,
      ...(before.length === 0 ? [] : [before]),
    ]),
  );

export interface SealArgs {
  readonly key: PersonalKey;
  /**
   * Where the value is kept: it opens nowhere else.
   */
  readonly place: SealedPlace;
  readonly person: string;
  readonly category: string;
  readonly value: unknown;
  // For a redaction, whose key is let go at once: the envelope says the value is gone for good.
  readonly redacted?: boolean;
  // Every category the value, or what it is made of, was sealed in until now, `category` or not:
  // once sealed anew, nothing else tells.
  readonly sealedIn?: readonly string[] | undefined;
}

export interface SealFunction {
  (args: SealArgs): Promise<SealedValue>;
}

/**
 * Encrypts `value` as JSON, under a nonce of its own, so equal values never store alike, and never
 * the fingerprint's. The value is bound to `place`, to its person and to its category, so its
 * envelope opens only there and only as it was sealed. The envelope names the category unless it is
 * the default one.
 */
export const seal: SealFunction = async ({
  key,
  place,
  person,
  category,
  value,
  redacted = false,
  sealedIn = [],
}) => {
  const before = [...new Set(sealedIn)].filter((name) => name !== category).sort(codePointOrder);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  iv[0] = (iv[0] ?? 0) | SEAL_IV_MARK;
  const encrypted = await crypto.subtle.encrypt(
    {
      name: PERSONAL_KEY_ALGORITHM,
      iv,
      additionalData: boundTo(place, { person, category, redacted, before }),
    },
    key.cryptoKey,
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const envelope: PersonalEnvelope = {
    person,
    ...(category === DEFAULT_PERSONAL_CATEGORY ? {} : { category }),
    key: key.fingerprint,
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(encrypted)),
    ...(redacted ? { redacted: true } : {}),
    ...(before.length === 0 ? {} : { before }),
  };
  return { $personal: envelope };
};

export interface UnsealArgs {
  readonly key: PersonalKey | null;
  readonly sealed: SealedValue;
  /**
   * Where the value was found.
   */
  readonly place: SealedPlace;
  /**
   * Whom the record that holds the value names: it opens for nobody else.
   */
  readonly named: readonly string[];
}

export interface UnsealFunction {
  (args: UnsealArgs): Promise<unknown>;
}

export interface CategoryOfFunction {
  (sealed: SealedValue): string;
}

export const categoryOf: CategoryOfFunction = ({ $personal }) =>
  $personal.category ?? DEFAULT_PERSONAL_CATEGORY;

export interface CategoriesSealedInFunction {
  (sealed: SealedValue): readonly string[];
}

/**
 * Every category the value, or what it was made of, was ever sealed in, the one it is in included.
 */
export const categoriesSealedIn: CategoriesSealedInFunction = (sealed) => [
  categoryOf(sealed),
  ...(sealed.$personal.before ?? []),
];

/**
 * `null` without a key, or with one the value was not sealed under: the person was forgotten,
 * and may have been given a new key since. Throws `SealedElsewhereError` for a value the key
 * should open and does not, sealed elsewhere or altered since, and for one sealed for someone its
 * record does not name.
 */
export const unseal: UnsealFunction = async ({
  key,
  sealed: { $personal: envelope },
  place,
  named,
}) => {
  if (key === null || key.fingerprint !== envelope.key) return null;
  if (!named.some((person) => asRead(person) === asRead(envelope.person)))
    throw sealedElsewhere(place);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await crypto.subtle.decrypt(
      {
        name: PERSONAL_KEY_ALGORITHM,
        iv: fromBase64(envelope.iv),
        additionalData: boundTo(place, envelope),
      },
      key.cryptoKey,
      fromBase64(envelope.data),
    );
  } catch (cause) {
    throw sealedElsewhere(place, cause);
  }
  return JSON.parse(new TextDecoder().decode(decrypted)) as unknown;
};
