import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import core from "@bounda-dev/core/package.json" with { type: "json" };
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { seed } from "./seed.ts";
import { configOf, createMasterKey, envOf, type Target } from "./target.ts";

export const POSTGRESQL_IMAGE = "postgres:17";

const root = join(import.meta.dirname, "..");

// Outlives the containers, so a history is written once. The keys that open it are in this
// checkout, so another one has a volume of its own.
export const VOLUME: string = `bounda-benchmarks-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;

// What the history depends on: another one is written when any of it changes. The version stands for
// how `core` stores it, which a branch may change under the same one.
const digestOfHistory = (): string => {
  const hash = createHash("sha256").update(core.version);
  const files = globSync("app/domain/**/*.ts", { cwd: root })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.includes("+types/"));
  for (const file of [
    ...files.sort(),
    "bounda.personal-data.ts",
    "src/dataset.ts",
    "src/seed.ts",
    "src/target.ts",
  ]) {
    hash.update(file).update(readFileSync(join(root, file)));
  }
  return hash.digest("hex").slice(0, 12);
};

export interface History {
  readonly target: Target;
  readonly close: () => Promise<void>;
}

export interface OpenHistoryArgs {
  readonly adapter: "sqlite" | "postgresql";
  readonly events: number;
  readonly log: (line: string) => void;
}

export interface OpenHistoryFunction {
  (args: OpenHistoryArgs): Promise<History>;
}

const psql = async (
  container: StartedPostgreSqlContainer,
  database: string,
  statement: string,
): Promise<void> => {
  const { exitCode, output } = await container.exec([
    ...["psql", "-v", "ON_ERROR_STOP=1", "-U", container.getUsername()],
    ...["-d", database, "-c", statement],
  ]);
  if (exitCode !== 0) throw new Error(`psql failed on ${statement}: ${output}`);
};

const startServer = (): Promise<StartedPostgreSqlContainer> =>
  new PostgreSqlContainer(POSTGRESQL_IMAGE)
    .withBindMounts([{ source: VOLUME, target: "/var/lib/postgresql/data" }])
    .start();

// Opens the history of that many events on the adapter, written by an earlier run or now.
export const openHistory: OpenHistoryFunction = async ({ adapter, events, log }) => {
  const name = `${adapter}_${events}_${digestOfHistory()}`;
  const dir = join(root, "data", name);
  // Written last, so a history a run left halfway is written again from the start.
  const complete = join(dir, "complete.json");
  const container = adapter === "postgresql" ? await startServer() : null;
  try {
    const known = existsSync(complete)
      ? (JSON.parse(readFileSync(complete, "utf8")) as { readonly masterKey: string })
      : null;
    const masterKey = known?.masterKey ?? createMasterKey();
    const url = container === null ? null : new URL(container.getConnectionUri());
    if (url !== null) url.pathname = `/${name}`;
    const target: Target = {
      adapter,
      dir,
      masterKey,
      ...(url === null ? {} : { url: url.toString() }),
    };
    if (known === null) {
      log(`Writing ${events} events on ${adapter}, once: later runs read them again`);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      if (container !== null) {
        await psql(container, "postgres", `DROP DATABASE IF EXISTS "${name}"`);
        await psql(container, "postgres", `CREATE DATABASE "${name}"`);
      }
      await seed({ config: configOf(target), env: envOf(target), events });
      // So no autovacuum of what was just written runs under a measurement.
      if (container !== null) await psql(container, name, "VACUUM (ANALYZE)");
      writeFileSync(complete, JSON.stringify({ masterKey }));
    }
    return { target, close: async () => void (await container?.stop()) };
  } catch (error) {
    await container?.stop();
    throw error;
  }
};
