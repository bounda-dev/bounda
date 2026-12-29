import { join } from "node:path";
import type { ProjectModel } from "../model.ts";
import type { GeneratedFile } from "./paths.ts";
import { emitPlusTypes } from "./plus-types.ts";
import { emitRegister } from "./register.ts";
import { emitRegistry } from "./registry.ts";
import { emitTypes, type StateTypeSource } from "./types.ts";

export const GENERATED_DIRECTORY: string = ".bounda";

// The files opt out of the project's ESLint and Biome, so neither needs them excluded by hand.
// ESLint warns about a directive that silences nothing, and `register.d.ts` gives it nothing to.
const ESLINT_OFF = "/* eslint-disable */";
const BIOME_OFF = ["lint", "format", "assist/source/organizeImports"].map(
  (category) => `// biome-ignore-all ${category}: written by bounda generate`,
);

// No final newline: Biome 2.4 reports one in a file whose formatting is off.
const optOut = ({ path, content }: GeneratedFile): GeneratedFile => ({
  path,
  content: [...(path.endsWith(".d.ts") ? [] : [ESLINT_OFF]), ...BIOME_OFF, content.trimEnd()].join(
    "\n",
  ),
});

export interface EmitProjectArgs {
  readonly model: ProjectModel;
  readonly inferredStates?: Readonly<Record<string, StateTypeSource>>;
  /**
   * By aggregate name, from `fingerprintStates`; an aggregate without one gets no
   * `stateFingerprint`, so it cannot take snapshots.
   */
  readonly fingerprints?: Readonly<Record<string, string>>;
}

export interface EmitProjectFunction {
  (args: EmitProjectArgs): readonly GeneratedFile[];
}

export const emitProject: EmitProjectFunction = ({ model, inferredStates, fingerprints = {} }) => {
  const directory = join(model.root, GENERATED_DIRECTORY);
  const typesPath = join(directory, "types.ts");
  return [
    emitRegistry({ model, path: join(directory, "registry.ts"), fingerprints }),
    emitRegister({ path: join(directory, "register.d.ts") }),
    emitTypes({
      model,
      path: typesPath,
      ...(inferredStates === undefined ? {} : { inferredStates }),
    }),
    ...emitPlusTypes({ model, typesPath }),
  ].map(optOut);
};

export type { GeneratedFile } from "./paths.ts";
export { importPath } from "./paths.ts";
export type { EmitPlusTypesArgs, EmitPlusTypesFunction } from "./plus-types.ts";
export { emitPlusTypes, plusTypesPath } from "./plus-types.ts";
export type { EmitRegisterArgs, EmitRegisterFunction } from "./register.ts";
export { emitRegister } from "./register.ts";
export type { EmitRegistryArgs, EmitRegistryFunction } from "./registry.ts";
export { emitRegistry } from "./registry.ts";
export type { EmitTypesArgs, EmitTypesFunction, StateTypeSource } from "./types.ts";
export { emitTypes } from "./types.ts";
