import { z } from "zod";
import { isAdapterDefinition } from "../adapter/adapter-definition.ts";
import { parseDuration, parseRetention } from "../contracts/duration.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { Law } from "../kernel/laws/law.ts";
import {
  type ForgetLedgerSource,
  isForgetLedgerSource,
} from "../kernel/personal-data/forget-ledger.ts";
import {
  isKeyWrapperDefinition,
  type KeyWrapperDefinition,
} from "../kernel/personal-data/key-wrapper.ts";
import {
  isTenantKeySource,
  type TenantKeySource,
} from "../kernel/personal-data/tenant-key-source.ts";
import {
  DEFAULT_BACKOFF_BASE_DELAY_MS,
  DEFAULT_BACKOFF_MAX_DELAY_MS,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CATCH_UP_POLL_MS,
  DEFAULT_CATCH_UP_TIMEOUT_MS,
  DEFAULT_COMMANDS,
  DEFAULT_CONCURRENCY_RETRIES,
  DEFAULT_DEAD_LETTER_RETENTION_MS,
  DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
  DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
  DEFAULT_IDEMPOTENCY_KEY_LIFETIME_MS,
  DEFAULT_IDLE_INTERVAL_MS,
  DEFAULT_POLICIES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROCESSES,
  DEFAULT_PROJECTION_BATCH_TIME_MS,
  DEFAULT_SNAPSHOT_VERIFY,
  DEFAULT_SNAPSHOT_VERSION,
  DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS,
} from "./defaults.ts";
import { checkFormerLedgers } from "./former-ledgers.ts";
import { checkLocations } from "./locations.ts";
import { tenantLawsOf } from "./tenant-laws.ts";
import type {
  Config,
  PersonalDataConfig,
  ResolvedAggregateRuntime,
  ResolvedCommandsConfig,
  ResolvedConfig,
  ResolvedForgetLedgerConfig,
  ResolvedPoliciesConfig,
  ResolvedProcessesConfig,
  ResolvedRetryConfig,
  ResolvedSnapshotConfig,
} from "./types.ts";

const duration = z.union([z.number(), z.string()]).transform((value, context) => {
  try {
    return parseDuration(value);
  } catch (error) {
    context.addIssue({ code: "custom", message: (error as Error).message });
    return z.NEVER;
  }
});

const timeout = duration.refine((milliseconds) => milliseconds > 0, {
  message: "Expected a duration longer than 0",
});

const retention = z.union([z.number(), z.string()]).transform((value, context) => {
  try {
    const parsed = parseRetention(value);
    if (parsed.months > 0 || parsed.ms > 0) return parsed;
    context.addIssue({ code: "custom", message: "Expected a retention longer than 0" });
  } catch (error) {
    context.addIssue({ code: "custom", message: (error as Error).message });
  }
  return z.NEVER;
});

const adapter = z.custom<Config["storage"]>(isAdapterDefinition, {
  message: "Expected an adapter definition such as sqlite({ ... })",
});

const retry = z.strictObject({
  strategy: z.enum(["none", "fixed", "linear", "exponential"]),
  maxAttempts: z.int().min(1).optional(),
  baseDelay: duration.optional(),
  maxDelay: duration.optional(),
});

const commands = z.strictObject({
  timeout: timeout.optional(),
});

const policies = z.strictObject({
  retry: retry.optional(),
  timeout: timeout.optional(),
  maxChainDepth: z.int().min(1).optional(),
});

const processes = z.strictObject({
  retry: retry.optional(),
  timeout: duration.optional(),
  handlerTimeout: timeout.optional(),
});

const snapshot = z.strictObject({
  every: z.int().min(1),
  verify: z.number().min(0).max(1).optional(),
  version: z.int().min(1).optional(),
});

const overrides = z.strictObject({
  commands: commands.optional(),
  policies: policies.optional(),
  processes: processes.optional(),
  snapshot: snapshot.optional(),
});

