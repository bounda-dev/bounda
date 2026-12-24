import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { lawsOf } from "../kernel/laws/declared.ts";
import type { PrivacyLaw } from "../modules/law.ts";

const PERSONAL_DATA_FILE = "bounda.personal-data.ts";

export interface LoadPrivacyLawsArgs {
  /**
   * The project's root, where its `bounda.personal-data.ts` is. Defaults to `process.cwd()`.
   */
  readonly root?: string;
}

export interface LoadPrivacyLawsFunction {
  (args?: LoadPrivacyLawsArgs): Promise<readonly PrivacyLaw[]>;
}

/**
 * The privacy laws a project is under, read from its `bounda.personal-data.ts` alone, without the
 * registry or any module of the app: what tooling that takes the configuration alone hands as
 * `laws` to `migrateTables` and the other functions that judge where a configuration keeps its
 * stores, as `bounda migrate` does, so it runs where a module of the app does not import. Resolves
 * to `["gdpr"]` for a project without that file. Rejects with `ConfigurationError` for a `laws`
 * the app's start refuses, in its words, and with what the file throws when it does not import.
 */
export const loadPrivacyLaws: LoadPrivacyLawsFunction = async ({ root = process.cwd() } = {}) => {
  const file = resolve(root, PERSONAL_DATA_FILE);
  try {
    await access(file);
  } catch {
    return lawsOf(undefined).map(({ name }) => name);
  }
  const module: { readonly laws?: unknown } = await import(
    /* @vite-ignore */ pathToFileURL(file).href
  );
  return lawsOf(module as Parameters<typeof lawsOf>[0]).map(({ name }) => name);
};
