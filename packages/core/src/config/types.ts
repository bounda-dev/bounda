import type { AdapterDefinition } from "../adapter/adapter-definition.ts";
import type { DurationInput, Retention, RetentionInput } from "../contracts/duration.ts";
import type { ForgetLedgerSource } from "../kernel/personal-data/forget-ledger.ts";
import type { KeyWrapperDefinition } from "../kernel/personal-data/key-wrapper.ts";
import type { TenantKeySource } from "../kernel/personal-data/tenant-key-source.ts";
import type { Distinct, PrivacyLaw } from "../modules/law.ts";
import type { AppLaws, AppPortsConfig } from "../register/index.ts";

/**
 * How failed policy and process handlers and scheduled commands are retried.
 */
export interface RetryConfig {
  readonly strategy: "none" | "fixed" | "linear" | "exponential";
  readonly maxAttempts?: number;
  readonly baseDelay?: DurationInput;
  readonly maxDelay?: DurationInput;
}

/**
 * Runtime settings for policies.
 */
export interface PoliciesConfig {
  /**
   * How a failed policy run, or a failed command scheduled with `delay`, is retried: a policy run
   * takes the one of the aggregate the policy belongs to, a scheduled command that of the aggregate
   * it is for. Defaults to exponential, 3 attempts, 1 second to 30 seconds, and in `overrides` to
   * `runtime.policies.retry`.
   */
  readonly retry?: RetryConfig;
  /**
   * How long one run of a policy handler may take before it is abandoned. Defaults to 30 seconds,
   * and in `overrides` to `runtime.policies.timeout`.
   */
  readonly timeout?: DurationInput;
  /**
   * How many commands deep a chain of reactions may go before a command is refused with
   * `ChainDepthExceededError`, counted for every command dispatched. Defaults to 25, and in
   * `overrides` to `runtime.policies.maxChainDepth`.
   */
  readonly maxChainDepth?: number;
}

/**
 * Runtime settings for processes.
 */
export interface ProcessesConfig {
  readonly retry?: RetryConfig;
  /**
   * How long an instance lives before its `at-timeout` runs, for processes whose `config` sets no
   * `timeout`. Defaults to 7 days, and in `overrides` to `runtime.processes.timeout`.
   */
  readonly timeout?: DurationInput;
  /**
   * How long one run of a process handler, for an event or a deadline, may take. Past it the run
   * is abandoned: its commands still running stop, later ones are refused with
   * `REACTION_ABANDONED`, and its `signal` aborts. Defaults to 30 seconds, and in `overrides` to
   * `runtime.processes.handlerTimeout`.
   */
  readonly handlerTimeout?: DurationInput;
}

/**
 * Runtime settings for command handlers that one aggregate may override.
 */
export interface AggregateCommandsConfig {
  /**
   * How long one run of a command handler may take. Past it, the dispatch rejects with
   * `HANDLER_TIMEOUT`, the handler's `signal` aborts and nothing it returns is stored. Each retry
   * after a concurrency conflict gets its own. Defaults to `runtime.commands.timeout`.
   */
  readonly timeout?: DurationInput;
}

/**
 * Runtime settings for the command pipeline.
 */
export interface CommandsRuntimeConfig {
  /**
   * How long one run of a command handler may take. Past it, the dispatch rejects with
   * `HANDLER_TIMEOUT`, the handler's `signal` aborts and nothing it returns is stored. Each retry
   * after a concurrency conflict gets its own. Defaults to 30 seconds.
   */
  readonly timeout?: DurationInput;
  readonly concurrencyRetries?: number;
  /**
   * How long a command dispatched with an `idempotencyKey` is remembered, so a dispatch with the
   * same key answers the same. Past it the key is free again, and the scheduled-command worker
   * purges the record. Defaults to 24 hours.
   */
  readonly idempotencyKeyLifetime?: DurationInput;
}

/**
 * Runtime settings for the event dispatcher.
 */
