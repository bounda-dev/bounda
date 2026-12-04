import {
  DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
  DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
} from "../../config/defaults.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { ForgetLedgerSource } from "./forget-ledger.ts";

export interface DeclaresPersonalDataArgs {
  // Whether the registry marks a field `personal()` or `person()`, anywhere.
  readonly marks: boolean;
  // Whether a read model projects bounda's `PersonalDataForgotten`, removing what it keeps of a
  // person.
  readonly forgets: boolean;
  readonly module: PersonalDataModule | undefined;
}

export interface DeclaresPersonalDataFunction {
  (args: DeclaresPersonalDataArgs): string | null;
}

// What declares personal data in the app, as the start names it, `null` for none.
export const declaresPersonalData: DeclaresPersonalDataFunction = ({ marks, forgets, module }) => {
  if (marks) return "The registry marks fields personal() or person()";
  if (forgets) return "A read model projects PersonalDataForgotten";
  const categories: unknown = module?.categories;
  return typeof categories === "object" && categories !== null && Object.keys(categories).length > 0
    ? "bounda.personal-data.ts declares categories"
    : null;
};

// What declares personal data in an app whose registry declares none, when a set of marks the store
// recorded marked a field `personal()` or `person()`: its events still hold that data.
export const RECORDED_PERSONAL_DATA =
  "The store holds events of types an earlier deploy marked personal() or person()";

export interface WithForgetLedgerInForceArgs {
  readonly config: ResolvedConfig;
  // What `declaresPersonalData` said.
  readonly declared: string | null;
  // The ledger an app that names none keeps, when its data outlives no backup: the storage's own
  // in memory, or a test app's.
  readonly fallback: ForgetLedgerSource | undefined;
}

export interface WithForgetLedgerInForceFunction {
  (args: WithForgetLedgerInForceArgs): ResolvedConfig;
}

// A restored backup brings back whoever was forgotten after it was taken: an app that declares
// personal data keeps the ledger it names, else `fallback`, and is refused with neither.
export const withForgetLedgerInForce: WithForgetLedgerInForceFunction = ({
  config,
  declared,
  fallback,
}) => {
  const { personalData } = config.runtime;
  if (personalData.forgetLedger !== null || declared === null) return config;
  if (fallback === undefined) {
    const formers =
      personalData.formerForgetLedgers.length === 0
        ? ""
        : "; runtime.personalData.formerForgetLedgers only names where entries were kept before";
    throw runtimeText(
      new ConfigurationError(
        `${declared}, so runtime.personalData.forgetLedger is required: without it, a restored backup brings back whoever was forgotten after it was taken. Give it a store apart from the database, such as sqlite({ path: "./ledger/forget-ledger.db" }), durableObjectForgetLedger({ storage }) on Cloudflare, or one from defineForgetLedger${formers}`,
      ),
    );
  }
  return {
    ...config,
    runtime: {
      ...config.runtime,
      personalData: {
        ...personalData,
        forgetLedger: {
          store: fallback,
          reconcileEveryMs: DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
          keepForMs: null,
          timeoutMs: DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
        },
      },
    },
  };
};
