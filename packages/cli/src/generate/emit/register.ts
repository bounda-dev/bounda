import type { GeneratedFile } from "./paths.ts";
import {
  FORGETTING_READ_MODEL_TYPE_NAME,
  PERSONAL_CATEGORY_TYPE_NAME,
  PORTS_CONFIG_TYPE_NAME,
  RETIRED_PERSONAL_CATEGORY_TYPE_NAME,
  TEST_PORTS_TYPE_NAME,
} from "./types.ts";

export interface EmitRegisterArgs {
  readonly path: string;
}

export interface EmitRegisterFunction {
  (args: EmitRegisterArgs): GeneratedFile;
}

/**
 * Registers the registry type, the types of the `ports` configuration and of `createTestApp`'s
 * `ports`, the names of the categories of personal data, in use and retired, and those of the read
 * models that project the forgetting, with `@bounda-dev/core/register`, so `BoundaApp`, `boot()`
 * and the integrations are typed for the project without a type argument, `defineConfig` and
 * `createTestApp` check the implementation names, `personal({ category })` and `forget` check the
 * categories, and `defineConfig` asks for a forget ledger as the start does.
 */
export const emitRegister: EmitRegisterFunction = ({ path }) => ({
  path,
  content: [
    'import type { registry } from "./registry.ts";',
    `import type { ${FORGETTING_READ_MODEL_TYPE_NAME}, ${PERSONAL_CATEGORY_TYPE_NAME}, ${PORTS_CONFIG_TYPE_NAME}, ${RETIRED_PERSONAL_CATEGORY_TYPE_NAME}, ${TEST_PORTS_TYPE_NAME} } from "./types.ts";`,
    "",
    'declare module "@bounda-dev/core/register" {',
    "  interface Register {",
    "    readonly registry: typeof registry;",
    `    readonly ports: ${PORTS_CONFIG_TYPE_NAME};`,
    `    readonly testPorts: ${TEST_PORTS_TYPE_NAME};`,
    `    readonly personalCategories: ${PERSONAL_CATEGORY_TYPE_NAME};`,
    `    readonly retiredPersonalCategories: ${RETIRED_PERSONAL_CATEGORY_TYPE_NAME};`,
    `    readonly forgettingReadModels: ${FORGETTING_READ_MODEL_TYPE_NAME};`,
    "  }",
    "}",
    "",
  ].join("\n"),
});