const tenantKeySource = z.custom<TenantKeySource>(isTenantKeySource, {
  message:
    'Expected a tenant key store such as sqlite({ path: "./keys/tenant-keys.db" }) or one from defineTenantKeyStore',
});

const forgetLedgerSource = z.custom<ForgetLedgerSource>(isForgetLedgerSource, {
  message:
    'Expected an adapter such as sqlite({ path: "./ledger/forget-ledger.db" }) or a forget ledger such as durableObjectForgetLedger({ storage })',
});

const forgetLedger = z
  .strictObject({
    store: forgetLedgerSource,
    reconcileEvery: timeout.optional(),
    // Gone in favour of always strict: named, rather than refused as a key it does not know.
    strict: z
      .never({
        error:
          "strict is gone: the forget ledger is always strict, so nothing is forgotten, restricted, redacted or disclosed that it has not taken, and the app does not start until it is reconciled; remove the option",
      })
      .optional(),
    keepFor: timeout.optional(),
    timeout: timeout.optional(),
  })
  .refine(
    ({ reconcileEvery = DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS, keepFor }) =>
      keepFor === undefined || keepFor > reconcileEvery,
    {
      message:
        "Expected keepFor longer than reconcileEvery, or entries go before a round reads them",
      path: ["keepFor"],
    },
  );

const runtime = z.strictObject({
  role: z.enum(["web", "worker", "all"]).optional(),
  commands: commands
    .extend({
      concurrencyRetries: z.int().min(0).optional(),
      idempotencyKeyLifetime: timeout.optional(),
    })
    .optional(),
  policies: policies.optional(),
  processes: processes.optional(),
  dispatcher: z
    .strictObject({
      pollInterval: duration.optional(),
      idleInterval: duration.optional(),
      batchSize: z.int().min(1).optional(),
      projectionBatchTime: duration.optional(),
      backoff: z
        .strictObject({ baseDelay: duration.optional(), maxDelay: duration.optional() })
        .optional(),
      catchUp: z
        .strictObject({ timeout: duration.optional(), pollInterval: duration.optional() })
        .optional(),
    })
    .optional(),
  personalData: z
    .strictObject({
      laws: z
        .custom<NonNullable<PersonalDataConfig["laws"]>>(
          (given) => Array.isArray(given) || typeof given === "function",
          {
            message:
              "Expected a list of some of the laws bounda.personal-data.ts declares, or a function of the tenant that returns one",
          },
        )
        .optional(),
      retention: retention.optional(),
      keyWrapper: z
        .custom<KeyWrapperDefinition>(isKeyWrapperDefinition, {
          message: 'Expected a key wrapper such as masterKey({ from: "BOUNDA_MASTER_KEY" })',
        })
        .optional(),
      forgetLedger: forgetLedger.optional(),
      tenantKeys: tenantKeySource.optional(),
      formerTenantKeys: z.array(tenantKeySource).readonly().optional(),
      formerForgetLedgers: z.array(forgetLedgerSource).readonly().optional(),
    })
    .optional(),
  deadLetters: z.strictObject({ retention: timeout.optional() }).optional(),
  subscriberFailures: z.strictObject({ retention: timeout.optional() }).optional(),
  telemetry: z.strictObject({ errorText: z.enum(["omit", "include"]).optional() }).optional(),
  overrides: z.record(z.string(), overrides).optional(),
});

const ports = z.record(z.string(), z.record(z.string(), z.string().min(1)));

const configSchema = z.strictObject({
  storage: adapter,
  readModels: z.record(z.string(), adapter).optional(),
  runtime: runtime.optional(),
  ports: ports.optional(),
});

type ParsedRetry = z.output<typeof retry>;
type ParsedCommands = z.output<typeof commands>;
type ParsedPolicies = z.output<typeof policies>;
type ParsedProcesses = z.output<typeof processes>;
type ParsedSnapshot = z.output<typeof snapshot>;
type ParsedForgetLedger = z.output<typeof forgetLedger>;

