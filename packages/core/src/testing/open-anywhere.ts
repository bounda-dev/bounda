import type { SealedValue } from "../adapter/storage/personal-key-store.ts";
import {
  fromBase64,
  PERSONAL_KEY_ALGORITHM,
  type PersonalKey,
} from "../kernel/personal-data/crypto.ts";

// What AES-GCM appends to what it encrypts.
const TAG_BYTES = 16;

export interface OpenAnywhereFunction {
  (key: PersonalKey, sealed: SealedValue): Promise<unknown>;
}

/**
 * What an envelope holds wherever it is kept, which the runtime never reads: for a search, a value
 * is readable while its key is held, in its own place or copied out of it. AES-GCM encrypts by
 * combining the text with a stream its key and nonce alone give, so encrypting again gives the text
 * back; it checks neither the place nor that nothing was altered.
 */
export const openAnywhere: OpenAnywhereFunction = async (key, { $personal: { iv, data } }) => {
  const text = await crypto.subtle.encrypt(
    { name: PERSONAL_KEY_ALGORITHM, iv: fromBase64(iv) },
    key.cryptoKey,
    fromBase64(data).slice(0, -TAG_BYTES),
  );
  return JSON.parse(new TextDecoder().decode(text.slice(0, -TAG_BYTES))) as unknown;
};
