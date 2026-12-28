import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { type Config, masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";
import { postgresql } from "@bounda-dev/postgresql";
import { sqlite } from "@bounda-dev/sqlite";

export const ADAPTERS = ["memory", "sqlite", "postgresql"] as const;

export type AdapterName = (typeof ADAPTERS)[number];

// Where the history is, for every process that opens it.
export interface Target {
  readonly adapter: AdapterName;
  // Holds the SQLite file, the tenant's keys and the forget ledger.
  readonly dir: string;
  // The PostgreSQL server's.
  readonly url?: string;
  readonly masterKey: string;
}

export interface CreateMasterKeyFunction {
  (): string;
}

export const createMasterKey: CreateMasterKeyFunction = () => randomBytes(32).toString("base64");

const location = "eu";

const storageOf = ({ adapter, dir, url }: Target): Config["storage"] => {
  if (adapter === "memory") return memory();
  if (adapter === "sqlite") return sqlite({ path: join(dir, "app.db"), location });
  if (url === undefined) throw new Error("PostgreSQL needs the server's url");
  return postgresql({ url, location });
};

export interface ConfigOfFunction {
  (target: Target): Config;
}

// Every option at its default but the role: nothing projects while the history is written, so each
// read model is one the app gains later.
export const configOf: ConfigOfFunction = (target) => ({
  storage: storageOf(target),
  runtime: {
    role: "web",
    overrides: { product: { snapshot: { every: 100 } } },
    ...(target.adapter === "memory"
      ? {}
      : {
          personalData: {
            keyWrapper: masterKey({ from: "BENCHMARK_MASTER_KEY", location }),
            tenantKeys: sqlite({ path: join(target.dir, "tenant-keys.db"), location }),
            forgetLedger: {
              store: sqlite({ path: join(target.dir, "forget-ledger.db"), location }),
            },
          },
        }),
  },
});

export interface EnvOfFunction {
  (target: Target): { readonly BENCHMARK_MASTER_KEY: string };
}

export const envOf: EnvOfFunction = (target) => ({ BENCHMARK_MASTER_KEY: target.masterKey });