const resolveRetry = (
  parsed: ParsedRetry | undefined,
  base: ResolvedRetryConfig,
): ResolvedRetryConfig =>
  parsed === undefined
    ? base
    : {
        strategy: parsed.strategy,
        maxAttempts: parsed.maxAttempts ?? base.maxAttempts,
        baseDelayMs: parsed.baseDelay ?? base.baseDelayMs,
        maxDelayMs: parsed.maxDelay ?? base.maxDelayMs,
      };

const resolveCommands = (
  parsed: ParsedCommands | undefined,
  base: ResolvedCommandsConfig,
): ResolvedCommandsConfig => ({
  timeoutMs: parsed?.timeout ?? base.timeoutMs,
});

const resolvePolicies = (
  parsed: ParsedPolicies | undefined,
  base: ResolvedPoliciesConfig,
): ResolvedPoliciesConfig => ({
  retry: resolveRetry(parsed?.retry, base.retry),
  timeoutMs: parsed?.timeout ?? base.timeoutMs,
  maxChainDepth: parsed?.maxChainDepth ?? base.maxChainDepth,
});

const resolveProcesses = (
  parsed: ParsedProcesses | undefined,
  base: ResolvedProcessesConfig,
): ResolvedProcessesConfig => ({
  retry: resolveRetry(parsed?.retry, base.retry),
  timeoutMs: parsed?.timeout ?? base.timeoutMs,
  handlerTimeoutMs: parsed?.handlerTimeout ?? base.handlerTimeoutMs,
});

const resolveSnapshot = (parsed: ParsedSnapshot | undefined): ResolvedSnapshotConfig | null =>
  parsed === undefined
    ? null
    : {
        every: parsed.every,
        verify: parsed.verify ?? DEFAULT_SNAPSHOT_VERIFY,
        version: parsed.version ?? DEFAULT_SNAPSHOT_VERSION,
      };

const resolveForgetLedger = (
  parsed: ParsedForgetLedger | undefined,
): ResolvedForgetLedgerConfig | null =>
  parsed === undefined
    ? null
    : {
        store: parsed.store,
        reconcileEveryMs: parsed.reconcileEvery ?? DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
        keepForMs: parsed.keepFor ?? null,
        timeoutMs: parsed.timeout ?? DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
      };

const formatIssues = (issues: readonly z.core.$ZodIssue[]): string =>
  issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");

export interface ResolveConfigFunction {
  // `laws` are those the app declares, and `tenant` whose configuration it is, `null` where none is
  // known: every law then applies unless the configuration names some whoever the tenant is.
  (config: Config, laws: readonly Law[], tenant: string | null): ResolvedConfig;
}