export interface DispatcherConfig {
  /**
   * How long the dispatcher waits between passes when it has to poll, and the pace while it is
   * catching up. Defaults to 100 ms.
   */
  readonly pollInterval?: DurationInput;
  /**
   * With an adapter that pushes notifications, how long an idle dispatcher waits for one before
   * running a pass anyway. Defaults to 30 seconds. Ignored without notifications.
   */
  readonly idleInterval?: DurationInput;
  readonly batchSize?: number;
  /**
   * How long a projection batch keeps its transaction open. Past it, the batch commits what it
   * has projected and the rest is delivered next, so a slow batch never holds SQLite's single
   * writer, or a remote libSQL transaction, for longer. Rebuilds honour it too.
   * Defaults to 250 ms.
   */
  readonly projectionBatchTime?: DurationInput;
  /**
   * How long background passes leave a subscriber alone after a batch of it failed: `baseDelay`
   * after the first failure, doubling with each one after it up to `maxDelay`. The first batch
   * that goes through resets it, and so does another subscriber recovering from failures of its
   * own, which says the database is back. Defaults to 1 second and 30 seconds.
   */
  readonly backoff?: BackoffConfig;
  /**
   * How `catchUpReadModels({ through })`, and read-your-writes with it, waits for the read models
   * a command changed: for at most `timeout`, reading the checkpoint of one another process is
   * busy with every `pollInterval`. Past `timeout` it logs a warning and lets the request read
   * what is there. Defaults to 2 seconds and 15 milliseconds.
   */
  readonly catchUp?: CatchUpConfig;
}

/**
 * What a function of the tenant `bounda.config.ts` exports is called with.
 */
export interface TenantConfigArgs {
  /**
   * The tenant the app serves: `DEFAULT_TENANT` unless the host names another, as `boot({ tenant
   * })`, `BOUNDA_TENANT`, `bounda --tenant` or React Router's `boundaMiddleware({ tenant })` do.
   */
  readonly tenant: string;
}

/**
 * What `bounda.config.ts` exports: one configuration, or a function that gives each tenant its
 * own, its database above all.
 */
export type ProjectConfig = Config | ((args: TenantConfigArgs) => Config);

/**
 * What `bounda.config.ts` may export as `tenants`: the tenants it serves, or a function that
 * resolves to them, for a configuration that is a function of the tenant. A command that goes
 * through every tenant, as `bounda forget-ledger prune --all-tenants` and
 * `bounda tenant-key rewrap-master`, reaches these beside those its stores list: what a
 * configuration that gives each tenant stores of its own needs.
 */
export type ProjectTenants =
  readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

/**
 * The laws one tenant is under, as `runtime.personalData.laws` takes them: some of those the
 * current project's `bounda.personal-data.ts` declares, at least one and none twice, in any order.
 */
export type TenantLaws = Distinct<AppLaws[number]>;

/**
 * Runtime settings for personal data. App-wide only: a person's events span aggregates, so their
 * inactivity is one clock, not one per aggregate.
 */
