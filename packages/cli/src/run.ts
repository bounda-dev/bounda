import { createReadStream, readFileSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type CapturedFailure,
  checkActor,
  DEFAULT_SAMPLES_PER_VERSION,
  DEFAULT_TENANT,
  type DeadLetterKind,
  type DeadLetterStatus,
  errorFields,
  inspectTenantKeys,
  isUnreadable,
  type ListDeadLettersArgs,
  type Logger,
  listForgetLedgerTenants,
  listStrandedForgetLedgerEntries,
  listTenants,
  MAX_ACTOR_LENGTH,
  migrateTables,
  type PersonalDataExportLaws,
  type PersonalDataInventoryLaws,
  type PrivacyLaw,
  type PrunedTenantForgetLedger,
  parseDuration,
  personalDataExportJson,
  personalDataInventory,
  privacyLawsOf,
  pruneTenantForgetLedger,
  RESTRICTION_GROUNDS,
  type Registry,
  type RestrictionGround,
  type RestrictionNotice,
  readTenantExport,
  rebuildReadModel,
  removeStaleTenantKeys,
  resolveErrorText,
  rewrapTenantKeys,
  type SubscriberFailure,
  serializeStoredSamples,
  type TenantExportPart,
  tenantExportJsonLines,
  unreadableParts,
  ValidationError,
  withEncryptedFiles,
  withErrorText,
} from "@bounda-dev/core";
import {
  type AdapterDefinition,
  type FileEncryptionState,
  isAdapter,
  type Storage,
} from "@bounda-dev/core/adapter";
import type { Config, ErrorText, ProjectConfig } from "@bounda-dev/core/config";
import {
  type BootReaderArgs,
  boot,
  bootReader,
  createConsoleLogger,
  type LoadedProject,
  loadPrivacyLaws,
  loadProject,
} from "@bounda-dev/core/node";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { formatLetter, formatRetried } from "./dead-letter-output.ts";
import { formatPersonalDataChanges } from "./declaration-output.ts";
import { formatTenantExportCounts, writeToFile, writeToOutput } from "./export-output.ts";
import { parseForgetList, parseSince, readForgotten, type Since } from "./forgotten.ts";
import { AUDIT_FILE, PERSONAL_DATA_FILE, SOURCE_DIRECTORIES } from "./generate/discover.ts";
import { generateProject } from "./generate/generate.ts";
import { ConventionError } from "./generate/problems.ts";
import { watchFromFirstRun } from "./generate/watch.ts";
import { formatInventory, formatInventoryMarkdown } from "./inventory-output.ts";
import {
  formatApplied,
  formatAppliedCount,
  formatLedgerLine,
  parseLedgerEntries,
} from "./ledger-entries.ts";
import { parseRedactionList } from "./redaction-list.ts";
import { formatConventionError, formatReport, formatWarnings } from "./reporter.ts";
import { formatOutcome, isCapturedFailure, reproductionTest } from "./reproduction-test.ts";
import {
  formatFiles,
  formatRecipients,
  formatRestored,
  formatSchema,
  formatStatus,
} from "./status-output.ts";
import {
  formatKeyCopiesLeft,
  formatRemovedCopy,
  formatTenantKeysStatus,
  tenantKeysStatusJson,
} from "./tenant-key-output.ts";
import { standInWorkersRuntime } from "./workers-runtime.ts";

export interface Output {
  // `false`, as a Node stream answers, when it holds more than it should until it drains.
  write(text: string): unknown;
}

export interface RunCliArgs {
  // The arguments after the program name: `["generate", "--watch"]`.
  readonly argv: readonly string[];
  readonly cwd: string;
  // What a command prints as its result. Everything else, the app's log lines included, goes to
  // `stderr`, so a result piped into another program is never mixed with them.
  readonly stdout: Output;
  readonly stderr: Output;
  readonly signal?: AbortSignal;
}

export interface RunCliFunction {
  (args: RunCliArgs): Promise<number>;
}

export const EXIT_OK: number = 0;
export const EXIT_CONVENTION: number = 1;
export const EXIT_FAILURE: number = 2;

interface GenerateOptions {
  readonly root?: string;
  readonly appDir: string;
  readonly tsconfig?: string;
  readonly infer: boolean;
  readonly watch: boolean;
}

const version = (): string => {
  const packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { readonly version: string };
  return packageJson.version;
};

const line = (output: Output, text: string): void => {
  if (text.length > 0) output.write(`${text}\n`);
};