export const resolveConfig: ResolveConfigFunction = (config, laws, tenant) => {
  const result = configSchema.safeParse(config);
  if (!result.success) {
    throw new ConfigurationError(`Invalid bounda.config.ts:\n${formatIssues(result.error.issues)}`);
  }
  const parsed = result.data;
  const names = laws.map(({ name }) => name);
  const active = tenantLawsOf({ given: parsed.runtime?.personalData?.laws, laws, tenant });
  for (const definition of [parsed.storage, ...Object.values(parsed.readModels ?? {})]) {
    definition.check?.(config, names);
  }
  checkFormerLedgers({
    storage: parsed.storage,
    forgetLedger: parsed.runtime?.personalData?.forgetLedger?.store,
    formerForgetLedgers: parsed.runtime?.personalData?.formerForgetLedgers ?? [],
  });
  checkLocations({
    storage: parsed.storage,
    readModels: parsed.readModels ?? {},
    tenantKeys: parsed.runtime?.personalData?.tenantKeys,
    forgetLedger: parsed.runtime?.personalData?.forgetLedger?.store,
    keyWrapper: parsed.runtime?.personalData?.keyWrapper,
    laws,
    active,
  });
  const baseCommands = resolveCommands(parsed.runtime?.commands, DEFAULT_COMMANDS);
  const basePolicies = resolvePolicies(parsed.runtime?.policies, DEFAULT_POLICIES);
  const baseProcesses = resolveProcesses(parsed.runtime?.processes, DEFAULT_PROCESSES);
  const defaultsForAggregate: ResolvedAggregateRuntime = {
    commands: baseCommands,
    policies: basePolicies,
    processes: baseProcesses,
    snapshot: null,
  };
  const resolvedOverrides = Object.fromEntries(
    Object.entries(parsed.runtime?.overrides ?? {}).map(([aggregate, override]) => [
      aggregate,
      {
        commands: resolveCommands(override.commands, baseCommands),
        policies: resolvePolicies(override.policies, basePolicies),
        processes: resolveProcesses(override.processes, baseProcesses),
        snapshot: resolveSnapshot(override.snapshot),
      } satisfies ResolvedAggregateRuntime,
    ]),
  );

  return {
    storage: parsed.storage,
    readModels: parsed.readModels ?? {},
    runtime: {
      role: parsed.runtime?.role ?? "all",
      commands: {
        ...baseCommands,
        concurrencyRetries:
          parsed.runtime?.commands?.concurrencyRetries ?? DEFAULT_CONCURRENCY_RETRIES,
        idempotencyKeyLifetimeMs:
          parsed.runtime?.commands?.idempotencyKeyLifetime ?? DEFAULT_IDEMPOTENCY_KEY_LIFETIME_MS,
      },
      policies: basePolicies,
      processes: baseProcesses,
      dispatcher: {
        pollIntervalMs: parsed.runtime?.dispatcher?.pollInterval ?? DEFAULT_POLL_INTERVAL_MS,
        idleIntervalMs: parsed.runtime?.dispatcher?.idleInterval ?? DEFAULT_IDLE_INTERVAL_MS,
        batchSize: parsed.runtime?.dispatcher?.batchSize ?? DEFAULT_BATCH_SIZE,
        projectionBatchTimeMs:
          parsed.runtime?.dispatcher?.projectionBatchTime ?? DEFAULT_PROJECTION_BATCH_TIME_MS,
        backoff: {
          baseDelayMs:
            parsed.runtime?.dispatcher?.backoff?.baseDelay ?? DEFAULT_BACKOFF_BASE_DELAY_MS,
          maxDelayMs: parsed.runtime?.dispatcher?.backoff?.maxDelay ?? DEFAULT_BACKOFF_MAX_DELAY_MS,
        },
        catchUp: {
          timeoutMs: parsed.runtime?.dispatcher?.catchUp?.timeout ?? DEFAULT_CATCH_UP_TIMEOUT_MS,
          pollIntervalMs:
            parsed.runtime?.dispatcher?.catchUp?.pollInterval ?? DEFAULT_CATCH_UP_POLL_MS,
        },
      },
      personalData: {
        laws: active.map(({ name }) => name),
        retention: parsed.runtime?.personalData?.retention ?? null,
        keyWrapper: parsed.runtime?.personalData?.keyWrapper ?? null,
        tenantKeys: parsed.runtime?.personalData?.tenantKeys ?? null,
        formerTenantKeys: parsed.runtime?.personalData?.formerTenantKeys ?? [],
        forgetLedger: resolveForgetLedger(parsed.runtime?.personalData?.forgetLedger),
        formerForgetLedgers: parsed.runtime?.personalData?.formerForgetLedgers ?? [],
      },
      deadLetters: {
        retentionMs: parsed.runtime?.deadLetters?.retention ?? DEFAULT_DEAD_LETTER_RETENTION_MS,
      },
      subscriberFailures: {
        retentionMs:
          parsed.runtime?.subscriberFailures?.retention ?? DEFAULT_SUBSCRIBER_FAILURE_RETENTION_MS,
      },
      telemetry: { errorText: parsed.runtime?.telemetry?.errorText ?? "omit" },
      overrides: resolvedOverrides,
    },
    ports: parsed.ports ?? {},
    forAggregate: (name) => resolvedOverrides[name] ?? defaultsForAggregate,
  };
};