export interface PersonalDataConfig {
  /**
   * The privacy laws the tenant is under, some of those `bounda.personal-data.ts` declares in
   * `laws`: a list, or a function of the tenant that returns one. The declaration is checked under
   * every law the app declares, and only the tenant's decide what is done with its data: what
   * outlives a forgetting, which objections are weighed, what an export, the record of processing
   * and `recipientsOf` say, and where each store may be kept. A tenant that leaves a law, or comes
   * under one, changes what its database accepted, so nothing that law kept is destroyed until
   * `acceptPersonalDataChanges`. Without it, or where the function returns nothing, every law the
   * app declares. Where no tenant is known, as in a Cloudflare Worker, a function is not called and
   * every law applies. The app does not start, with `ConfigurationError`, for a law it does not
   * declare, an empty list, or one named twice.
   */
  readonly laws?: TenantLaws | ((args: TenantConfigArgs) => TenantLaws | undefined) | undefined;
  /**
   * How long a person may go without an event of the app's aggregates naming them before the
   * runtime forgets them, as `forget` does, with `reason: "retention"`. A person whose processing
   * is restricted is left alone until it is lifted, and one active again after being forgotten
   * starts a new clock. A duration, or whole calendar months or years, `"6y"`, as a category's
   * retention. No default: without it nobody is forgotten for inactivity.
   */
  readonly retention?: RetentionInput;
  /**
   * The master key, which wraps every tenant's key, so neither a copy of the database nor one of
   * the tenant key store opens a personal field without it: `masterKey({ from:
   * "BOUNDA_MASTER_KEY" })`, or a wrapper of your own through `defineKeyWrapper`. Built from the
   * host's environment when the app starts. Required once the registry marks a field personal,
   * unless the storage brings one, as `memory()` does: the app does not start without it.
   */
  readonly keyWrapper?: KeyWrapperDefinition;
  /**
   * Where the key of each tenant lives, wrapped under the master key and apart from every
   * tenant's database, so `forgetTenant` destroys it for every copy of the database at once: an
   * adapter pointed at another database, such as `sqlite({ path: "./keys/tenant-keys.db" })`,
   * `kvTenantKeys({ binding })` from `@bounda-dev/cloudflare`, or a store of your own through
   * `defineTenantKeyStore`. Required with `keyWrapper`, unless the storage brings one, as
   * `memory()` does. Under a storage that declares a `location`, it must declare the same.
   */
  readonly tenantKeys?: TenantKeySource;
  /**
   * The tenant key stores the tenant's key was kept in before `tenantKeys`, as a move to another
   * store leaves them, holding a copy of its record until it is removed: nothing else names them.
   * The app never opens one when it starts. `forgetTenant`, `removeKeyCopies`,
   * `bounda tenant-key status`, `remove-stale` and `rewrap-master` read each, as on Cloudflare
   * `createWorker`'s `scheduled` does, and the record of processing lists them.
   */
  readonly formerTenantKeys?: readonly TenantKeySource[];
  /**
   * Where every forgetting is recorded outside the database, so restoring a backup taken before
   * someone was forgotten forgets them again, and how the app reconciles with it. Required once
   * the app declares personal data, a category in `bounda.personal-data.ts`, a field marked
   * `personal()` or `person()`, or a read model that projects `PersonalDataForgotten`: the app
   * does not start without it, with `ConfigurationError`, unless the storage brings one, as
   * `memory()` and SQLite in memory do, whose data no backup outlives.
   */
  readonly forgetLedger?: ForgetLedgerConfig;
  /**
   * The forget ledgers the tenant's entries were kept in before `forgetLedger.store`, as a move to
   * another store leaves them, holding its entries until they are pruned or the tenant is
   * forgotten: nothing else names them. The app's reconciliation reads each before the ledger in
   * force, at the start, at its periodic pass and wherever it finds a restore, and applies what the
   * database lacks; one that cannot be opened or read fails the reconciliation, held and tried
   * again; after its periodic reconciliation the app prunes each that prunes past
   * `forgetLedger.keepFor`. Named without `forgetLedger`, they are reconciled alone, and kept until
   * the tenant is forgotten. A store another tenant's configuration names is read by no
   * reconciliation of this tenant until this list names it.
   * `bounda forget-ledger prune --all-tenants` prunes each, `bounda forget-ledger stranded` reads
   * each for the entries no app applies, `forgetTenant` records again the disclosures each holds
   * and clears each once every recipient is told, and the record of processing lists them.
   */
  readonly formerForgetLedgers?: readonly ForgetLedgerSource[];
}

/**
 * The `runtime.personalData.forgetLedger` of the configuration. Every forgetting, restriction,
 * redaction and disclosure writes its intention to the ledger before it commits, and nothing is
 * forgotten, restricted, redacted or disclosed that the ledger did not take: the call fails with
 * `ForgetLedgerUnavailableError`, having changed nothing, so calling again is safe. When the app
 * starts, and every `reconcileEvery` while it runs, it reads the ledger and commits again each
 * forgetting the database does not hold whose person still holds a key it names: one a restored
 * backup rolled back, or one whose commit never happened. The start waits for that
 * reconciliation, and fails with `ForgetLedgerUnreconciledError` when the ledger cannot be read;
 * a read that finds the database restored under the running app fails with
 * `RestoreUnreconciledError` until the ledger is reconciled with it, and so does a command that
 * concerns a person while it cannot be; policies, processes and scheduled commands wait. Commands
 * that touch no personal data never call the ledger.
 */
export interface ForgetLedgerConfig {
  /**
   * The ledger: an adapter pointed at another database, such as
   * `sqlite({ path: "./ledger/forget-ledger.db" })`, whose ledger table it creates there,
   * `durableObjectForgetLedger({ storage })` from `@bounda-dev/cloudflare`, or a ledger of your own through
   * `defineForgetLedger`. Under a storage that declares a `location`, it must declare the same.
   */
  readonly store: ForgetLedgerSource;
  /**
   * How often the running app reads the ledger again, one instance at a time across all of them,
   * so a database restored while the app runs forgets again within that time. Defaults to
   * `DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS` (five minutes). A host that wakes only for
   * `nextDueAt`, such as a Durable Object, reconciles at every start instead, which restoring its
   * storage causes, and on the passes it runs for other work.
   */
  readonly reconcileEvery?: DurationInput;
  /**
   * How long the ledger keeps each entry after the forgetting: set it longer than the oldest backup
   * you can restore, since a backup older than that brings back whom the pruned entries named. No
   * default: entries are kept until their tenant is forgotten and every recipient of its data told,
   * which clears them whatever this says.
   */
  readonly keepFor?: DurationInput;
  /**
   * How long each call to the ledger may take before it is given up with
   * `ForgetLedgerTimeoutError`. Defaults to `DEFAULT_FORGET_LEDGER_TIMEOUT_MS` (ten seconds).
   */
  readonly timeout?: DurationInput;
}