const runGenerate = async (
  options: GenerateOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const root = resolve(cwd, options.root ?? ".");
  try {
    const report = await generateProject({
      root,
      appDir: options.appDir,
      inferState: options.infer,
      ...(options.tsconfig === undefined ? {} : { tsconfigPath: resolve(root, options.tsconfig) }),
    });
    line(stderr, formatWarnings(report));
    line(stdout, formatReport({ report, root }));
    return EXIT_OK;
  } catch (error) {
    if (error instanceof ConventionError) {
      line(stderr, formatConventionError({ error, root }));
      return EXIT_CONVENTION;
    }
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
};

const logTo = (stderr: Output): Logger => createConsoleLogger({ stream: stderr });

// `process.env` is read once `load` has loaded `.env` and checked `BOUNDA_ERROR_TEXT`.
const errorTextArgs = (options: ProjectOptions, config: Config) => ({
  forced: options.errorText ? ("include" as const) : undefined,
  env: process.env,
  config,
});

const rootOf = (options: Pick<ProjectOptions, "root">, cwd: string): string =>
  resolve(cwd, options.root ?? ".");

// Only the configuration is read: the tables are migrated before any app of this release starts.
const NO_REGISTRY: Registry = { aggregates: {}, readModels: {} };

// The laws a command that reads the configuration alone judges it under, where it keeps each
// store: those `bounda.personal-data.ts` names, read without any other module of the app, so the
// command runs where one of them does not import. `undefined` once the failure is printed.
const loadLaws = async (
  options: Pick<ProjectOptions, "root">,
  cwd: string,
  stderr: Output,
): Promise<readonly PrivacyLaw[] | undefined> => {
  try {
    return await loadPrivacyLaws({ root: rootOf(options, cwd) });
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};

// What fails while the project's modules load, or a `BOUNDA_ERROR_TEXT` it does not know, tells of
// files, exports and settings, never of data a handler read, so it is printed in full.
const load = async (
  options: ProjectOptions,
  cwd: string,
  logger: Logger,
  stderr: Output,
  { registry }: { readonly registry?: Registry } = {},
): Promise<Awaited<ReturnType<typeof loadProject>> | undefined> => {
  try {
    const project = await loadProject({
      root: rootOf(options, cwd),
      configPath: options.config,
      registryPath: options.registry,
      ...(registry === undefined ? {} : { registry }),
      logger,
      ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
    });
    resolveErrorText({ env: process.env });
    return project;
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};

const ERROR_TEXT_HINT =
  "its message may quote personal data: run again with --error-text to print it";

// A handler's error may quote personal data, and stderr often ends in a log: its message is
// printed only as the runtime would log it.
const failed = (stderr: Output, error: unknown, errorText: ErrorText): typeof EXIT_FAILURE => {
  const { errorName, errorCode, errorMessage } = errorFields({ error, errorText });
  line(
    stderr,
    errorMessage === undefined
      ? `error: ${errorName}${errorCode === undefined ? "" : ` (${errorCode})`}; ${ERROR_TEXT_HINT}`
      : `error: ${errorMessage}`,
  );
  return EXIT_FAILURE;
};

// What a command that opens the store says on a Durable Object's, which only the object opens,
// instead of the app's own refusal of a definition without factories.
const REACH_THROUGH_A_WORKER =
  "The storage is opened only by its host, as a Durable Object's is: reach it from a Worker through connect(tenantStub({ config, env, tenant })) from @bounda-dev/cloudflare";
const NO_CALL_FROM_A_WORKER =
  "The storage is opened only by its host, as a Durable Object's is, and no call from a Worker does this";
const RESTORED_BY_ITS_OBJECT =
  "The storage is opened only by its host, as a Durable Object's is: restore it inside the object with ctx.storage.onNextSessionRestoreBookmark, then ctx.abort(), and the object restarts on the restored storage and forgets again whoever it brought back (https://docs.bounda.dev/guides/backups/#restoring)";
const MIGRATED_BY_ITS_OBJECT =
  "The storage is opened only by its host, as a Durable Object's is, and the object migrates its own tables the first time it starts on the new code: deploying it is the migration";
const NO_FILE_TO_REKEY =
  "The storage is opened only by its host, as a Durable Object's is, and is no database file encrypted under the tenant's keys: there is nothing to rekey";

interface OutsideItsHost {
  readonly refusal?: string;
  readonly registry?: Registry;
}

// A Cloudflare project loads, so its storage is refused with `refusal`; `undefined` once printed.
const loadOutsideItsHost = async (
  options: ProjectOptions,
  cwd: string,
  logger: Logger,
  stderr: Output,
  { refusal = REACH_THROUGH_A_WORKER, registry }: OutsideItsHost = {},
): Promise<Awaited<ReturnType<typeof loadProject>> | undefined> => {
  standInWorkersRuntime();
  const project = await load(
    options,
    cwd,
    logger,
    stderr,
    registry === undefined ? {} : { registry },
  );
  if (project === undefined) return undefined;
  const { storage } = project.config;
  if (!isAdapter(storage) && storage.name === "cloudflare") {
    line(stderr, `error: ${refusal}`);
    return undefined;
  }
  return project;
};

const runRebuild = async (
  readModel: string,
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const logger = logTo(stderr);
  const project = await loadOutsideItsHost(options, cwd, logger, stderr);
  if (project === undefined) return EXIT_FAILURE;
  try {
    const { tenant: _tenant, ...loaded } = project;
    const result = await rebuildReadModel({
      ...loaded,
      config: withErrorText(errorTextArgs(options, project.config)),
      env: process.env,
      name: readModel,
      logger,
      ...(project.tenant === undefined ? {} : { tenant: project.tenant }),
      ...(options.actor === undefined ? {} : { actor: options.actor }),
    });
    line(
      stdout,
      `rebuilt read model "${readModel}": ${result.events} events, checkpoint at position ${result.position}`,
    );
    return EXIT_OK;
  } catch (error) {
    return failed(stderr, error, resolveErrorText(errorTextArgs(options, project.config)));
  }
};

interface ProjectOptions {
  readonly root?: string;
  readonly config: string;
  readonly registry: string;
  readonly errorText: boolean;
  readonly tenant?: string;
}

interface ActingOptions extends ProjectOptions {
  readonly actor?: string;
}

interface ListDeadLettersOptions extends ActingOptions {
  readonly kind?: string;
  readonly status?: string;
  readonly handler?: string;
  readonly limit?: number;
  readonly json: boolean;
}

type App = Awaited<ReturnType<typeof boot>>;
type Reader = Awaited<ReturnType<typeof bootReader>>;

// Whether an app of the tenant `--tenant` names may start. With one configuration for every tenant,
// the start would give the database of an app that names none to whatever name the command line
// has, and that app would not start again: only an app, or `BOUNDA_TENANT`, names it first.
const mayServe = async (
  { config: { storage, runtime }, projectConfig }: LoadedProject,
  named: string | undefined,
  reads: boolean,
): Promise<boolean> => {
  if (
    named === undefined ||
    named === process.env.BOUNDA_TENANT?.trim() ||
    typeof projectConfig === "function" ||
    runtime?.personalData?.keyWrapper !== undefined ||
    !isAdapter(storage) ||
    storage.ephemeralKeys !== undefined
  ) {
    return true;
  }
  const opened = await (reads ? storage.readOnly() : storage).createStorage();
  try {
    return (await opened.tenancy.get()) !== null;
  } finally {
    await opened.close();
  }
};

interface HowOpened<Opened> {
  readonly open: (args: BootReaderArgs) => Promise<Opened>;
  // Whether it opens the project's stores only to read them.
  readonly reads: boolean;
}

const withOpened = async <Opened extends Pick<App, "stop">, T>(
  { open, reads }: HowOpened<Opened>,
  options: ProjectOptions,
  cwd: string,
  stderr: Output,
  work: (app: Opened, errorText: ErrorText) => Promise<T>,
  refusal: string = REACH_THROUGH_A_WORKER,
): Promise<T | typeof EXIT_FAILURE> => {
  const logger = logTo(stderr);
  const project = await loadOutsideItsHost(options, cwd, logger, stderr, { refusal });
  if (project === undefined) return EXIT_FAILURE;
  const errorText = resolveErrorText(errorTextArgs(options, project.config));
  let app: Opened | undefined;
  try {
    let { tenant } = project;
    if (!(await mayServe(project, options.tenant, reads))) {
      if (tenant !== DEFAULT_TENANT || process.env.BOUNDA_TENANT?.trim()) {
        line(
          stderr,
          `error: No app has served tenant ${tenant} from this database: bounda.config.ts is not a function of the tenant, so name the tenant its app serves, the one BOUNDA_TENANT gives it or else ${DEFAULT_TENANT}`,
        );
        return EXIT_FAILURE;
      }
      // The tenant of an app that names none, served without giving it the database.
      tenant = undefined;
    }
    app = await open({
      root: rootOf(options, cwd),
      // The whole project, so forgetting a tenant reaches every tenant key store it can name.
      config: project.projectConfig,
      tenants: project.tenants,
      ...(options.errorText ? { errorText: "include" as const } : {}),
      registry: project.registry,
      loadEnv: false,
      logger,
      ...(tenant === undefined ? {} : { tenant }),
    });
    return await work(app, errorText);
  } catch (error) {
    return failed(stderr, error, errorText);
  } finally {
    await app?.stop();
  }
};

type WithOpened<Opened> = <T>(
  options: ProjectOptions,
  cwd: string,
  stderr: Output,
  work: (app: Opened, errorText: ErrorText) => Promise<T>,
  refusal?: string,
) => Promise<T | typeof EXIT_FAILURE>;

// The app, started: what it writes as it starts is this command's to write too.
const withApp: WithOpened<App> = (...args) =>
  withOpened({ open: (given) => boot({ ...given, signals: false }), reads: false }, ...args);

// For a command that only looks, and writes nothing: run with code not deployed yet, it would leave
// what the deployed app refuses to start on.
const withReader: WithOpened<Reader> = (...args) =>
  withOpened({ open: bootReader, reads: true }, ...args);

const actingAs = <Acting>(
  app: Acting & { as(actor: string): Acting },
  { actor }: ActingOptions,
): Acting => (actor === undefined ? app : app.as(actor));

const parseActor = (value: string): string => {
  try {
    checkActor(value);
  } catch {
    throw new InvalidArgumentError(
      `expected the id of who acts, of 1 to ${MAX_ACTOR_LENGTH} characters`,
    );
  }
  return value;
};

const parsePerVersion = (value: string): number => {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || value.trim() === "") {
    throw new InvalidArgumentError("expected a whole number of samples, 1 or more");
  }
  return count;
};

const parseLimit = (value: string): number => {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 0 || value.trim() === "") {
    throw new InvalidArgumentError("expected a whole number of letters, 0 or more");
  }
  return limit;
};

const listFilters = (options: ListDeadLettersOptions): ListDeadLettersArgs => ({
  ...(options.kind === undefined ? {} : { kind: options.kind as DeadLetterKind }),
  ...(options.status === undefined ? {} : { status: options.status as DeadLetterStatus }),
  ...(options.handler === undefined ? {} : { handler: options.handler }),
  ...(options.limit === undefined ? {} : { limit: options.limit }),
});

const runListDeadLetters = (
  options: ListDeadLettersOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(options, cwd, stderr, async (app) => {
    const letters = await actingAs(app, options).deadLetters.list(listFilters(options));
    if (options.json) {
      line(stdout, JSON.stringify(letters, null, 2));
    } else if (letters.length === 0) {
      line(stdout, "no dead letters");
    } else {
      for (const letter of letters) line(stdout, formatLetter(letter));
      line(stdout, `${letters.length} dead letter${letters.length === 1 ? "" : "s"}`);
    }
    return EXIT_OK;
  });

const runRetryDeadLetter = (
  id: string,
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    line(stdout, formatRetried(await actingAs(app, options).deadLetters.retry(id)));
    return EXIT_OK;
  });

const runDiscardDeadLetter = (
  id: string,
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const letter = await actingAs(app, options).deadLetters.discard(id);
    line(
      stdout,
      `discarded dead letter ${id}: ${letter.kind} ${letter.handler} for ${letter.eventType}`,
    );
    return EXIT_OK;
  });

// Each `--law`, in the order given: commander hands each the list so far, none before the first.
const eachLaw = (law: string, laws: readonly string[] = []): readonly string[] => [...laws, law];

// What a refusal of the laws asked says at the command line, where they are `--law`: the function
// refuses in words that name the function. `undefined` for any other error.
const lawFlagRefusal = (error: unknown): string | undefined => {
  if (!(error instanceof ValidationError)) return undefined;
  const [issue, ...others] = error.issues;
  return issue !== undefined && others.length === 0 && issue.path.join() === "laws"
    ? `--law takes ${issue.message.replace(/^Expected /, "")}`
    : undefined;
};

interface ExportOptions extends ActingOptions {
  readonly output?: string;
  readonly includeWithheld: boolean;
  // None leaves the app's own law, where it is under one.
  readonly law?: readonly string[];
}

// Written as it is read, whatever the person's history: what they asked for, where the operator
// sends it.
const runExport = (
  personId: string,
  options: ExportOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(options, cwd, stderr, async (app) => {
    let streamed: Awaited<ReturnType<Reader["streamPersonalData"]>>;
    try {
      streamed = await actingAs(app, options).streamPersonalData(personId, {
        includeWithheld: options.includeWithheld,
        // What is no law of the app is the app's to refuse.
        ...(options.law === undefined ? {} : { laws: options.law as PersonalDataExportLaws }),
      });
    } catch (error) {
      const refusal = lawFlagRefusal(error);
      if (refusal === undefined) throw error;
      line(stderr, `error: ${refusal}`);
      return EXIT_FAILURE;
    }
    const body = personalDataExportJson(streamed);
    if (options.output === undefined) {
      await writeToOutput(stdout, body);
      stdout.write("\n");
    } else {
      const path = resolve(cwd, options.output);
      await writeToFile(path, body);
      line(stderr, `exported ${personId} to ${path}`);
    }
    return EXIT_OK;
  });

interface ForgottenOptions extends ProjectOptions {
  readonly since: Since;
}

// Reads the event store alone, without starting the app: no ports, read models or forget ledger,
// so a ledger that is down does not keep it from listing what the database holds.
const runForgotten = async (
  options: ForgottenOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const project = await loadOutsideItsHost(options, cwd, logTo(stderr), stderr, {
    refusal: NO_CALL_FROM_A_WORKER,
  });
  if (project === undefined) return EXIT_FAILURE;
  if (!isAdapter(project.config.storage)) {
    line(
      stderr,
      `error: storage "${project.config.storage.name}" is a definition without factories. Import the adapter package's factory.`,
    );
    return EXIT_FAILURE;
  }
  try {
    const lines = await withEncryptedFiles({
      config: project.config,
      registry: project.registry,
      env: process.env,
      readOnly: true,
      ...(project.tenant === undefined ? {} : { tenant: project.tenant }),
      work: async (config) => {
        const definition: AdapterDefinition = config.storage;
        if (!isAdapter(definition)) return [];
        let storage: Storage | undefined;
        try {
          storage = await definition.createStorage();
          const { eventStore } = storage;
          return await readForgotten({
            events: {
              read: ({ after = 0, limit = 1_000 } = {}) =>
                eventStore.readAll({ afterPosition: after, limit }),
            },
            since: options.since,
          });
        } finally {
          await storage?.close();
        }
      },
    });
    for (const forgotten of lines) line(stdout, JSON.stringify(forgotten));
    line(stderr, `${lines.length} person${lines.length === 1 ? "" : "s"} forgotten`);
    return EXIT_OK;
  } catch (error) {
    return failed(stderr, error, resolveErrorText(errorTextArgs(options, project.config)));
  }
};

interface ForgetOptions extends ActingOptions {
  readonly from?: string;
  readonly category?: readonly string[];
  readonly objection?: boolean;
}

const collect = (value: string, previous: readonly string[] = []): readonly string[] => [
  ...previous,
  value,
];

const runForgetPerson = (
  personId: string,
  options: ForgetOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const categories = options.category;
    const objection = options.objection === true;
    await actingAs(app, options).forget(personId, {
      ...(categories === undefined ? {} : { categories }),
      ...(objection ? { objection } : {}),
    });
    line(
      stdout,
      `${categories === undefined ? `forgot ${personId}` : `forgot ${categories.join(", ")} of ${personId}`}${objection ? " after their objection" : ""}`,
    );
    return EXIT_OK;
  });

