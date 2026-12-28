import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { seed } from "./seed.ts";
import { configOf, createMasterKey, envOf, type Target } from "./target.ts";

export const POSTGRESQL_IMAGE = "postgres:17";

// Outlives the containers, so a history is written once: `docker volume rm` it to start anew.
const VOLUME = "bounda-benchmarks";

// Commands run at once, for as many streams.
const POSTGRESQL_CONCURRENCY = 16;

const root = join(import.meta.dirname, "..");

// What the history depends on: another one is written when any of it changes.
const digestOfHistory = (): string => {
  const hash = createHash("sha256");
  const files = globSync("app/domain/**/*.ts", { cwd: root })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.includes("+types/"));
  for (const file of [
    ...files.sort(),
    "bounda.personal-data.ts",
    "src/dataset.ts",
    "src/seed.ts",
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

// Named, so a second run at once fails to start its server rather than open the volume under this
// one's.
const startServer = (): Promise<StartedPostgreSqlContainer> =>
  new PostgreSqlContainer(POSTGRESQL_IMAGE)
    .withName(VOLUME)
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
      await seed({
        config: configOf(target),
        env: envOf(target),
        events,
        concurrency: adapter === "postgresql" ? POSTGRESQL_CONCURRENCY : 1,
      });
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