export interface ResolvedForgetLedgerConfig {
  readonly store: ForgetLedgerSource;
  readonly reconcileEveryMs: number;
  /**
   * `null` when entries are kept until their tenant's forgetting clears them.
   */
  readonly keepForMs: number | null;
  readonly timeoutMs: number;
}

/**
 * Runtime settings for dead letters.
 */
export interface DeadLettersConfig {
  /**
   * How long a letter is kept once retried or discarded. Past it, the scheduled-command worker
   * removes it, its error text with it, unless a person it holds data of is restricted and that
   * data still opens, until the restriction is lifted; a `failed` letter is never removed.
   * Defaults to 30 days, `DEFAULT_DEAD_LETTER_RETENTION_MS`.
   */
  readonly retention?: DurationInput;
}

/**
 * Runtime settings for the last failure the runtime keeps of each subscriber.
 */
export interface SubscriberFailuresConfig {
  /**
   * How long a subscriber's last failure is kept once the subscriber got past it, or, for a
   * subscriber the app no longer runs, after it last failed. Past it, the scheduled-command worker
   * removes it, its error text with it, unless a person its text is sealed under is restricted and
   * the text still opens, until the restriction is lifted. Defaults to 30 days,
   * `DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS`.
   */
  readonly retention?: DurationInput;
}

/**
 * Whether the runtime's logs and spans carry the text of an error: `"omit"` keeps its class name
 * and its `code` only; `"include"` adds its message and its stack.
 */
export type ErrorText = "omit" | "include";

/**
 * Runtime settings for what the logs and spans carry.
 */
export interface TelemetryConfig {
  /**
   * Defaults to `"omit"`: an error's message may quote a handler's input, personal data
   * included, and logs and traces keep it in the clear, where `forget` never reaches. A dead
   * letter keeps the text sealed under the person, and its id is in the log line that filed it.
   * `createTestApp` and the dev server of `@bounda-dev/react-router` default to `"include"`.
   */
  readonly errorText?: ErrorText;
}

/**
 * The `backoff` of the dispatcher's settings.
 */
export interface BackoffConfig {
  readonly baseDelay?: DurationInput;
  readonly maxDelay?: DurationInput;
}

/**
 * The `catchUp` of the dispatcher's settings.
 */
export interface CatchUpConfig {
  readonly timeout?: DurationInput;
  readonly pollInterval?: DurationInput;
}

/**
 * Snapshots of one aggregate's state: a cache of the fold a subscriber writes in the background,
 * which a command's load starts from instead of the stream's first event. Never the source of
 * truth: one that is missing, from other code or doubtful is ignored.
 */
export interface SnapshotConfig {
  /**
   * A stream is snapshotted each time its version reaches a multiple of `every`.
   */
  readonly every: number;
  /**
   * The share of the loads from a snapshot, 0 to 1, checked against a fold of the whole stream.
   * A snapshot that folds to a different state is logged, dropped and not used. Defaults to
   * `DEFAULT_SNAPSHOT_VERIFY`; an app from `createTestApp` checks every load and throws instead.
   */
  readonly verify?: number;
  /**
   * Part of what a snapshot is valid for, next to the fingerprint the generator computes from the
   * modules that shape the state. Raise it to retire every snapshot of the aggregate when the
   * fold changed through something the fingerprint cannot see, such as a dependency. Defaults to
   * `DEFAULT_SNAPSHOT_VERSION`.
   */
  readonly version?: number;
}

/**
 * Settings one aggregate may override.
 */
export interface AggregateOverrides {
  readonly commands?: AggregateCommandsConfig;
  readonly policies?: PoliciesConfig;
  readonly processes?: ProcessesConfig;
  /**
   * Opts the aggregate into snapshots; without it none are taken.
   */
  readonly snapshot?: SnapshotConfig;
}

/**
 * Which role this process plays. `web` dispatches commands and answers queries but runs no
 * background work; `worker` runs projections, policies, processes and scheduled commands;
 * `all` does both.
 */
export type RuntimeRole = "web" | "worker" | "all";

/**
 * The `runtime` section of the configuration.
 */