const runForget = async (
  personId: string | undefined,
  options: ForgetOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  if ((personId === undefined) === (options.from === undefined)) {
    line(stderr, "error: name one person, or a list with --from, not both");
    return EXIT_CONVENTION;
  }
  if (personId !== undefined) return runForgetPerson(personId, options, cwd, stdout, stderr);
  if (options.category !== undefined || options.objection !== undefined) {
    line(
      stderr,
      "error: --category and --objection forget one person; a list says what each line asked for",
    );
    return EXIT_CONVENTION;
  }
  const from = options.from as string;
  let entries: ReturnType<typeof parseForgetList>;
  try {
    entries = parseForgetList(await readFile(resolve(cwd, from), "utf8"));
  } catch (error) {
    // Its own file, read and parsed here: what fails names the path or the line, never a value.
    line(stderr, `error: ${from}: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
  return withApp(
    options,
    cwd,
    stderr,
    async (app) => {
      const forgotten = await app.forgetAgain(
        entries,
        options.actor === undefined ? {} : { actor: options.actor },
      );
      for (const personId of forgotten) line(stdout, `forgot again ${personId}`);
      line(
        stdout,
        `forgot again ${forgotten.length} of ${entries.length} listed; the rest hold no key the line names, or this store holds their forgetting`,
      );
      return EXIT_OK;
    },
    NO_CALL_FROM_A_WORKER,
  );
};

interface RestrictCommandOptions extends ActingOptions {
  readonly ground: RestrictionGround;
  readonly category?: readonly string[];
}

const groundOption = (description: string): Option =>
  new Option("--ground <ground>", description).choices(RESTRICTION_GROUNDS);

const runRestrict = (
  personId: string,
  options: RestrictCommandOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const { ground, category: categories } = options;
    const restricted = await actingAs(app, options).restrict(personId, {
      ground,
      ...(categories === undefined ? {} : { categories }),
    });
    const what = categories === undefined ? personId : `${categories.join(", ")} of ${personId}`;
    line(
      stdout,
      restricted.eventIds.length === 0
        ? `${what} was restricted on ${ground} already`
        : `restricted ${what} on ${ground}`,
    );
    return EXIT_OK;
  });

interface RedactCommandOptions extends ActingOptions {
  readonly from: string;
}

const runRedact = async (
  personId: string,
  options: RedactCommandOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const { from } = options;
  let events: ReturnType<typeof parseRedactionList>;
  try {
    events = parseRedactionList(await readFile(resolve(cwd, from), "utf8"));
  } catch (error) {
    line(stderr, `error: ${from}: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
  return withApp(options, cwd, stderr, async (app) => {
    const redacted = await actingAs(app, options).redact(personId, { events });
    const listed = new Set(events.map(({ id }) => id)).size;
    line(
      stdout,
      redacted.eventIds.length === 0
        ? `nothing of ${personId} left to redact: what was listed reads as null already`
        : `redacted ${listed === 1 ? "1 event" : `${listed} events`} of ${personId}`,
    );
    return EXIT_OK;
  });
};

interface UnrestrictCommandOptions extends ActingOptions {
  readonly notice: RestrictionNotice;
  readonly ground?: RestrictionGround;
  readonly category?: readonly string[];
}

const parseNotice = (value: string): RestrictionNotice => {
  const notice = value.trim();
  if (notice === "given") return notice;
  try {
    if (parseDuration(notice) > 0) return notice as RestrictionNotice;
  } catch {}
  throw new InvalidArgumentError(
    'expected how long before the lift the person is told, such as 7d, or "given" when they were told already',
  );
};

const runUnrestrict = (
  personId: string,
  options: UnrestrictCommandOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const { notice, ground, category: categories } = options;
    const lifted = await actingAs(app, options).unrestrict(personId, {
      notice,
      ...(ground === undefined ? {} : { ground }),
      ...(categories === undefined ? {} : { categories }),
    });
    const what = categories === undefined ? personId : `${categories.join(", ")} of ${personId}`;
    const [type] = lifted.eventTypes;
    line(
      stdout,
      type === undefined
        ? `${what} has no restriction to lift${ground === undefined ? "" : ` on ${ground}`}`
        : type === "ProcessingRestrictionLifted"
          ? `lifted the restriction of ${what}`
          : `announced the lift of the restriction of ${what}, lifted ${String(notice)} from now`,
    );
    return EXIT_OK;
  });

interface StatusOptions extends ActingOptions {
  readonly json: boolean;
}

// The text of each failure is opened only under the app's rule for error text, `--error-text`
// included, through the call the access log records. A part that could not be read is printed as
// such, named on stderr, and fails the run, as a status that could not be read at all did.
const runStatus = (
  options: StatusOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(options, cwd, stderr, async (app) => {
    const status = await app.status();
    let opened: readonly SubscriberFailure[] | undefined;
    let unopened = false;
    // Not once the status found their store down: the read would only fail again.
    if (
      app.config.runtime.telemetry.errorText === "include" &&
      !isUnreadable(status.subscriberFailures)
    ) {
      try {
        opened = await actingAs(app, options).subscriberFailures.list();
      } catch (error) {
        failed(stderr, error, app.config.runtime.telemetry.errorText);
        unopened = true;
      }
    }
    if (options.json) {
      line(
        stdout,
        JSON.stringify(
          opened === undefined ? status : { ...status, subscriberFailures: opened },
          null,
          2,
        ),
      );
    } else {
      line(
        stdout,
        formatStatus({
          status,
          ...(opened === undefined
            ? {}
            : { opened: new Map<string, SubscriberFailure>(opened.map((f) => [f.subscriber, f])) }),
        }),
      );
    }
    const unread = [...unreadableParts(status), ...(unopened ? ["the failures' text"] : [])];
    if (unread.length === 0) return EXIT_OK;
    line(stderr, `error: could not read ${unread.join(", ")}; see the logs`);
    return EXIT_FAILURE;
  });

interface RecipientsOptions extends ActingOptions {
  readonly json: boolean;
}

// With a person, what they may ask for (article 19), as JSON, recorded in the access log; without
// one, every port that sends personal data and what waits on it.
const runRecipients = (
  personId: string | undefined,
  options: RecipientsOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(options, cwd, stderr, async (app) => {
    if (personId !== undefined) {
      line(stdout, JSON.stringify(await actingAs(app, options).recipientsOf(personId), null, 2));
      return EXIT_OK;
    }
    const { recipients } = await app.status();
    if (isUnreadable(recipients)) {
      line(stderr, "error: could not read recipients; see the logs");
      return EXIT_FAILURE;
    }
    if (options.json) line(stdout, JSON.stringify(recipients, null, 2));
    else for (const text of formatRecipients(recipients)) line(stdout, text);
    return EXIT_OK;
  });

interface InventoryOptions extends ProjectOptions {
  // None draws the record of every law the app is under.
  readonly law?: readonly string[];
  readonly json: boolean;
  readonly markdown: boolean;
}

// Without a tenant named the record is of the whole app: a configuration that is a function of the
// tenant answers for the default one, whose laws are not everyone's.
const recordedConfig = ({
  config,
  projectConfig,
  tenant,
}: Pick<
  Awaited<ReturnType<typeof loadProject>>,
  "config" | "projectConfig" | "tenant"
>): Config => {
  if (tenant !== undefined || typeof projectConfig !== "function") return config;
  const { laws: _laws, ...personalData } = config.runtime?.personalData ?? {};
  return { ...config, runtime: { ...config.runtime, personalData } };
};

// Read from the modules and the configuration alone: nothing opens the database, nor runs what
// a Cloudflare project imports from its runtime.
const runInventory = async (
  options: InventoryOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  standInWorkersRuntime();
  const project = await load(options, cwd, logTo(stderr), stderr);
  if (project === undefined) return EXIT_FAILURE;
  let inventory: ReturnType<typeof personalDataInventory>;
  try {
    inventory = personalDataInventory({
      registry: project.registry,
      config: recordedConfig(project),
      ...(project.tenant === undefined ? {} : { tenant: project.tenant }),
      // What is no law of the app is the record's to refuse.
      ...(options.law === undefined ? {} : { laws: options.law as PersonalDataInventoryLaws }),
    });
  } catch (error) {
    line(
      stderr,
      `error: ${lawFlagRefusal(error) ?? (error instanceof Error ? error.message : String(error))}`,
    );
    return EXIT_FAILURE;
  }
  line(
    stdout,
    options.json
      ? JSON.stringify(inventory, null, 2)
      : options.markdown
        ? formatInventoryMarkdown(inventory)
        : formatInventory(inventory),
  );
  return inventory.findings.length === 0 ? EXIT_OK : EXIT_CONVENTION;
};

interface ForgetTenantOptions extends ActingOptions {
  readonly yes: boolean;
  readonly despiteLegalObligations: boolean;
}

const runForgetTenant = (
  tenant: string,
  options: ForgetTenantOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  if (!options.yes) {
    line(
      stderr,
      `error: forgetting tenant ${tenant} destroys its key: nothing personal of it opens again, in the database or in any backup, and the app serves nothing more. Run again with --yes to forget it`,
    );
    return Promise.resolve(EXIT_FAILURE);
  }
  return withApp(
    { ...options, tenant: options.tenant ?? tenant },
    cwd,
    stderr,
    async (app, errorText) => {
      const forgotten = await actingAs(app, options).forgetTenant(tenant, {
        despiteLegalObligations: options.despiteLegalObligations,
      });
      // Its notices go out from the app's own worker, which the next start runs.
      line(
        stdout,
        `forgot tenant ${forgotten.tenant} at ${forgotten.forgottenAt} (event ${forgotten.eventId}); the app tells its recipients in the background`,
      );
      const copies = forgotten.keyCopies;
      for (const copy of copies.removed) line(stdout, formatRemovedCopy(copy));
      const left = formatKeyCopiesLeft(copies, errorText);
      for (const each of left) line(stderr, each);
      if (left.length === 0) return EXIT_OK;
      line(
        stderr,
        `${left.length} copy(ies) of tenant ${forgotten.tenant}'s key not removed or tenant(s) not read: run bounda forget-tenant ${forgotten.tenant} --yes again once what failed is fixed`,
      );
      return EXIT_FAILURE;
    },
  );
};

// The write fence lives in the database, so freezing from here holds every running instance too.
const runFreezeTenant = (
  tenant: string,
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp({ ...options, tenant: options.tenant ?? tenant }, cwd, stderr, async (app) => {
    const frozen = await actingAs(app, options).freezeTenant(tenant);
    line(
      stdout,
      `froze tenant ${frozen.tenant} at ${frozen.frozenAt}: no write of it lands until bounda unfreeze-tenant ${frozen.tenant}; bounda export-tenant hands it back as one cut`,
    );
    return EXIT_OK;
  });

const runUnfreezeTenant = (
  tenant: string,
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp({ ...options, tenant: options.tenant ?? tenant }, cwd, stderr, async (app) => {
    await actingAs(app, options).unfreezeTenant(tenant);
    line(stdout, `unfroze tenant ${tenant}: it takes writes again`);
    return EXIT_OK;
  });

type HeaderPart = Extract<TenantExportPart, { readonly kind: "header" }>;

type EndPart = Extract<TenantExportPart, { readonly kind: "end" }>;

interface ExportTenantOptions extends ActingOptions {
  readonly output?: string;
}

// Written as it is read, whatever the tenant holds: the controller's data, where the operator
// hands it over. Said done only once the export's end came, so a file is whole.
const runExportTenant = (
  tenant: string,
  options: ExportTenantOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader({ ...options, tenant: options.tenant ?? tenant }, cwd, stderr, async (app) => {
    const parts = await actingAs(app, options).exportTenant(tenant);
    // The export ends with its counts, or rejects.
    let last: TenantExportPart | undefined;
    const noted = async function* (): AsyncGenerator<TenantExportPart, void, undefined> {
      for await (const part of parts) {
        last = part;
        yield part;
      }
    };
    const body = tenantExportJsonLines(noted());
    let where = "standard output";
    if (options.output === undefined) await writeToOutput(stdout, body);
    else {
      where = resolve(cwd, options.output);
      await writeToFile(where, body);
    }
    line(
      stderr,
      `exported tenant ${tenant} to ${where}: ${formatTenantExportCounts((last as EndPart).counts)}; check it with bounda check-tenant-export before forgetting the tenant`,
    );
    return EXIT_OK;
  });

// Reads the file alone, without the app: what the operator runs on the copy they hand over.
const runCheckTenantExport = async (
  file: string,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const path = resolve(cwd, file);
  try {
    // Read whole, it starts with its header and ends with its counts.
    let first: TenantExportPart | undefined;
    let last: TenantExportPart | undefined;
    for await (const part of readTenantExport(createReadStream(path))) {
      first ??= part;
      last = part;
    }
    const { tenant, position } = (first as HeaderPart).header;
    line(
      stdout,
      `${path} is a whole export of tenant ${tenant} up to position ${position}: ${formatTenantExportCounts((last as EndPart).counts)}`,
    );
    return EXIT_OK;
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
};

interface CaptureSamplesOptions extends ProjectOptions {
  readonly output: string;
  readonly perVersion: number;
}

const runCaptureSamples = (
  options: CaptureSamplesOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(
    options,
    cwd,
    stderr,
    async (app) => {
      const samples = await app.captureStoredSamples({ perVersion: options.perVersion });
      const path = resolve(rootOf(options, cwd), options.output);
      try {
        await writeFile(path, serializeStoredSamples(samples));
      } catch (error) {
        // A file system error names a path, never personal data: its message is safe to print.
        line(
          stderr,
          `error: could not write ${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return EXIT_FAILURE;
      }
      const total =
        samples.events.length + samples.processStates.length + samples.scheduledCommands.length;
      const types = new Set([
        ...samples.events.map(({ aggregateType, type }) => `event ${aggregateType}.${type}`),
        ...samples.processStates.map(
          ({ aggregateType, process }) => `process ${aggregateType}.${process}`,
        ),
        ...samples.scheduledCommands.map(({ type }) => `command ${type}`),
      ]);
      line(
        stdout,
        `captured ${total} ${total === 1 ? "sample" : "samples"} of ${types.size} ${types.size === 1 ? "type" : "types"} into ${path}`,
      );
      return EXIT_OK;
    },
    "The storage is opened only by its host, as a Durable Object's is: capture its samples from a Worker with captureStoredSamples from @bounda-dev/cloudflare",
  );

interface ReproduceOptions extends ProjectOptions {
  readonly output?: string;
  readonly from?: string;
}

const TEST_FILE = /(?:\.test|\.spec)?\.ts$/;

const parseTestFile = (value: string): string => {
  if (!TEST_FILE.test(value)) {
    throw new InvalidArgumentError("expected the path of the test to write, ending in .ts");
  }
  return value;
};

// As a module names a file beside or above it, on any system.
const importPath = (from: string, to: string): string => {
  const path = relative(dirname(from), to).split(sep).join("/");
  return path.startsWith("../") ? path : `./${path}`;
};

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

interface TestPaths {
  readonly test: string;
  readonly data: string;
}

const testPaths = (id: string, options: ReproduceOptions, cwd: string): TestPaths => {
  const test = resolve(
    rootOf(options, cwd),
    options.output ?? join("tests", `reproduce-${id.replaceAll(/[^\w-]/g, "_")}.test.ts`),
  );
  return { test, data: test.replace(TEST_FILE, ".json") };
};

// A test already there may hold what someone wrote.
const isTaken = async ({ test, data }: TestPaths, stderr: Output): Promise<boolean> => {
  for (const path of [test, data]) {
    if (await exists(path)) {
      line(stderr, `error: ${path} already exists: remove it, or name another with --output`);
      return true;
    }
  }
  return false;
};

const writeReproduction = async (args: {
  readonly captured: CapturedFailure;
  readonly paths: TestPaths;
  readonly registry: string;
  readonly isOnCloudflare: boolean;
  readonly stdout: Output;
  readonly stderr: Output;
}): Promise<number> => {
  const { captured, paths, registry, isOnCloudflare, stdout, stderr } = args;
  const { test, data } = paths;
  try {
    await mkdir(dirname(test), { recursive: true });
    await writeFile(data, `${JSON.stringify(captured.reproduction, null, 2)}\n`, { flag: "wx" });
    await writeFile(
      test,
      reproductionTest({
        captured,
        registryPath: importPath(test, registry),
        reproductionPath: importPath(test, data),
        isOnCloudflare,
      }),
      { flag: "wx" },
    );
  } catch (error) {
    // A file system error names a path, never personal data: its message is safe to print.
    line(
      stderr,
      `error: could not write the test: ${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT_FAILURE;
  }
  line(stdout, `wrote ${test}\nand its history, ${data}`);
  for (const row of formatOutcome(captured)) line(stdout, row);
  return EXIT_OK;
};

const runReproduce = (
  id: string,
  options: ReproduceOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withReader(
    options,
    cwd,
    stderr,
    async (app) => {
      const paths = testPaths(id, options, cwd);
      // Before any personal data is read.
      if (await isTaken(paths, stderr)) return EXIT_FAILURE;
      return writeReproduction({
        captured: await app.captureReproduction(id),
        paths,
        registry: resolve(rootOf(options, cwd), options.registry),
        isOnCloudflare: false,
        stdout,
        stderr,
      });
    },
    "The storage is opened only by its host, as a Durable Object's is: capture the failure from a Worker with captureReproduction from @bounda-dev/cloudflare, and give the file of what it answers to bounda reproduce --from",
  );

// Nothing of the file is quoted: it may be another than the one that was meant.
const readCaptured = async (path: string): Promise<CapturedFailure> => {
  const text = await readFile(path, "utf8");
  let captured: unknown;
  try {
    captured = JSON.parse(text);
  } catch {
    throw new Error("it is not JSON");
  }
  if (isCapturedFailure(captured)) return captured;
  throw new Error("it is not what captureReproduction answers");
};

const runReproduceFrom = async (
  from: string,
  options: ReproduceOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  standInWorkersRuntime();
  const project = await load(options, cwd, logTo(stderr), stderr);
  if (project === undefined) return EXIT_FAILURE;
  const path = resolve(cwd, from);
  let captured: CapturedFailure;
  try {
    captured = await readCaptured(path);
  } catch (error) {
    line(
      stderr,
      `error: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT_FAILURE;
  }
  const paths = testPaths(captured.reproduction.letter.id, options, cwd);
  if (await isTaken(paths, stderr)) return EXIT_FAILURE;
  const { storage } = project.config;
  return writeReproduction({
    captured,
    paths,
    registry: resolve(rootOf(options, cwd), options.registry),
    isOnCloudflare: !isAdapter(storage) && storage.name === "cloudflare",
    stdout,
    stderr,
  });
};

interface RotateTenantKeyOptions extends ActingOptions {
  readonly reseal: boolean;
}

const runRotateTenantKey = (
  options: RotateTenantKeyOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const { kid, previous } = await actingAs(app, options).rotateTenantKey(
      options.reseal ? { reseal: true } : undefined,
    );
    line(
      stdout,
      options.reseal
        ? `tenant key ${kid} in force; the worker replaces every key that seals personal data and seals it all again under the new ones, which bounda status follows, then retire ${previous.join(", ")} with bounda tenant-key retire`
        : `tenant key ${kid} in force; the worker rewraps every key under it, then retire ${previous.join(", ")} with bounda tenant-key retire`,
    );
    return EXIT_OK;
  });

const runRetireTenantKeys = (
  options: ActingOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(options, cwd, stderr, async (app) => {
    const retired = await actingAs(app, options).retireTenantKeys();
    line(
      stdout,
      retired.length === 0
        ? "no older version of the tenant key to retire"
        : `retired ${retired.join(", ")}: a backup with keys wrapped under them opens nothing personal any more`,
    );
    return EXIT_OK;
  });

interface PersonalDataChangesOptions extends ActingOptions {
  readonly apply: boolean;
  readonly allTenants: boolean;
}

// What one tenant's database has waiting, or accepted just now.
const printChanges = async (
  { tenant }: Pick<Reader, "tenant">,
  {
    changes,
    behind,
  }: {
    readonly changes: Parameters<typeof formatPersonalDataChanges>[0];
    readonly behind: number;
  },
  options: PersonalDataChangesOptions,
  stdout: Output,
): Promise<number> => {
  const at = options.allTenants ? `${tenant}: ` : "";
  if (changes.length === 0) {
    line(stdout, `${at}nothing waits: the database accepted the personal data declared`);
    return EXIT_OK;
  }
  line(
    stdout,
    options.apply
      ? `${at}accepted; the worker destroys what is no longer kept from now on, for good`
      : `${at}declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply`,
  );
  for (const listed of formatPersonalDataChanges(changes)) line(stdout, `  ${listed}`);
  if (behind > 0) {
    line(
      stdout,
      `  the worker is ${behind} ${behind === 1 ? "event" : "events"} behind in recording when each person was last active: the numbers may change until it catches up`,
    );
  }
  return EXIT_OK;
};

// Each tenant through its own configuration and database; one that fails leaves the others to go
// on.
const runPersonalDataChanges = async (
  options: PersonalDataChangesOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const one = (tenant: string | undefined) => {
    const named = tenant === undefined ? options : { ...options, tenant };
    return options.apply
      ? withApp(named, cwd, stderr, async (app) => {
          const changes = await actingAs(app, options).acceptPersonalDataChanges();
          return printChanges(app, { changes, behind: 0 }, options, stdout);
        })
      : withReader(named, cwd, stderr, async (app) =>
          printChanges(
            app,
            await actingAs(app, options).previewPersonalDataChanges(),
            options,
            stdout,
          ),
        );
  };
  if (!options.allTenants) return one(undefined);
  const project = await loadOutsideItsHost(options, cwd, logTo(stderr), stderr);
  if (project === undefined) return EXIT_FAILURE;
  const errorText = resolveErrorText(errorTextArgs(options, project.config));
  try {
    const { tenants, failed, unreached } = await listTenants({
      config: project.projectConfig,
      laws: privacyLawsOf({ registry: project.registry }),
      env: process.env,
      tenants: await project.tenants(),
      ...(project.tenant === undefined ? {} : { tenant: project.tenant }),
    });
    for (const { tenant, error } of [...failed, ...unreached]) {
      const { errorName, errorMessage } = errorFields({ error, errorText });
      line(stderr, `error: ${tenant}'s key could not be read: ${errorMessage ?? errorName}`);
    }
    if (tenants.length === 0) line(stdout, "no tenant holds personal data");
    let exitCode = failed.length + unreached.length === 0 ? EXIT_OK : EXIT_FAILURE;
    for (const tenant of tenants) {
      if ((await one(tenant)) === EXIT_OK) continue;
      line(stderr, `error: ${tenant}: ${options.apply ? "nothing was accepted" : "not read"}`);
      exitCode = EXIT_FAILURE;
    }
    return exitCode;
  } catch (error) {
    return failed(stderr, error, errorText);
  }
};

const runRestored = (
  options: ProjectOptions & { readonly again?: boolean },
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> =>
  withApp(
    options,
    cwd,
    stderr,
    async (app) => {
      const declared = await app.restored({ again: options.again === true });
      line(stdout, formatRestored((await app.status()).restoresFound, declared));
      return EXIT_OK;
    },
    NO_CALL_FROM_A_WORKER,
  );

// In place, through the adapter's own engine, which counts the restore in the same transaction.
const runRestore = async (
  copy: string,
  options: ProjectOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const logger = logTo(stderr);
  const project = await loadOutsideItsHost(options, cwd, logger, stderr, {
    refusal: RESTORED_BY_ITS_OBJECT,
  });
  if (project === undefined) return EXIT_FAILURE;
  const { config, registry, tenant } = project;
  let unsupported: string | null = null;
  try {
    await withEncryptedFiles({
      config,
      registry,
      env: process.env,
      logger,
      ...(tenant === undefined ? {} : { tenant }),
      work: async ({ storage }) => {
        if (!isAdapter(storage) || storage.restore === undefined) unsupported = storage.name;
        else await storage.restore({ copy: resolve(cwd, copy) });
      },
    });
  } catch (error) {
    return failed(stderr, error, resolveErrorText(errorTextArgs(options, config)));
  }
  // Names the adapter alone: printed in full.
  if (unsupported !== null) {
    line(
      stderr,
      `error: storage "${unsupported}" is restored with its engine's own tools: see https://docs.bounda.dev/guides/backups/`,
    );
    return EXIT_FAILURE;
  }
  line(
    stdout,
    `restored ${copy} in place, in one transaction: running instances find the restore at their next pass, and a stopped app when it starts`,
  );
  return EXIT_OK;
};

// Opens every database file the configuration encrypts under the tenant's keys, as a start would,
// which encrypts under the key in force a file left in the clear or under an earlier key, and
// tries again on any still waiting: what an operator runs once the file is the process's alone.
const runRekey = async (
  options: ProjectOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const logger = logTo(stderr);
  const project = await loadOutsideItsHost(options, cwd, logger, stderr, {
    refusal: NO_FILE_TO_REKEY,
    registry: NO_REGISTRY,
  });
  if (project === undefined) return EXIT_FAILURE;
  const laws = await loadLaws(options, cwd, stderr);
  if (laws === undefined) return EXIT_FAILURE;
  const { config, tenant } = project;
  try {
    const files = await withEncryptedFiles({
      config,
      laws,
      env: process.env,
      logger,
      ...(tenant === undefined ? {} : { tenant }),
      work: async (keyed) => {
        const databases: (readonly [string, AdapterDefinition])[] = [
          ["storage", keyed.storage],
          ...Object.entries(keyed.readModels ?? {}).map(
            ([name, adapter]) => [`readModels.${name}`, adapter] as const,
          ),
        ];
        const settled: { database: string; file: string; state: FileEncryptionState }[] = [];
        const seen = new Set<AdapterDefinition>();
        for (const [database, adapter] of databases) {
          if (seen.has(adapter) || !isAdapter(adapter) || adapter.fileEncryption === undefined) {
            continue;
          }
          seen.add(adapter);
          settled.push({
            database,
            file: adapter.fileEncryption.database,
            state: await adapter.fileEncryption.settle(),
          });
        }
        return settled;
      },
    });
    if (files.length === 0) {
      line(stdout, "no database file is encrypted under the tenant's keys");
      return EXIT_OK;
    }
    line(stdout, formatFiles(files).join("\n"));
    return files.every(({ state }) => state === "current") ? EXIT_OK : EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, resolveErrorText(errorTextArgs(options, config)));
  }
};

const runMigrate = async (
  options: ProjectOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const logger = logTo(stderr);
  const project = await loadOutsideItsHost(options, cwd, logger, stderr, {
    refusal: MIGRATED_BY_ITS_OBJECT,
    registry: NO_REGISTRY,
  });
  if (project === undefined) return EXIT_FAILURE;
  const laws = await loadLaws(options, cwd, stderr);
  if (laws === undefined) return EXIT_FAILURE;
  const { config, tenant } = project;
  try {
    const migrated = await migrateTables({
      config,
      laws,
      env: process.env,
      ...(tenant === undefined ? {} : { tenant }),
    });
    line(stdout, `migrated\n${formatSchema(migrated)}`);
    return EXIT_OK;
  } catch (error) {
    return failed(stderr, error, resolveErrorText(errorTextArgs(options, config)));
  }
};

interface TenantKeyProject {
  readonly config: ProjectConfig;
  readonly tenant: string | undefined;
  readonly tenants: readonly string[];
  readonly errorText: ErrorText;
  readonly registry: Registry;
  // Those the project is under, for a command that does not load its registry.
  readonly laws?: readonly PrivacyLaw[];
}

// The whole project, as every command over every tenant key store reads it, with its registry
// when the command writes the access log; `undefined` once the failure is printed.
const loadKeyProject = async (
  options: ProjectOptions,
  cwd: string,
  stderr: Output,
  { audited = false }: { readonly audited?: boolean } = {},
): Promise<TenantKeyProject | undefined> => {
  // A Cloudflare project's configuration loads, so its store says where it is read.
  standInWorkersRuntime();
  try {
    const project = await loadProject({
      root: rootOf(options, cwd),
      configPath: options.config,
      registryPath: options.registry,
      ...(audited ? {} : { registry: NO_REGISTRY }),
      logger: logTo(stderr),
      ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
    });
    return {
      config: project.projectConfig,
      tenant: project.tenant,
      tenants: await project.tenants(),
      errorText: resolveErrorText(errorTextArgs(options, project.config)),
      registry: project.registry,
      ...(audited ? {} : { laws: await loadPrivacyLaws({ root: rootOf(options, cwd) }) }),
    };
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};

const walkOf = ({ config, tenant, tenants, laws }: TenantKeyProject) => ({
  config,
  env: process.env,
  tenants,
  ...(tenant === undefined ? {} : { tenant }),
  ...(laws === undefined ? {} : { laws }),
});

// Every tenant key store the configuration can name, as a configuration that is a function of the
// tenant may give each tenant one of its own: the previous master keys can go only once none holds
// a key under them.
const runRewrapMaster = async (
  options: ProjectOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const project = await loadKeyProject(options, cwd, stderr);
  if (project === undefined) return EXIT_FAILURE;
  const { errorText } = project;
  try {
    const { rewrapped, left, unreached } = await rewrapTenantKeys(walkOf(project));
    for (const each of rewrapped) line(stdout, `rewrapped ${each}`);
    // Each tenant once, though its stores could not be listed and its key could not be rewrapped.
    const pending = new Set<string>();
    for (const { tenant: each, error } of unreached) {
      pending.add(each);
      const { errorName, errorMessage } = errorFields({ error, errorText });
      line(
        stderr,
        `error: the stores ${each}'s configuration names could not be listed: ${errorMessage ?? errorName}`,
      );
    }
    for (const { tenant: each, error } of left) {
      pending.add(each);
      const { errorName, errorMessage } = errorFields({ error, errorText });
      line(stderr, `error: ${each}'s key could not be rewrapped: ${errorMessage ?? errorName}`);
    }
    if (pending.size === 0) {
      line(
        stdout,
        `${rewrapped.length} tenant key(s) rewrapped; none is left under a previous master key: remove them`,
      );
      return EXIT_OK;
    }
    line(
      stderr,
      `${pending.size} tenant(s) not rewrapped or listed: keep the previous master keys until none is, and run again once what failed is fixed`,
    );
    return EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, errorText);
  }
};

// Read-only, across every store the configuration can name: what a rotation of the master key has
// left, and the copies of keys a move left behind. A copy of a forgotten tenant's key, or a tenant
// not read, fails it, so a scheduled check sees it.
interface TenantKeyStatusOptions extends ProjectOptions {
  readonly json: boolean;
}

const runTenantKeyStatus = async (
  options: TenantKeyStatusOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const project = await loadKeyProject(options, cwd, stderr);
  if (project === undefined) return EXIT_FAILURE;
  try {
    const inspection = await inspectTenantKeys(walkOf(project));
    const { out, err } = formatTenantKeysStatus(inspection, project.errorText);
    if (options.json) {
      line(stdout, JSON.stringify(tenantKeysStatusJson(inspection, project.errorText), null, 2));
    } else {
      for (const each of out) line(stdout, each);
      for (const each of err) line(stderr, each);
    }
    return err.length === 0 ? EXIT_OK : EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, project.errorText);
  }
};

interface RemoveStaleOptions extends ActingOptions {
  readonly despiteLostKeys: boolean;
  readonly despiteForgetting: boolean;
}

const runRemoveStale = async (
  tenants: readonly string[],
  options: RemoveStaleOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const project = await loadKeyProject(options, cwd, stderr, { audited: true });
  if (project === undefined) return EXIT_FAILURE;
  try {
    const removal = await removeStaleTenantKeys({
      ...walkOf(project),
      ...(tenants.length === 0 ? {} : { only: tenants }),
      despiteLostKeys: options.despiteLostKeys,
      despiteForgetting: options.despiteForgetting,
      registry: project.registry,
      logger: logTo(stderr),
      errorText: project.errorText,
      actor: options.actor,
    });
    for (const copy of removal.removed) line(stdout, formatRemovedCopy(copy));
    const left = formatKeyCopiesLeft(removal, project.errorText);
    for (const each of left) line(stderr, each);
    if (left.length === 0) {
      line(stdout, `${removal.removed.length} stale copy(ies) removed; none is left`);
      return EXIT_OK;
    }
    line(
      stderr,
      `${left.length} copy(ies) not removed or store(s) not listed: run again once what failed is fixed`,
    );
    return EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, project.errorText);
  }
};

interface PruneLedgerOptions extends ActingOptions {
  readonly allTenants: boolean;
}

const KEPT = "kept from then on those older than keepFor its database has not applied";

const prunedLine = ({
  tenant,
  entries,
  before,
  unapplied,
  named,
  stranded,
}: PrunedTenantForgetLedger): string => {
  const removed = `${tenant}: removed ${entries} entr${entries === 1 ? "y" : "ies"} before ${before}${named ? "" : " from a store its configuration no longer names"}`;
  if (!unapplied) return removed;
  if (stranded) return `${removed}; ${KEPT}`;
  return `${removed}; ${KEPT}: an app of the tenant applies them when it starts${named ? "" : ", from the ledger its configuration names"}`;
};

// Each tenant through its own configuration, as a configuration that is a function of the tenant
// may point each at a database and a ledger of its own, in every store that holds its entries; one
// that fails, or whose stores cannot be listed, leaves the others to go on.
const runPruneLedger = async (
  options: PruneLedgerOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  standInWorkersRuntime();
  const logger = logTo(stderr);
  const projectFor = (tenant: string | undefined) =>
    loadProject({
      root: rootOf(options, cwd),
      configPath: options.config,
      registryPath: options.registry,
      logger,
      ...(tenant === undefined ? {} : { tenant }),
    });
  let config: Config;
  let tenant: string | undefined;
  let project: Awaited<ReturnType<typeof projectFor>>;
  let listed: readonly string[] = [];
  try {
    project = await projectFor(options.tenant);
    ({ config, tenant } = project);
    resolveErrorText({ env: process.env });
    if (options.allTenants) listed = await project.tenants();
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
  const errorText = resolveErrorText(errorTextArgs(options, config));
  const named = tenant === undefined ? {} : { tenant };
  const { registry } = project;
  // Each prune recorded in the access log, as whoever runs the command.
  const recorded = { logger, errorText, actor: options.actor };
  try {
    if (!options.allTenants) {
      line(
        stdout,
        prunedLine(
          await pruneTenantForgetLedger({
            config,
            registry,
            env: process.env,
            ...named,
            ...recorded,
          }),
        ),
      );
      return EXIT_OK;
    }
    const { tenants, stores, unreached } = await listForgetLedgerTenants({
      config: project.projectConfig,
      laws: privacyLawsOf({ registry }),
      env: process.env,
      tenants: listed,
      ...named,
    });
    // Each tenant once, though its stores could not be listed and it could not be pruned.
    const left = new Set<string>();
    const stranded = new Set<string>();
    for (const { tenant: each, error } of unreached) {
      left.add(each);
      const { errorName, errorMessage } = errorFields({ error, errorText });
      line(
        stderr,
        `error: the stores ${each}'s configuration names could not be listed: ${errorMessage ?? errorName}`,
      );
    }
    if (tenants.length === 0 && left.size === 0) {
      line(stdout, "the forget ledgers hold no tenant's entries");
      return EXIT_OK;
    }
    // Each tenant's project loaded once, `null` for one that could not be.
    const projects = new Map<string, Awaited<ReturnType<typeof projectFor>> | null>();
    const projectOf = async (each: string) => {
      if (!projects.has(each)) {
        try {
          projects.set(each, await projectFor(each));
        } catch (error) {
          projects.set(each, null);
          left.add(each);
          line(
            stderr,
            `error: ${each} could not be pruned: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return projects.get(each) ?? null;
    };
    // Each store once, and every tenant it holds pruned in that visit.
    for (const { store, through, tenants: held, named } of stores) {
      for (const each of held) {
        const own = await projectOf(each);
        if (own === null) continue;
        try {
          const pruned = await pruneTenantForgetLedger({
            config: own.config,
            registry: own.registry,
            env: process.env,
            tenant: each,
            // The store the tenant's configuration names, as it resolves it now.
            ...(named.includes(each) ? {} : { store, through }),
            ...recorded,
          });
          line(stdout, prunedLine(pruned));
          if (pruned.stranded) {
            stranded.add(each);
            line(
              stderr,
              `error: ${each}'s database has not applied entries that no app of the tenant reads: list them with bounda forget-ledger stranded --tenant ${each}, and apply them again with bounda forget-ledger apply`,
            );
          }
        } catch (error) {
          left.add(each);
          const { errorName, errorMessage } = errorFields({ error, errorText });
          line(stderr, `error: ${each} could not be pruned: ${errorMessage ?? errorName}`);
        }
      }
    }
    if (left.size === 0 && stranded.size === 0) return EXIT_OK;
    if (left.size > 0) {
      line(
        stderr,
        `${left.size} tenant(s) not pruned or listed: run again once what failed is fixed`,
      );
    }
    if (stranded.size > 0) {
      line(
        stderr,
        `${stranded.size} tenant(s) hold entries no app reads: apply them again with bounda forget-ledger apply`,
      );
    }
    return EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, errorText);
  }
};

// The tenant's entries no app applies, one JSON line each on standard output, the count on
// standard error, so standard output is the list alone.
const runStranded = async (
  options: ProjectOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  standInWorkersRuntime();
  let project: Awaited<ReturnType<typeof loadProject>>;
  let listed: readonly string[];
  try {
    project = await loadProject({
      root: rootOf(options, cwd),
      configPath: options.config,
      registryPath: options.registry,
      logger: logTo(stderr),
      ...(options.tenant === undefined ? {} : { tenant: options.tenant }),
    });
    resolveErrorText({ env: process.env });
    listed = await project.tenants();
  } catch (error) {
    line(stderr, `error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
  const errorText = resolveErrorText(errorTextArgs(options, project.config));
  try {
    const { tenant, entries, unreached } = await listStrandedForgetLedgerEntries({
      config: project.projectConfig,
      registry: project.registry,
      env: process.env,
      // Reaching what `forget-ledger prune --all-tenants` reaches from the default tenant, where
      // the stores other tenants' configurations name are.
      tenants: [DEFAULT_TENANT, ...listed],
      ...(project.tenant === undefined ? {} : { tenant: project.tenant }),
    });
    for (const entry of entries) line(stdout, formatLedgerLine(tenant, entry));
    line(
      stderr,
      `${entries.length} entr${entries.length === 1 ? "y" : "ies"} of ${tenant} no app applies`,
    );
    for (const { tenant: each, error } of unreached) {
      const { errorName, errorMessage } = errorFields({ error, errorText });
      line(
        stderr,
        `error: the stores ${each}'s configuration names could not be read for the tenant, and may hold more: ${errorMessage ?? errorName}`,
      );
    }
    return unreached.length === 0 ? EXIT_OK : EXIT_FAILURE;
  } catch (error) {
    return failed(stderr, error, errorText);
  }
};

interface ApplyLedgerOptions extends ActingOptions {
  readonly from: string;
}

const runApplyLedger = async (
  options: ApplyLedgerOptions,
  cwd: string,
  stdout: Output,
  stderr: Output,
): Promise<number> => {
  const { from } = options;
  let lines: ReturnType<typeof parseLedgerEntries>;
  try {
    lines = parseLedgerEntries(await readFile(resolve(cwd, from), "utf8"));
  } catch (error) {
    // Its own file, read and parsed here: what fails names the path or the line, never a value.
    line(stderr, `error: ${from}: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
  return withApp(
    options,
    cwd,
    stderr,
    async (app) => {
      // Nothing is applied while a line is another tenant's: its entry is not this database's.
      const others = lines.filter(({ tenant }) => tenant !== app.tenant);
      if (others.length > 0) {
        line(
          stderr,
          `error: ${from}: line(s) ${others.map(({ line: number }) => number).join(", ")} name another tenant than ${app.tenant}, the one the app serves: apply each tenant's list with its --tenant`,
        );
        return EXIT_FAILURE;
      }
      const applied = await app.applyAgain(
        lines.map(({ entry }) => entry),
        options.actor === undefined ? {} : { actor: options.actor },
      );
      for (const each of applied) line(stdout, formatApplied(each));
      line(stdout, formatAppliedCount(applied, lines.length));
      return EXIT_OK;
    },
    NO_CALL_FROM_A_WORKER,
  );
};

// Records, so a kind or status added to core fails to compile here until the CLI accepts it.
const DEAD_LETTER_KINDS = Object.keys({
  policy: true,
  process: true,
  scheduled: true,
  recipient: true,
} satisfies Record<DeadLetterKind, true>);
const DEAD_LETTER_STATUSES = Object.keys({
  failed: true,
  retried: true,
  discarded: true,
} satisfies Record<DeadLetterStatus, true>);

const projectOptions = <T extends Command>(command: T): T =>
  command
    .option("--root <dir>", "project root (default: current directory)")
    .option("--config <file>", "configuration module under the root", "bounda.config.ts")
    .option("--registry <file>", "generated registry module under the root", ".bounda/registry.ts")
    .option(
      "--error-text",
      "print the message of the error a command fails on, and log the text of errors: either may quote personal data",
      false,
    )
    .option(
      "--tenant <name>",
      "the tenant the app serves, for a configuration that is a function of the tenant (default: BOUNDA_TENANT)",
    );

const actingOptions = <T extends Command>(command: T): T =>
  projectOptions(command).option(
    "--actor <id>",
    "the id of who runs the command, named in the events it writes, its log lines and the access log",
    parseActor,
  );

export const runCli: RunCliFunction = async ({ argv, cwd, stdout, stderr, signal }) => {
  let exitCode = EXIT_OK;
  const program = new Command("bounda")
    .description("Bounda: event sourcing and CQRS for TypeScript")
    .version(version(), "-v, --version")
    .configureOutput({
      writeOut: (text) => stdout.write(text),
      writeErr: (text) => stderr.write(text),
    })
    .exitOverride();

  program
    .command("generate")
    .description("write .bounda/registry.ts, .bounda/types.ts and the +types of every module")
    .option("--root <dir>", "project root (default: current directory)")
    .option("--app-dir <dir>", "directory under the root that holds domain/ and read/", "app")
    .option("--tsconfig <file>", "tsconfig used to infer state (default: <root>/tsconfig.json)")
    .option(
      "--no-infer",
      "do not infer the state of aggregates whose state.ts declares no initialState",
    )
    .option("--watch", "regenerate when a module changes", false)
    .action(async (options: GenerateOptions) => {
      if (!options.watch) {
        exitCode = await runGenerate(options, cwd, stdout, stderr);
        return;
      }
      const stopped = new AbortController();
      const stop = (): void => stopped.abort();
      if (signal === undefined) {
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      }
      const root = resolve(cwd, options.root ?? ".");
      const watched =
        resolve(root, options.appDir) === root
          ? SOURCE_DIRECTORIES.map((name) => `${name}/`)
          : [`${options.appDir}/`];
      try {
        await watchFromFirstRun({
          root,
          appDir: options.appDir,
          signal: signal ?? stopped.signal,
          firstRun: async () => {
            exitCode = await runGenerate(options, cwd, stdout, stderr);
            return exitCode !== EXIT_FAILURE;
          },
          onChange: async () => {
            exitCode = await runGenerate(options, cwd, stdout, stderr);
          },
          onUnconfirmed: () =>
            line(
              stderr,
              `warning: the file system has not reported a change under ${watched.join(", ")} or at the project root; watching may miss changes`,
            ),
          onWatching: () =>
            line(
              stderr,
              `watching ${watched.join(", ")}, ${PERSONAL_DATA_FILE} and ${AUDIT_FILE} for changes`,
            ),
        });
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    });

  actingOptions(
    program
      .command("rebuild")
      .description("rebuild a read model from the whole stream into a fresh table and swap it in")
      .argument("<read-model>", "the read model's key in the registry, e.g. orderSummary"),
  ).action(async (readModel: string, options: ActingOptions) => {
    exitCode = await runRebuild(readModel, options, cwd, stdout, stderr);
  });

  const deadLetters = program
    .command("dead-letters")
    .description("list, retry or discard the handler runs that gave up");
  actingOptions(
    deadLetters
      .command("list")
      .description("list dead letters, failed ones by default")
      .addOption(
        new Option("--kind <kind>", "only letters of this kind").choices(DEAD_LETTER_KINDS),
      )
      .addOption(
        new Option("--status <status>", "only letters in this status")
          .choices(DEAD_LETTER_STATUSES)
          .default("failed"),
      )
      .option("--handler <name>", "the policy, process, scheduled command or port that failed")
      .option("--limit <n>", "at most this many letters", parseLimit)
      .option("--json", "print the letters as JSON", false),
  ).action(async (options: ListDeadLettersOptions) => {
    exitCode = await runListDeadLetters(options, cwd, stdout, stderr);
  });
  actingOptions(
    deadLetters
      .command("retry")
      .description("run the failed handler again and mark the letter retried if it succeeds")
      .argument("<id>", "the dead letter's id"),
  ).action(async (id: string, options: ActingOptions) => {
    exitCode = await runRetryDeadLetter(id, options, cwd, stdout, stderr);
  });
  actingOptions(
    deadLetters
      .command("discard")
      .description("mark the letter discarded without running anything")
      .argument("<id>", "the dead letter's id"),
  ).action(async (id: string, options: ActingOptions) => {
    exitCode = await runDiscardDeadLetter(id, options, cwd, stdout, stderr);
  });

  projectOptions(
    program
      .command("reproduce")
      .description(
        "write a test that fails as the handler of a dead letter did, with the history it read and stand-ins for the personal data in it",
      )
      .argument("[id]", "the dead letter's id")
      .option(
        "--from <file>",
        "in place of the id, write the test of a failure captured already: what captureReproduction from @bounda-dev/cloudflare answers",
      )
      .option(
        "--output <file>",
        "the test to write, relative to the root, with its history in a .json beside it (default: tests/reproduce-<id>.test.ts)",
        parseTestFile,
      ),
  ).action(async (id: string | undefined, options: ReproduceOptions, command: Command) => {
    if (options.from !== undefined && id === undefined) {
      exitCode = await runReproduceFrom(options.from, options, cwd, stdout, stderr);
    } else if (options.from === undefined && id !== undefined) {
      exitCode = await runReproduce(id, options, cwd, stdout, stderr);
    } else {
      command.error("error: name the dead letter, or a file with --from, and not both");
    }
  });

  projectOptions(
    program
      .command("forgotten")
      .description(
        "print, one JSON line each, the persons forgotten since a position or a date, for bounda forget --from",
      )
      .requiredOption(
        "--since <date|position>",
        "a date such as 2026-11-01, or a position of the stream to read after",
        parseSince,
      ),
  ).action(async (options: ForgottenOptions) => {
    exitCode = await runForgotten(options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("forget")
      .description(
        "forget a person, or some categories of theirs; with --from, forget again, after restoring a backup, each person listed who still holds a key and whose forgetting the store does not hold",
      )
      .argument("[person]", "the id of the person to forget")
      .option(
        "--category <name>",
        "forget only this category of the person, as when a consent is withdrawn; repeat it for several",
        collect,
      )
      .option(
        "--objection",
        "after an objection you upheld (article 21): of what it reaches, keep only what a legal obligation or legal claims keep",
      )
      .option("--from <file>", "what bounda forgotten printed, or one person's id a line"),
  ).action(async (personId: string | undefined, options: ForgetOptions) => {
    exitCode = await runForget(personId, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("restrict")
      .description(
        "restrict the processing of a person's data on a ground of article 18(1), or of some categories of theirs: from then on it is only kept",
      )
      .argument("<person>", "the id of the person to restrict")
      .addOption(groundOption("why, as article 18(1) names it").makeOptionMandatory())
      .option(
        "--category <name>",
        "restrict only this category of the person; repeat it for several",
        collect,
      ),
  ).action(async (personId: string, options: RestrictCommandOptions) => {
    exitCode = await runRestrict(personId, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("unrestrict")
      .description(
        "lift a person's restrictions, telling them first: with a notice, announce the lift and lift it that long after; with given, lift it at once",
      )
      .argument("<person>", "the id of the person whose restrictions to lift")
      .requiredOption(
        "--notice <duration|given>",
        'how long before the lift the person is told, such as 7d, or "given" when they were told already',
        parseNotice,
      )
      .addOption(groundOption("lift only the restrictions on this ground"))
      .option(
        "--category <name>",
        "lift only this category from restrictions of categories; repeat it for several",
        collect,
      ),
  ).action(async (personId: string, options: UnrestrictCommandOptions) => {
    exitCode = await runUnrestrict(personId, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("redact")
      .description(
        "rectify a person's data (article 16): seal for good the fields listed of their events, which read as null from then on everywhere, and have every read model write null over its copies",
      )
      .argument("<person>", "the id of the person whose data is wrong")
      .requiredOption(
        "--from <file>",
        "the events, one a line as JSON, each as the person's export lists it with the fields to redact: {aggregateType, aggregateId, type, id, fields}",
      ),
  ).action(async (personId: string, options: RedactCommandOptions) => {
    exitCode = await runRedact(personId, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("recipients")
      .description(
        "print every implementation of the ports that send personal data, who receives it, how many persons were disclosed through it and its failed notices; with a person, print as JSON the recipients of their data, recorded in the access log",
      )
      .argument("[person]", "the id of the person whose recipients to print")
      .option("--json", "print every implementation as JSON", false),
  ).action(async (personId: string | undefined, options: RecipientsOptions) => {
    exitCode = await runRecipients(personId, options, cwd, stdout, stderr);
  });

  const personalData = program
    .command("personal-data")
    .description(
      "describe the personal data the app processes, export a person's, and accept a declaration that keeps less",
    );
  projectOptions(
    personalData
      .command("inventory")
      .description(
        "print the record of processing activities each law the app is under asks for, as the modules and the configuration describe them, and exit 1 while a field is not classified or looks personal unmarked",
      )
      .option(
        "--law <law>",
        "a law to print the record of, among those the tenant is under, or the app is when no tenant is named: once for each, instead of every one",
        eachLaw,
      )
      .addOption(new Option("--json", "print it as JSON").default(false).conflicts("markdown"))
      .addOption(new Option("--markdown", "print it as a Markdown document").default(false)),
  ).action(async (options: InventoryOptions) => {
    exitCode = await runInventory(options, cwd, stdout, stderr);
  });
  actingOptions(
    personalData
      .command("export")
      .description(
        "write, as JSON, everything the store holds that names a person, with each field's category, basis and retention, read and written a page at a time; recorded in the access log",
      )
      .argument("<person>", "the id of the person to export")
      .option(
        "--output <file>",
        "write it to this file, readable by its owner alone, and only once whole, instead of printing it",
      )
      .option(
        "--include-withheld",
        "open, still marked, what the export holds back, for the controller to weigh: text that may quote someone else's data, and what a law never lets the person be shown",
        false,
      )
      .option(
        "--law <law>",
        "a law the export is asked under, among those the tenant is under: once for each, and at least once where they are two or more",
        eachLaw,
      ),
  ).action(async (personId: string, options: ExportOptions) => {
    exitCode = await runExport(personId, options, cwd, stdout, stderr);
  });

  actingOptions(
    personalData
      .command("changes")
      .description(
        "print what the project declares that keeps personal data for less than the tenant's database accepted, which destroys nothing until --apply accepts it",
      )
      .option(
        "--apply",
        "accept it, once every instance runs the new declaration: the worker then destroys, for good, what is no longer kept",
        false,
      )
      .option(
        "--all-tenants",
        "every tenant that holds personal data, each through its own configuration",
        false,
      ),
  ).action(async (options: PersonalDataChangesOptions) => {
    exitCode = await runPersonalDataChanges(options, cwd, stdout, stderr);
  });

  const forgetLedger = program
    .command("forget-ledger")
    .description("look after a forget ledger outside the app");
  actingOptions(
    forgetLedger
      .command("prune")
      .description(
        "prune a SQL forget ledger past keepFor with no app of the tenant running, keeping what the tenant's database has not applied yet",
      )
      .option(
        "--all-tenants",
        "every tenant whose entries a ledger's store the configuration names holds, each through its own configuration, in every store that holds them",
        false,
      ),
  ).action(async (options: PruneLedgerOptions) => {
    exitCode = await runPruneLedger(options, cwd, stdout, stderr);
  });
  projectOptions(
    forgetLedger
      .command("stranded")
      .description(
        "print, one JSON line each, the entries of the tenant that no app applies, for bounda forget-ledger apply --from",
      ),
  ).action(async (options: ProjectOptions) => {
    exitCode = await runStranded(options, cwd, stdout, stderr);
  });
  actingOptions(
    forgetLedger
      .command("apply")
      .description(
        "apply again each entry listed, a forgetting, a change of restrictions, a redaction or a disclosure, as the reconciliation applies it",
      )
      .requiredOption("--from <file>", "what bounda forget-ledger stranded printed"),
  ).action(async (options: ApplyLedgerOptions) => {
    exitCode = await runApplyLedger(options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("status")
      .description(
        "print the version of the tables, every subscriber's lag and last failure, and how the backfill, forget ledger, key rotation and retention stand",
      )
      .option("--json", "print the status as JSON", false),
  ).action(async (options: StatusOptions) => {
    exitCode = await runStatus(options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("forget-tenant")
      .description(
        "forget a tenant as a whole: destroy its key, so nothing personal of it opens again in the database, its backups or a Durable Object's copies, and the app serves nothing but the notices to its recipients",
      )
      .argument("<tenant>", "the tenant to forget, the one the app serves")
      .option("--yes", "confirm: the tenant's data cannot be read again", false)
      .option(
        "--despite-legal-obligations",
        "destroy too the keys a legal obligation keeps, once their data was handed back",
        false,
      ),
  ).action(async (tenant: string, options: ForgetTenantOptions) => {
    exitCode = await runForgetTenant(tenant, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("freeze-tenant")
      .description(
        "freeze a tenant: no write of it lands, from this or any running instance, until it is unfrozen; reads go on, and bounda export-tenant hands it back as one cut",
      )
      .argument("<tenant>", "the tenant to freeze, the one the app serves"),
  ).action(async (tenant: string, options: ActingOptions) => {
    exitCode = await runFreezeTenant(tenant, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("unfreeze-tenant")
      .description("lift a tenant's freeze: it takes writes again, and the background work goes on")
      .argument("<tenant>", "the tenant to unfreeze, the one the app serves"),
  ).action(async (tenant: string, options: ActingOptions) => {
    exitCode = await runUnfreezeTenant(tenant, options, cwd, stdout, stderr);
  });

  actingOptions(
    program
      .command("export-tenant")
      .description(
        "hand a frozen tenant's data back to its controller, as JSON Lines: every person, event, scheduled command, dead letter, subscriber failure, remembered answer, read model row and forget ledger entry, every value opened, read and written a page at a time; recorded in the access log. Freeze it first with bounda freeze-tenant",
      )
      .argument("<tenant>", "the tenant to export, the one the app serves")
      .option(
        "--output <file>",
        "write it to this file, readable by its owner alone, and only once whole, instead of printing it",
      ),
  ).action(async (tenant: string, options: ExportTenantOptions) => {
    exitCode = await runExportTenant(tenant, options, cwd, stdout, stderr);
  });

  projectOptions(
    program
      .command("samples")
      .description("samples of what the store holds, to check today's code still reads it")
      .command("capture")
      .description(
        "write redacted samples of the events, process states and scheduled commands the store holds, a few of each shape per version: sealed values become null and person ids are replaced by stand-ins of the same form, so the file can be committed and checked with checkStoredSamples",
      )
      .option("--output <file>", "the file to write, under the root", "stored-samples.json")
      .option(
        "--per-version <n>",
        "samples of distinct shapes kept per type and schema version",
        parsePerVersion,
        DEFAULT_SAMPLES_PER_VERSION,
      ),
  ).action(async (options: CaptureSamplesOptions) => {
    exitCode = await runCaptureSamples(options, cwd, stdout, stderr);
  });

  program
    .command("check-tenant-export")
    .description(
      "check that a file bounda export-tenant wrote is whole, every part in its place and counted by its end, before the tenant is forgotten",
    )
    .argument("<file>", "the file the export was written to")
    .action(async (file: string) => {
      exitCode = await runCheckTenantExport(file, cwd, stdout, stderr);
    });

  const tenantKey = program
    .command("tenant-key")
    .description(
      "rotate the tenant's key and retire its older versions, rewrap every tenant's under a new master key, and look after the tenant key stores",
    );
  actingOptions(
    tenantKey
      .command("rotate")
      .description(
        "put a new version of the tenant's key in force: the worker rewraps every person's key and the database's key under it",
      )
      .option(
        "--reseal",
        "after a leak of the persons' keys themselves: replace every key that seals personal data, and the database's key, and seal it all again under the new ones",
        false,
      ),
  ).action(async (options: RotateTenantKeyOptions) => {
    exitCode = await runRotateTenantKey(options, cwd, stdout, stderr);
  });
  actingOptions(
    tenantKey
      .command("retire")
      .description(
        "remove the older versions of the tenant's key once nothing is wrapped under them: backups that need them open nothing personal any more",
      ),
  ).action(async (options: ActingOptions) => {
    exitCode = await runRetireTenantKeys(options, cwd, stdout, stderr);
  });
  projectOptions(
    tenantKey
      .command("rewrap-master")
      .description(
        "rewrap under the master key in force the key of every tenant every tenant key store the configuration names holds, each through its own configuration, their apps running or not: once none is left under a previous master key, remove those",
      ),
  ).action(async (options: ProjectOptions) => {
    exitCode = await runRewrapMaster(options, cwd, stdout, stderr);
  });
  projectOptions(
    tenantKey
      .command("status")
      .description(
        "read every tenant key store the configuration names, writing nothing: the tenants whose key is still under a previous master key, and every copy of a tenant's key in a store its configuration no longer names; exits with 2 while a store cannot be read, a forgotten tenant's key has a copy left, a tenant's only record is in such a store, or a forgotten tenant was made anew",
      )
      .option("--json", "print what it read as JSON", false),
  ).action(async (options: TenantKeyStatusOptions) => {
    exitCode = await runTenantKeyStatus(options, cwd, stdout, stderr);
  });
  actingOptions(
    tenantKey
      .command("remove-stale")
      .description(
        "remove every copy of a tenant's key in a tenant key store its configuration no longer names, once the store it names holds the same key or the tenant's forgetting; a copy that is the tenant's only record moves into the store it names first",
      )
      .argument("[tenants...]", "the tenants whose copies to remove (default: every tenant's)")
      .option(
        "--despite-lost-keys",
        "remove too a copy holding versions or file keys the named store neither holds nor retired: what was encrypted under them opens no more",
        false,
      )
      .option(
        "--despite-forgetting",
        "remove too a copy holding the tenant's forgetting while the named store holds a live record of it, made anew since: only for a tenant meant to live again",
        false,
      ),
  ).action(async (tenants: readonly string[], options: RemoveStaleOptions) => {
    exitCode = await runRemoveStale(tenants, options, cwd, stdout, stderr);
  });

  projectOptions(
    program
      .command("restore")
      .argument(
        "<copy>",
        "the copy of the database file, taken with VACUUM INTO or the sqlite3 shell",
      )
      .description(
        "put a copy of a SQLite file back in place, in one transaction through the app's own engine, under a running app or not",
      ),
  ).action(async (copy: string, options: ProjectOptions) => {
    exitCode = await runRestore(copy, options, cwd, stdout, stderr);
  });

  projectOptions(
    program
      .command("restored")
      .description(
        "say the database was restored from a copy while the app was stopped: every instance starts its background jobs over, without the holds the copy brought back",
      )
      .option(
        "--again",
        "count the restore though the database stands exactly where handling the last one left it: the copy was taken right then",
      ),
  ).action(async (options: ProjectOptions & { readonly again?: boolean }) => {
    exitCode = await runRestored(options, cwd, stdout, stderr);
  });

  program
    .command("rekey")
    .description(
      "encrypt under the tenant's key in force every database file still in the clear or under an earlier key; exits with 2 while another connection keeps one from it",
    )
    .option("--root <dir>", "project root (default: current directory)")
    .option("--config <file>", "configuration module under the root", "bounda.config.ts")
    .option(
      "--tenant <name>",
      "the tenant whose files to encrypt, for a configuration that is a function of the tenant (default: BOUNDA_TENANT)",
    )
    .action(async (options: ProjectOptions) => {
      exitCode = await runRekey({ ...options, errorText: false }, cwd, stdout, stderr);
    });

  program
    .command("migrate")
    .description(
      "bring Bounda's tables to this release's version in every database of the configuration, before a deploy",
    )
    .option("--root <dir>", "project root (default: current directory)")
    .option("--config <file>", "configuration module under the root", "bounda.config.ts")
    .option(
      "--tenant <name>",
      "the tenant whose databases to migrate, for a configuration that is a function of the tenant (default: BOUNDA_TENANT)",
    )
    .action(async (options: ProjectOptions) => {
      exitCode = await runMigrate({ ...options, errorText: false }, cwd, stdout, stderr);
    });

  try {
    await program.parseAsync([...argv], { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? EXIT_OK : EXIT_CONVENTION;
    }
    return failed(stderr, error, resolveErrorText({ env: process.env, ignoreInvalidEnv: true }));
  }
};