export interface RuntimeConfig {
  readonly role?: RuntimeRole;
  readonly commands?: CommandsRuntimeConfig;
  readonly policies?: PoliciesConfig;
  readonly processes?: ProcessesConfig;
  readonly dispatcher?: DispatcherConfig;
  readonly personalData?: PersonalDataConfig;
  readonly deadLetters?: DeadLettersConfig;
  readonly subscriberFailures?: SubscriberFailuresConfig;
  readonly telemetry?: TelemetryConfig;
  readonly overrides?: Readonly<Record<string, AggregateOverrides>>;
}

/**
 * Which implementation each port of each aggregate or read model uses, by module and port in
 * camelCase, with the implementation's file name as the value: `{ order: { notifier: "smtp" } }`. A port with
 * one implementation may be left out; one with several must be named. The generator emits this
 * type for the project, so `defineConfig` checks the names.
 */
export type PortsConfig = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * The `ports` section of the configuration: optional as long as every port of the
 * project has one implementation, required as soon as one has several.
 */
export type PortsSection =
  Record<never, never> extends AppPortsConfig
    ? { readonly ports?: AppPortsConfig }
    : { readonly ports: AppPortsConfig };

/**
 * What `bounda.config.ts` exports.
 */
export type Config = {
  readonly storage: AdapterDefinition;
  readonly readModels?: Readonly<Record<string, AdapterDefinition>>;
  readonly runtime?: RuntimeConfig;
} & PortsSection;

export interface ResolvedRetryConfig {
  readonly strategy: "none" | "fixed" | "linear" | "exponential";
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface ResolvedPoliciesConfig {
  readonly retry: ResolvedRetryConfig;
  readonly timeoutMs: number;
  readonly maxChainDepth: number;
}

export interface ResolvedProcessesConfig {
  readonly retry: ResolvedRetryConfig;
  readonly timeoutMs: number;
  readonly handlerTimeoutMs: number;
}

export interface ResolvedCommandsConfig {
  readonly timeoutMs: number;
}

export interface ResolvedSnapshotConfig {
  readonly every: number;
  readonly verify: number;
  readonly version: number;
}

export interface ResolvedAggregateRuntime {
  readonly commands: ResolvedCommandsConfig;
  readonly policies: ResolvedPoliciesConfig;
  readonly processes: ResolvedProcessesConfig;
  /**
   * `null` for an aggregate that takes no snapshots.
   */
  readonly snapshot: ResolvedSnapshotConfig | null;
}

/**
 * The configuration after validation and defaults: every field present, durations in
 * milliseconds, one resolved runtime block per aggregate through `forAggregate`.
 */
export interface ResolvedConfig {
  readonly storage: AdapterDefinition;
  readonly readModels: Readonly<Record<string, AdapterDefinition>>;
  readonly runtime: {
    readonly role: RuntimeRole;
    readonly commands: ResolvedCommandsConfig & {
      readonly concurrencyRetries: number;
      readonly idempotencyKeyLifetimeMs: number;
    };
    readonly policies: ResolvedPoliciesConfig;
    readonly processes: ResolvedProcessesConfig;
    readonly dispatcher: {
      readonly pollIntervalMs: number;
      readonly idleIntervalMs: number;
      readonly batchSize: number;
      readonly projectionBatchTimeMs: number;
      readonly backoff: { readonly baseDelayMs: number; readonly maxDelayMs: number };
      readonly catchUp: { readonly timeoutMs: number; readonly pollIntervalMs: number };
    };
    readonly personalData: {
      /**
       * The privacy laws the tenant is under, by name, among those `bounda.personal-data.ts`
       * declares.
       */
      readonly laws: readonly PrivacyLaw[];
      /**
       * `null` when no retention is configured.
       */
      readonly retention: Retention | null;
      /**
       * `null` when no key wrapper is configured.
       */
      readonly keyWrapper: KeyWrapperDefinition | null;
      /**
       * `null` when no tenant key store is configured.
       */
      readonly tenantKeys: TenantKeySource | null;
      readonly formerTenantKeys: readonly TenantKeySource[];
      /**
       * `null` when no forget ledger is configured.
       */
      readonly forgetLedger: ResolvedForgetLedgerConfig | null;
      readonly formerForgetLedgers: readonly ForgetLedgerSource[];
    };
    readonly deadLetters: { readonly retentionMs: number };
    readonly subscriberFailures: { readonly retentionMs: number };
    readonly telemetry: { readonly errorText: ErrorText };
    readonly overrides: Readonly<Record<string, ResolvedAggregateRuntime>>;
  };
  readonly ports: PortsConfig;
  forAggregate(name: string): ResolvedAggregateRuntime;
}
