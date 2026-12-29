import type {
  AdequateCountry,
  AdequateLocation,
  AppDeclaresPersonalData,
  AppStatus,
  CountryCode,
  DataArea,
  DataLocation,
  DeadLetterRetentionStanding,
  EeaCountry,
  ExportedStore,
  GdprRecipient,
  GdprStore,
  InventoryHolder,
  InventoryRecipient,
  InventoryRecord,
  IsAdequateFunction,
  IsDataLocationFunction,
  LegalRegime,
  MarksPersonalData,
  NotPersonalSchema,
  PartialAdequacy,
  PartialAdequacyDecision,
  PartialAdequacyOfFunction,
  PartiallyAdequateCountry,
  PartiallyAdequateLocation,
  PartialSafeguard,
  PersonalDataExport,
  PersonalDataExportHeader,
  PersonalDataForgottenReason,
  PersonalSchema,
  PersonSchema,
  PrivacyLaw,
  RecipientKind,
  RecipientLaws,
  RecipientStatus,
  RecipientTransfer,
  RedactedEvent,
  RegimeOfFunction,
  Registry,
  RegistryDeclaresPersonalData,
  StoreSafeguard,
  StoreTransfer,
  SubscriberFailureRetentionStanding,
  TransferSafeguard,
  UnreadableRetentionStatus,
  ViewMarksPersonalData,
} from "@bounda-dev/core";
import {
  ConfigurationError,
  DATA_AREAS,
  type DurationInput,
  ERROR_TEXT_VARIABLE,
  type ErrorFields,
  errorFields,
  ForgetLedgerUnavailableError,
  type InventoryFindingKind,
  type InventoryRecordName,
  isAdequate,
  isDataLocation,
  PARTIAL_ADEQUACY,
  partialAdequacyOf,
  regimeOf,
  resolveErrorText,
  STORE_SAFEGUARDS,
  type SubscriberFailing,
  TRANSFER_ARTICLES,
  withErrorText,
} from "@bounda-dev/core";
import type {
  Adapter,
  AdapterDefinition,
  AppDataLocationOptions,
  AppSafeguardIn,
  AppStoreSafeguard,
  BringsForgetLedger,
  CheckPlacementArgs,
  CheckPlacementFunction,
  DataLocationOptions,
  EndedMove,
  ForgetLedger,
  ForgetLedgerAppliedAgain,
  ForgetLedgerEntry,
  ForgetLedgerMark,
  ForgetLedgerPosition,
  KeyOrigin,
  LandedForgetLedgerEntry,
  LedgerDisclosure,
  LedgerDisclosureOfFunction,
  LedgerEntryAhead,
  LedgerOutcome,
  LedgerReached,
  LedgerRedaction,
  LedgerRestriction,
  Placement,
  PruneForgetLedgerArgs,
  ReadForgetLedgerArgs,
  ReadLandedForgetLedgerArgs,
  RuntimeTextFunction,
  TenantFence,
} from "@bounda-dev/core/adapter";
import {
  checkPlacement,
  ledgerAppliedAgainOf,
  ledgerDisclosureOf,
  ledgerEntryAheadOf,
  placementOf,
  runtimeText,
} from "@bounda-dev/core/adapter";
import {
  type Config,
  DEFAULT_DEAD_LETTER_RETENTION_MS,
  defineConfig,
  defineForgetLedger,
  defineKeyWrapper,
  defineTenantKeyStore,
  type ErrorText,
  type ForgetLedgerConfig,
  type ForgetLedgerDefinition,
  type ForgetLedgerSource,
  type KeyWrapper,
  type KeyWrapperDefinition,
  masterKey,
  type ResolvedConfig,
  type StoreDefinitionOptions,
  type TenantKeyStoreDefinition,
  type TenantLaws,
  type WithForgetLedger,
} from "@bounda-dev/core/config";
import { type MemoryAdapter, type MemoryOptions, memory } from "@bounda-dev/core/memory";
import type { Register } from "@bounda-dev/core/register";
import { describe, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";

declare const sqlite: AdapterDefinition<"sqlite", { path: string }>;
declare const sqliteInMemory: AdapterDefinition<"sqlite", { memory: true }> & BringsForgetLedger;
declare const env: Readonly<Record<string, string | undefined>>;

/**
 * The fixture registers its `PortsConfig` through `register.d.ts`, and `inventory` has two
 * implementations, so every config here has to choose one.
 */
const ports = { order: { inventory: "fake", mailer: "memory" } } as const;

// The fixture declares personal data, so every config here names a forget ledger, as
// `defineConfig` requires of it, unless its storage is `memory()`.
const ledger = { store: memory() };

describe("errorFields", () => {
  it("logs an error by its class and code, its text optional, under the rule of the configuration", () => {
    expectTypeOf(errorFields({ error: new Error("x") })).toEqualTypeOf<ErrorFields>();
    expectTypeOf(
      errorFields({ error: "thrown", errorText: undefined as ErrorText | undefined }),
    ).toEqualTypeOf<ErrorFields>();
    expectTypeOf<ErrorFields>().toEqualTypeOf<{
      readonly errorName: string;
      readonly errorCode?: string;
      readonly errorMessage?: string;
      readonly errorStack?: string;
    }>();
    // @ts-expect-error errorText is "omit" or "include"
    errorFields({ error: null, errorText: "all" });
    expectTypeOf<SubscriberFailing["errorName"]>().toEqualTypeOf<string>();
    expectTypeOf<SubscriberFailing>().not.toHaveProperty("message");
  });

  it("resolves one rule from a host's override, any environment, the configuration and a fallback", () => {
    expectTypeOf(ERROR_TEXT_VARIABLE).toEqualTypeOf<"BOUNDA_ERROR_TEXT">();
    const processEnv: Readonly<Record<string, string | undefined>> = {};
    expectTypeOf(resolveErrorText({})).toEqualTypeOf<ErrorText>();
    expectTypeOf(
      resolveErrorText({
        forced: undefined,
        env: processEnv,
        config: { storage: sqlite, ports },
        fallback: "include",
        ignoreInvalidEnv: true,
      }),
    ).toEqualTypeOf<ErrorText>();
    expectTypeOf(
      withErrorText({ config: { storage: sqlite, ports }, env: processEnv }),
    ).toEqualTypeOf<Config>();
    // @ts-expect-error an environment is an object
    resolveErrorText({ env: "include" });
    // @ts-expect-error a fallback is "omit" or "include"
    resolveErrorText({ fallback: "all" });
    // @ts-expect-error withErrorText needs the configuration it sets the rule in
    withErrorText({ forced: "include" });
  });
});

describe("defineConfig", () => {
  it("keeps the literal type of what it is given", () => {
    const config = defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, role: "worker" },
    });
    expectTypeOf(config.runtime.role).toEqualTypeOf<"worker">();
    expectTypeOf(config.storage).toEqualTypeOf<AdapterDefinition<"sqlite", { path: string }>>();
    expectTypeOf(config.ports.order.inventory).toEqualTypeOf<"fake">();
  });

  it("checks the ports section against the project's ports", () => {
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      ports: { order: { inventory: "memory", mailer: "postmark" } },
    });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      ports: { order: { inventory: "fake", mailer: "memory", reminders: "fake" } },
    });
    const chosen = env.INVENTORY === "memory" ? "memory" : "fake";
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      ports: { order: { inventory: chosen, mailer: "memory" } },
    });
  });

  it("checks a read model's ports in the same section", () => {
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      ports: { ...ports, orderSummary: { rates: "fixed" } },
    });
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      storage: sqlite,
      // @ts-expect-error "ecb" is not an implementation of rates
      ports: { ...ports, orderSummary: { rates: "ecb" } },
    });
  });

  it("checks duration strings at compile time", () => {
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        commands: { timeout: "10s" },
        policies: { timeout: "30s" },
        processes: { timeout: "7d", handlerTimeout: "1m" },
        overrides: {
          order: { commands: { timeout: 5_000 }, processes: { handlerTimeout: 90_000 } },
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        commands: { idempotencyKeyLifetime: "48h" },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        commands: {
          // @ts-expect-error "two days" is not a duration string
          idempotencyKeyLifetime: "two days",
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        overrides: {
          order: { snapshot: { every: 200 } },
          customer: { snapshot: { every: 50, verify: 0.1, version: 2 } },
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, dispatcher: { pollInterval: 250 } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: { projectionBatchTime: "500ms" },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, dispatcher: { projectionBatchTime: 0 } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: { catchUp: { timeout: "5s", pollInterval: 20 } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: {
          catchUp: {
            // @ts-expect-error "two seconds" is not a duration string
            timeout: "two seconds",
          },
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: { backoff: { baseDelay: "250ms", maxDelay: 60_000 } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: {
          backoff: {
            // @ts-expect-error "a minute" is not a duration string
            maxDelay: "a minute",
          },
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        dispatcher: {
          // @ts-expect-error "half a second" is not a duration string
          projectionBatchTime: "half a second",
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error "7 days" is not a duration string
      runtime: { personalData: { forgetLedger: ledger }, policies: { timeout: "7 days" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        commands: {
          // @ts-expect-error "ten seconds" is not a duration string
          timeout: "ten seconds",
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error "48x" uses an unknown unit
      runtime: { personalData: { forgetLedger: ledger }, processes: { timeout: "48x" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        processes: {
          // @ts-expect-error "a minute" is not a duration string
          handlerTimeout: "a minute",
        },
      },
    });
  });

  it("rejects unknown keys and wrong roles", () => {
    // @ts-expect-error storag is not a config key
    defineConfig({ runtime: { personalData: { forgetLedger: ledger } }, storag: sqlite, ports });
    expectTypeOf<Config>().not.toHaveProperty("rootDir");
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error concurrencyRetries is not overridden per aggregate
        overrides: { order: { commands: { concurrencyRetries: 1 } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error idempotencyKeyLifetime is not overridden per aggregate
        overrides: { order: { commands: { idempotencyKeyLifetime: "1h" } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, retention: "30d" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, retention: 86_400_000 } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, retention: "6y" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, retention: "18mo" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error "a month" is not a duration string
      runtime: { personalData: { forgetLedger: ledger, retention: "a month" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error the retention is app-wide, never per aggregate
        overrides: { order: { personalData: { retention: "30d" } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: {
          forgetLedger: ledger,
          retention: "30d",
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", previous: ["BOUNDA_MASTER_KEY_OLD"] }),
        },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error the master key is named by its variable, never given as a value
      runtime: { personalData: { forgetLedger: ledger, keyWrapper: "BOUNDA_MASTER_KEY" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a wrapper is given through defineKeyWrapper, not as it is
      runtime: { personalData: { forgetLedger: ledger, keyWrapper: {} as KeyWrapper } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error the key wrapper is app-wide, never per aggregate
        overrides: { order: { personalData: { keyWrapper: masterKey({ from: "K" }) } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, deadLetters: { retention: "30d" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error "a month" is not a duration string
      runtime: { personalData: { forgetLedger: ledger }, deadLetters: { retention: "a month" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error the retention of dead letters is app-wide, never per aggregate
        overrides: { order: { deadLetters: { retention: "30d" } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, subscriberFailures: { retention: "7d" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error "a week" is not a duration string
        subscriberFailures: { retention: "a week" },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error the retention of subscriber failures is app-wide, never per aggregate
        overrides: { order: { subscriberFailures: { retention: "7d" } } },
      },
    });
    // Resolved letters are always purged: the retention has a default, never `null`.
    expectTypeOf<ResolvedConfig["runtime"]["deadLetters"]>().toEqualTypeOf<{
      readonly retentionMs: number;
    }>();
    expectTypeOf(DEFAULT_DEAD_LETTER_RETENTION_MS).toEqualTypeOf<number>();
    // A purge whose store cannot be read is reported, never thrown: narrow on `unreadable`.
    expectTypeOf<NonNullable<AppStatus["deadLetterRetention"]>>().toEqualTypeOf<
      | {
          readonly retentionMs: number;
          readonly nextDueAt: string | null;
          readonly held: number;
          readonly withoutHandler: number;
        }
      | { readonly retentionMs: number; readonly unreadable: true }
    >();
    expectTypeOf<NonNullable<AppStatus["subscriberFailureRetention"]>>().toEqualTypeOf<
      SubscriberFailureRetentionStanding | UnreadableRetentionStatus
    >();
    expectTypeOf<DeadLetterRetentionStanding>().not.toHaveProperty("unreadable");
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, telemetry: { errorText: "include" } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger }, telemetry: { errorText: "omit" } },
    });
    expectTypeOf<NonNullable<NonNullable<Config["runtime"]>["telemetry"]>>().toEqualTypeOf<{
      readonly errorText?: ErrorText;
    }>();
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error errorText is "omit" or "include", never a boolean
      runtime: { personalData: { forgetLedger: ledger }, telemetry: { errorText: true } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error what the telemetry carries is app-wide, never per aggregate
        overrides: { order: { telemetry: { errorText: "include" } } },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error batch is not a role
      runtime: { personalData: { forgetLedger: ledger }, role: "batch" },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger },
        // @ts-expect-error every is a number of events
        overrides: { order: { snapshot: { every: "200" } } },
      },
    });
    // On memory(), which brings its forget ledger, so the refusal is the snapshot's alone.
    defineConfig({
      storage: memory(),
      ports,
      // @ts-expect-error snapshots are opted into per aggregate, not app-wide
      runtime: { snapshot: { every: 200 } },
    });
  });

  it("requires storage to be an adapter definition", () => {
    defineConfig({
      runtime: { personalData: { forgetLedger: ledger } },
      // @ts-expect-error a plain object is not an adapter definition
      storage: { path: "./x.db" },
      ports,
    });
  });

  it("types the key wrappers: masterKey names variables, defineKeyWrapper builds one from env", () => {
    expectTypeOf(masterKey).parameter(0).toEqualTypeOf<
      DataLocationOptions & {
        readonly from: string;
        readonly previous?: readonly string[];
      }
    >();
    expectTypeOf(masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }).location).toEqualTypeOf<
      DataLocation | undefined
    >();
    expectTypeOf<Parameters<typeof defineKeyWrapper>[1]>().toEqualTypeOf<
      DataLocationOptions | undefined
    >();
    // @ts-expect-error a location is a jurisdiction's name, such as "eu"
    masterKey({ from: "BOUNDA_MASTER_KEY", location: 7 });
    expectTypeOf(masterKey({ from: "BOUNDA_MASTER_KEY" })).toEqualTypeOf<KeyWrapperDefinition>();
    const kms = defineKeyWrapper(({ env: received }) => {
      expectTypeOf(received).toEqualTypeOf(env);
      return {
        kid: "arn:aws:kms:eu-west-1:1:key/1",
        wrap: async (key) => {
          expectTypeOf(key).toEqualTypeOf<Uint8Array>();
          return key;
        },
        unwrap: async ({ kid, wrapped }) => {
          expectTypeOf(kid).toEqualTypeOf<string>();
          return wrapped;
        },
      };
    });
    expectTypeOf(kms).toEqualTypeOf<KeyWrapperDefinition>();
    expectTypeOf<KeyWrapper["previous"]>().toEqualTypeOf<readonly string[] | undefined>();
    // @ts-expect-error a wrapper names the key it wraps under
    defineKeyWrapper(() => ({
      wrap: async (key: Uint8Array) => key,
      unwrap: async () => new Uint8Array(),
    }));
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, keyWrapper: kms } },
    });
  });

  it("takes as forget ledger an adapter of another database or a ledger definition", () => {
    const ledgerDatabase = {} as Adapter<"sqlite", { path: string }>;
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: { store: ledgerDatabase } } },
    });
    const own = defineForgetLedger(({ env: environment, tenant, keepForMs }) => {
      expectTypeOf(environment).toEqualTypeOf<typeof env>();
      expectTypeOf(tenant).toEqualTypeOf<string>();
      expectTypeOf(keepForMs).toEqualTypeOf<number | undefined>();
      return {
        append: async (entries) => {
          expectTypeOf(entries).toEqualTypeOf<readonly ForgetLedgerEntry[]>();
        },
        read: async (args) => {
          expectTypeOf(args).toEqualTypeOf<ReadForgetLedgerArgs>();
          return [];
        },
        readLanded: async (args) => {
          expectTypeOf(args).toEqualTypeOf<ReadLandedForgetLedgerArgs>();
          return [];
        },
        prune: async (args) => {
          expectTypeOf(args).toEqualTypeOf<PruneForgetLedgerArgs>();
          return 0;
        },
        readMark: async (name) => {
          expectTypeOf(name).toEqualTypeOf<string>();
          return [{ value: 0, raisedAt: "2026-01-01T00:00:00.000Z" }];
        },
        raiseMark: async (name, mark) => {
          expectTypeOf(name).toEqualTypeOf<string>();
          expectTypeOf(mark).toEqualTypeOf<ForgetLedgerMark>();
        },
        pruneMarks: async (name, before) => {
          expectTypeOf(name).toEqualTypeOf<string>();
          expectTypeOf(before).toEqualTypeOf<string>();
        },
        clear: async () => true,
        fence: {
          read: async () => ({ state: "open" }),
          set: async (fence) => {
            expectTypeOf(fence).toEqualTypeOf<TenantFence>();
            return fence;
          },
        },
      };
    });
    expectTypeOf(own).toEqualTypeOf<ForgetLedgerDefinition>();
    expectTypeOf(
      defineForgetLedger(() => ({}) as ForgetLedger, { location: "eu" }).location,
    ).toEqualTypeOf<DataLocation | undefined>();
    // @ts-expect-error a location is a jurisdiction's name, such as "eu"
    defineForgetLedger(() => ({}) as ForgetLedger, { location: ["eu"] });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: {
          forgetLedger: {
            store: own,
            reconcileEvery: "1m",
            keepFor: "35d",
            timeout: "5s",
          },
        },
      },
    });
    expectTypeOf<ForgetLedgerConfig>().toEqualTypeOf<{
      readonly store: ForgetLedgerSource;
      readonly reconcileEvery?: DurationInput;
      readonly keepFor?: DurationInput;
      readonly timeout?: DurationInput;
    }>();
    expectTypeOf<ForgetLedgerEntry>().toEqualTypeOf<{
      readonly personId: string;
      readonly categories: readonly string[] | null;
      readonly eventId: string;
      readonly forgottenAt: string;
      readonly reason: PersonalDataForgottenReason;
      readonly fingerprints?: readonly string[];
      readonly restriction?: LedgerRestriction;
      readonly actor?: string;
      readonly redaction?: LedgerRedaction;
      readonly disclosure?: LedgerDisclosure;
      readonly committed?: false;
      readonly reached?: LedgerReached;
      readonly appliedAgain?: ForgetLedgerAppliedAgain;
      readonly endedMoves?: readonly EndedMove[];
      readonly origins?: readonly KeyOrigin[];
      readonly waitsForLift?: true;
      readonly outcome?: LedgerOutcome;
    }>();
    // A record of a hand application, or a copy carried, names the entry it stands for by where it
    // sits in a ledger, and whether the ledger read it committed.
    expectTypeOf<ForgetLedgerPosition>().toEqualTypeOf<{
      readonly forgottenAt: string;
      readonly eventId: string;
    }>();
    expectTypeOf<ForgetLedgerAppliedAgain>().toEqualTypeOf<{
      readonly forgottenAt: string;
      readonly eventId: string;
      readonly committed?: true;
    }>();
    expectTypeOf(ledgerAppliedAgainOf).toEqualTypeOf<
      (stored: unknown) => ForgetLedgerAppliedAgain | null
    >();
    // What of an entry only newer code knows: the field, and the restriction's type for
    // `restriction.type`.
    expectTypeOf<LedgerEntryAhead>().toEqualTypeOf<{
      readonly field: string;
      readonly type: string | null;
    }>();
    expectTypeOf(ledgerEntryAheadOf).toEqualTypeOf<(entry: object) => LedgerEntryAhead | null>();
    expectTypeOf<LedgerOutcome>().toEqualTypeOf<{
      readonly forgotten: readonly string[];
      readonly retained: readonly string[];
    }>();
    expectTypeOf<LedgerReached>().toEqualTypeOf<{
      readonly position: number;
      readonly generation: number;
    }>();
    expectTypeOf<LedgerDisclosure>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly recipient: string;
      readonly country: string;
      readonly laws: RecipientLaws;
      readonly category: string;
    }>();
    expectTypeOf(ledgerDisclosureOf).toEqualTypeOf<LedgerDisclosureOfFunction>();
    expectTypeOf<LedgerDisclosureOfFunction>().toEqualTypeOf<
      (stored: unknown) => LedgerDisclosure | null
    >();
    expectTypeOf<LedgerRedaction>().toEqualTypeOf<{
      readonly events: readonly RedactedEvent[];
    }>();
    expectTypeOf<RedactedEvent>().toEqualTypeOf<{
      readonly id: string;
      readonly aggregateType: string;
      readonly aggregateId: string;
      readonly type: string;
      readonly fields: readonly string[];
      readonly schemaVersion?: number;
      readonly current?: {
        readonly schemaVersion: number;
        readonly fields: readonly string[];
      };
    }>();
    expectTypeOf<LedgerRestriction["type"]>().toEqualTypeOf<
      "ProcessingRestricted" | "ProcessingRestrictionLiftAnnounced" | "ProcessingRestrictionLifted"
    >();
    expectTypeOf<PruneForgetLedgerArgs>().toEqualTypeOf<{ readonly before: string }>();
    // Removed: a forget ledger shows every write to the next read, and one that says otherwise is
    // refused.
    expectTypeOf<ForgetLedger["visibilityDelayMs"]>().toEqualTypeOf<undefined>();
    const strong = {
      append: async () => undefined,
      read: async () => [],
      readLanded: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: {
        read: async () => ({ state: "open" as const }),
        set: async (fence: TenantFence) => fence,
      },
    };
    defineForgetLedger(() => strong);
    // @ts-expect-error a forget ledger declares no delay before its reads show a write
    defineForgetLedger(() => ({ ...strong, visibilityDelayMs: 60_000 }));
    // @ts-expect-error nor does one whose definition resolves it
    defineForgetLedger(async () => ({ ...strong, visibilityDelayMs: 60_000 }));
    const { readLanded: _, ...byTime } = strong;
    // @ts-expect-error every forget ledger hands its entries out by landing
    defineForgetLedger(() => byTime);
    expectTypeOf<ForgetLedger["readLanded"]>().toEqualTypeOf<
      (args: ReadLandedForgetLedgerArgs) => Promise<readonly LandedForgetLedgerEntry[]>
    >();
    expectTypeOf<ForgetLedger["prune"]>().toEqualTypeOf<
      ((args: PruneForgetLedgerArgs) => Promise<number>) | undefined
    >();
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error the ledger goes under store, with its options beside it
      runtime: { personalData: { forgetLedger: ledgerDatabase } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a definition without factories opens no ledger
      runtime: { personalData: { forgetLedger: { store: sqlite } } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a ledger is given through defineForgetLedger, not as it is
      runtime: { personalData: { forgetLedger: { store: {} as ForgetLedger } } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error strict is gone: the ledger is always strict
      runtime: { personalData: { forgetLedger: { store: own, strict: true } } },
    });
    // @ts-expect-error a ledger reads in pages
    defineForgetLedger(() => ({ append: async () => {}, read: async () => [] as string[] }));
  });
});

describe("the forget ledger a project that declares personal data names", () => {
  it("is required of the fixture, which marks fields personal(), unless its storage is memory()", () => {
    expectTypeOf<AppDeclaresPersonalData>().toEqualTypeOf<true>();
    expectTypeOf<RegistryDeclaresPersonalData<typeof registry>>().toEqualTypeOf<true>();
    // @ts-expect-error a project that declares personal data names a forget ledger
    defineConfig({ storage: sqlite, ports });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error former ledgers alone are no ledger in force
      runtime: { personalData: { formerForgetLedgers: [memory()] } },
    });
    defineConfig({ storage: sqlite, ports, runtime: { personalData: { forgetLedger: ledger } } });
    defineConfig({ storage: memory(), ports });
    // A storage that brings a ledger of its own, as SQLite in memory does, needs none either.
    defineConfig({ storage: sqliteInMemory, ports });
    expectTypeOf<MemoryAdapter>().toExtend<BringsForgetLedger>();
    expectTypeOf<typeof sqlite>().not.toExtend<BringsForgetLedger>();
    // @ts-expect-error a function of the tenant names one too
    defineConfig(() => ({ storage: sqlite, ports }));
    defineConfig(() => ({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger } },
    }));
    expectTypeOf<WithForgetLedger<{ readonly storage: typeof sqlite }>>().toEqualTypeOf<
      {
        readonly runtime: { readonly personalData: { readonly forgetLedger: ForgetLedgerConfig } };
      } & unknown
    >();
  });

  it("counts a read model that projects the forgetting, whatever it marks", () => {
    type ReadModel = Registry["readModels"][string];
    type With<Projections extends ReadModel["projections"]> = {
      readonly aggregates: Record<never, Registry["aggregates"][string]>;
      readonly readModels: {
        readonly directory: Omit<ReadModel, "projections"> & { readonly projections: Projections };
      };
    };
    expectTypeOf<RegistryDeclaresPersonalData<With<Record<never, never>>>>().toEqualTypeOf<false>();
    expectTypeOf<
      RegistryDeclaresPersonalData<
        With<{
          readonly bounda: {
            readonly personalDataForgotten: ReadModel["projections"][string][string];
          };
        }>
      >
    >().toEqualTypeOf<true>();
    type Projecting<Key extends string, On extends string | readonly string[]> = With<{
      readonly bounda: { readonly [K in Key]: { readonly on: On; readonly project: () => void } };
    }>;
    expectTypeOf<
      RegistryDeclaresPersonalData<
        Projecting<
          "personalDataRedacted",
          readonly ["PersonalDataForgotten", "PersonalDataRedacted"]
        >
      >
    >().toEqualTypeOf<true>();
    // An on typed as any string may name it, as far as the registry's types can tell.
    expectTypeOf<
      RegistryDeclaresPersonalData<Projecting<"personalDataRedacted", string[]>>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      RegistryDeclaresPersonalData<Projecting<"personalDataForgotten", "PersonalDataRedacted">>
    >().toEqualTypeOf<false>();
  });

  it("goes by the values of on the generator read, when it is given them, as the start does", () => {
    type ReadModel = Registry["readModels"][string];
    type Projecting<Key extends string> = {
      readonly aggregates: Record<never, Registry["aggregates"][string]>;
      readonly readModels: {
        readonly directory: Omit<ReadModel, "projections"> & {
          readonly projections: {
            readonly bounda: {
              readonly [K in Key]: { readonly on: string[]; readonly project: () => void };
            };
          };
        };
      };
    };
    expectTypeOf<
      RegistryDeclaresPersonalData<Projecting<"personalDataRedacted">, false>
    >().toEqualTypeOf<false>();
    expectTypeOf<
      RegistryDeclaresPersonalData<Projecting<"personalDataForgotten">, false>
    >().toEqualTypeOf<false>();
    expectTypeOf<
      RegistryDeclaresPersonalData<Projecting<"processingRestricted">, true>
    >().toEqualTypeOf<true>();
    // The fixture's generator registers both of its read models, each handed it by its file's name.
    expectTypeOf<Register["forgettingReadModels"]>().toEqualTypeOf<
      "customerDirectory" | "orderSummary"
    >();
  });

  it("tells a module that marks a field personal() or person() from one that marks none", () => {
    type Payload<Shape extends z.ZodRawShape> = {
      readonly payload: (args: never) => z.ZodObject<Shape>;
    };
    type State<Shape extends z.ZodRawShape> = {
      readonly state: (args: never) => z.ZodObject<Shape>;
    };
    expectTypeOf<
      MarksPersonalData<Payload<{ name: PersonalSchema<z.ZodString> }>>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      MarksPersonalData<Payload<{ id: PersonSchema<z.ZodString> }>>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      MarksPersonalData<Payload<{ id: z.ZodOptional<PersonSchema<z.ZodString>> }>>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      MarksPersonalData<State<{ id: PersonSchema<z.ZodString> }>>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      MarksPersonalData<Payload<{ total: NotPersonalSchema<z.ZodNumber> }>>
    >().toEqualTypeOf<false>();
    expectTypeOf<MarksPersonalData<Payload<{ total: z.ZodNumber }>>>().toEqualTypeOf<false>();
    expectTypeOf<
      ViewMarksPersonalData<{
        readonly fields: (args: never) => { id: { readonly mark: "person" } };
      }>
    >().toEqualTypeOf<true>();
    expectTypeOf<
      ViewMarksPersonalData<{
        readonly fields: (args: never) => { total: { readonly mark: "not-personal" } };
      }>
    >().toEqualTypeOf<false>();
  });
});

describe("runtimeText", () => {
  it("vouches for an error's message and hands the same error back, typed as it was", () => {
    const refusal = runtimeText(new ConfigurationError("The Worker has no binding KEEPER"));
    expectTypeOf(refusal).toEqualTypeOf<ConfigurationError>();
    // What a forget ledger refused: a forgetting, by default, what is applied by hand, or the
    // refusal of a redaction, which names why it was refused.
    expectTypeOf(new ForgetLedgerUnavailableError(new Error("down"))).toExtend<Error>();
    expectTypeOf<ForgetLedgerUnavailableError["refusal"]>().toEqualTypeOf<string | null>();
    expectTypeOf(
      new ForgetLedgerUnavailableError(new Error("down"), "forgetting"),
    ).toEqualTypeOf<ForgetLedgerUnavailableError>();
    expectTypeOf(
      new ForgetLedgerUnavailableError(new Error("down"), "by hand"),
    ).toEqualTypeOf<ForgetLedgerUnavailableError>();
    expectTypeOf(
      new ForgetLedgerUnavailableError(
        new Error("down"),
        "refusal",
        "the store no longer holds it",
      ),
    ).toEqualTypeOf<ForgetLedgerUnavailableError>();
    // @ts-expect-error a refusal names why it was refused
    new ForgetLedgerUnavailableError(new Error("down"), "refusal");
    // @ts-expect-error only a refusal names one
    new ForgetLedgerUnavailableError(new Error("down"), "by hand", "the store no longer holds it");
    expectTypeOf(runtimeText).toEqualTypeOf<RuntimeTextFunction>();
    // @ts-expect-error only an error is vouched for
    runtimeText("The Worker has no binding KEEPER");
  });
});

describe("the laws of a tenant", () => {
  it("are given as a list or by a function of the tenant, and are the one law of an app under one", () => {
    expectTypeOf<TenantLaws>().toEqualTypeOf<readonly ["gdpr"]>();
    const LAWS: Readonly<Record<string, TenantLaws>> = { "acme-es": ["gdpr"] };
    const storage = memory();
    const forgetLedger = { store: memory() };
    defineConfig({ storage, ports, runtime: { personalData: { forgetLedger, laws: ["gdpr"] } } });
    defineConfig({
      storage,
      ports,
      runtime: {
        personalData: {
          forgetLedger,
          laws: ({ tenant }) => {
            expectTypeOf(tenant).toEqualTypeOf<string>();
            return LAWS[tenant];
          },
        },
      },
    });
    defineConfig(({ tenant }) => ({
      storage,
      ports,
      runtime: { personalData: { forgetLedger, laws: LAWS[tenant] } },
    }));
    // @ts-expect-error: a law the app does not declare
    defineConfig({ storage, ports, runtime: { personalData: { forgetLedger, laws: ["lgpd"] } } });
    // @ts-expect-error: at least one
    defineConfig({ storage, ports, runtime: { personalData: { forgetLedger, laws: [] } } });
    // The laws in force are resolved to a list whatever gave them.
    expectTypeOf<ResolvedConfig["runtime"]["personalData"]["laws"]>().toEqualTypeOf<
      readonly PrivacyLaw[]
    >();
  });
});

describe("location", () => {
  it("lets every adapter declare the jurisdiction it keeps its data in, which the record states", () => {
    expectTypeOf<AdapterDefinition["location"]>().toEqualTypeOf<DataLocation | undefined>();
    expectTypeOf<MemoryOptions>().toEqualTypeOf<DataLocationOptions>();
    expectTypeOf(memory({ location: "eu" }).location).toEqualTypeOf<DataLocation | undefined>();
    // @ts-expect-error a location is a jurisdiction's name, such as "eu"
    memory({ location: ["eu"] });
    // @ts-expect-error a country is written in lower case
    memory({ location: "DE" });
    // @ts-expect-error a location Bounda does not know, refused rather than guessed
    memory({ location: "uk" });
    defineConfig({
      storage: memory({ location: "eu" }),
      ports,
      readModels: { search: memory({ location: "eu" }) },
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
          tenantKeys: memory({ location: "eu" }),
        },
      },
    });
    expectTypeOf<"tenant-keys">().toExtend<InventoryRecordName>();
    expectTypeOf<"master-key">().toExtend<InventoryRecordName>();
    expectTypeOf<"no-location">().toExtend<InventoryFindingKind>();
  });

  it("names every location by its country or area, and tells the legal regime it is under", () => {
    expectTypeOf<DataLocation>().toEqualTypeOf<Lowercase<CountryCode> | DataArea>();
    expectTypeOf<DataArea>().toEqualTypeOf<"eu" | "eea" | "fedramp" | "fedramp-high" | "global">();
    expectTypeOf(DATA_AREAS).toEqualTypeOf<readonly DataArea[]>();
    expectTypeOf<LegalRegime>().toEqualTypeOf<
      "EEA" | Exclude<CountryCode, EeaCountry> | "anywhere"
    >();
    expectTypeOf(regimeOf).toEqualTypeOf<RegimeOfFunction>();
    expectTypeOf(regimeOf).parameter(0).toEqualTypeOf<DataLocation>();
    expectTypeOf(regimeOf).returns.toEqualTypeOf<LegalRegime>();
    expectTypeOf(isAdequate).toEqualTypeOf<IsAdequateFunction>();
    expectTypeOf(isDataLocation).toEqualTypeOf<IsDataLocationFunction>();
    expectTypeOf<AdequateCountry>().toExtend<CountryCode>();
    expectTypeOf<AdequateCountry>().toEqualTypeOf<
      "AD" | "AR" | "BR" | "CH" | "FO" | "GB" | "GG" | "IL" | "IM" | "JE" | "NZ" | "UY"
    >();
    expectTypeOf<"eu" | "eea" | "de" | "re" | "ch" | "br">().toExtend<AdequateLocation>();
    expectTypeOf<
      Extract<AdequateLocation, "ca" | "jp" | "kr" | "us" | "fedramp" | "fedramp-high">
    >().toBeNever();
    expectTypeOf<"global">().not.toExtend<AdequateLocation>();
    expectTypeOf<"in">().not.toExtend<AdequateLocation>();
    expectTypeOf(checkPlacement).toEqualTypeOf<CheckPlacementFunction>();
    expectTypeOf(checkPlacement).parameter(0).toEqualTypeOf<CheckPlacementArgs>();
    expectTypeOf<CheckPlacementArgs["where"]>().toEqualTypeOf<DataLocation | undefined>();
    // The laws that judge it, by name, required.
    expectTypeOf<CheckPlacementArgs["laws"]>().toEqualTypeOf<readonly PrivacyLaw[]>();
    const placed = { path: "readModels.search", holder: {}, where: undefined, fix: () => "" };
    checkPlacement({ ...placed, laws: ["gdpr"] });
    // @ts-expect-error the laws are said, never presumed
    checkPlacement(placed);
    // @ts-expect-error a law Bounda does not admit
    checkPlacement({ ...placed, laws: ["pipeda"] });
    // An adapter's own check is handed them with the configuration.
    expectTypeOf<NonNullable<AdapterDefinition["check"]>>().toEqualTypeOf<
      (config: Config, laws: readonly PrivacyLaw[]) => void
    >();
  });

  it("takes no safeguard in the European Economic Area, or where an adequacy decision covers the whole country", () => {
    memory({ location: "de" });
    memory({ location: "ch" });
    // @ts-expect-error the decision says it, so no one writes it
    memory({ location: "ch", safeguard: "adequacy" });
    // @ts-expect-error nor another safeguard, which keeping it there does not need
    memory({ location: "ch", safeguard: "standard-contractual-clauses" });
    // @ts-expect-error data moves to the European Economic Area without one
    memory({ location: "eu", safeguard: "standard-contractual-clauses" });
  });

  it("takes the safeguard that names a country's partial decision there alone, or one of articles 46 and 47", () => {
    expectTypeOf<PartiallyAdequateCountry>().toEqualTypeOf<"CA" | "JP" | "KR" | "US">();
    expectTypeOf<PartiallyAdequateCountry>().not.toExtend<AdequateCountry>();
    expectTypeOf<PartialSafeguard>().toEqualTypeOf<
      "data-privacy-framework" | "pipeda" | "appi" | "pipa"
    >();
    expectTypeOf<PartialSafeguard<"US">>().toEqualTypeOf<"data-privacy-framework">();
    expectTypeOf<PartialSafeguard<"CA">>().toEqualTypeOf<"pipeda">();
    expectTypeOf<PartialSafeguard<"JP">>().toEqualTypeOf<"appi">();
    expectTypeOf<PartialSafeguard<"KR">>().toEqualTypeOf<"pipa">();
    expectTypeOf<PartiallyAdequateLocation>().toEqualTypeOf<
      "ca" | "jp" | "kr" | "us" | "fedramp" | "fedramp-high"
    >();
    expectTypeOf(PARTIAL_ADEQUACY.US).toEqualTypeOf<
      PartialAdequacyDecision<"data-privacy-framework">
    >();
    expectTypeOf<PartialAdequacyDecision>().toExtend<PartialAdequacy>();
    expectTypeOf<PartialAdequacyDecision["safeguard"]>().toEqualTypeOf<string>();
    expectTypeOf(partialAdequacyOf).toEqualTypeOf<PartialAdequacyOfFunction>();
    expectTypeOf(
      partialAdequacyOf,
    ).returns.toEqualTypeOf<PartialAdequacyDecision<PartialSafeguard> | null>();
    expectTypeOf<PartialAdequacy>().toEqualTypeOf<{
      readonly decision: string;
      readonly celex: string;
      readonly covers: string;
      readonly condition: string;
    }>();
    memory({ location: "us", safeguard: "data-privacy-framework" });
    memory({ location: "fedramp", safeguard: "data-privacy-framework" });
    memory({ location: "ca", safeguard: "pipeda" });
    memory({ location: "jp", safeguard: "appi" });
    memory({ location: "kr", safeguard: "pipa" });
    memory({ location: "us", safeguard: "standard-contractual-clauses" });
    memory({ location: "jp", safeguard: "certification" });
    // Without one where storage is there too, which no type tells: the app checks it at start.
    memory({ location: "us" });
    masterKey({
      from: "BOUNDA_MASTER_KEY",
      location: "fedramp-high",
      safeguard: "data-privacy-framework",
    });
    defineTenantKeyStore(() => ({}) as never, { location: "ca", safeguard: "pipeda" });
    // @ts-expect-error adequacy alone does not say the provider is one the decision covers
    memory({ location: "us", safeguard: "adequacy" });
    // @ts-expect-error the decision for another country
    memory({ location: "us", safeguard: "pipeda" });
    // @ts-expect-error the decision for another country
    memory({ location: "fedramp", safeguard: "appi" });
    // @ts-expect-error the decision for another country
    memory({ location: "jp", safeguard: "pipa" });
  });

  it("takes a safeguard of articles 46 and 47 where no adequacy decision covers the location", () => {
    memory({ location: "in", safeguard: "standard-contractual-clauses" });
    memory({ location: "global", safeguard: "certification" });
    // @ts-expect-error no adequacy decision covers India
    memory({ location: "in", safeguard: "adequacy" });
    // @ts-expect-error nor does another country's
    memory({ location: "in", safeguard: "data-privacy-framework" });
    // @ts-expect-error nor anywhere in the world
    memory({ location: "global", safeguard: "data-privacy-framework" });
  });

  it("lets a store be kept in another location than storage's under a safeguard of articles 45 to 47", () => {
    expectTypeOf<StoreSafeguard>().toEqualTypeOf<Exclude<TransferSafeguard, "derogation">>();
    expectTypeOf(STORE_SAFEGUARDS).toEqualTypeOf<readonly StoreSafeguard[]>();
    expectTypeOf(TRANSFER_ARTICLES).toEqualTypeOf<
      Readonly<Record<"adequacy" | TransferSafeguard, string>>
    >();
    expectTypeOf<AdapterDefinition["safeguard"]>().toEqualTypeOf<StoreSafeguard | undefined>();
    expectTypeOf<StoreDefinitionOptions>().toEqualTypeOf<DataLocationOptions>();
    // Under the GDPR alone, what follows the app's laws is what it was before them.
    expectTypeOf<AppDataLocationOptions>().toEqualTypeOf<DataLocationOptions>();
    expectTypeOf<AppStoreSafeguard>().toEqualTypeOf<StoreSafeguard>();
    expectTypeOf<Placement["safeguard"]>().toEqualTypeOf<StoreSafeguard | undefined>();
    expectTypeOf<AppSafeguardIn<"eu" | "ch">>().toBeNever();
    expectTypeOf<AppSafeguardIn<"us" | "fedramp">>().toEqualTypeOf<
      PartialSafeguard<"US"> | Exclude<StoreSafeguard, PartialSafeguard>
    >();
    expectTypeOf<AppSafeguardIn<"in" | "global">>().toEqualTypeOf<
      Exclude<StoreSafeguard, PartialSafeguard>
    >();
    // @ts-expect-error one per law is for an app under two laws or more
    memory({ location: "in", safeguard: { gdpr: "certification" } });
    // @ts-expect-error and so is otherwise
    memory({ location: "in", safeguard: { otherwise: "certification" } });
    expectTypeOf<TenantKeyStoreDefinition["safeguard"]>().toEqualTypeOf<
      StoreSafeguard | undefined
    >();
    expectTypeOf<ForgetLedgerDefinition["safeguard"]>().toEqualTypeOf<StoreSafeguard | undefined>();
    expectTypeOf<KeyWrapperDefinition["safeguard"]>().toEqualTypeOf<StoreSafeguard | undefined>();
    expectTypeOf(
      memory({ location: "us", safeguard: "data-privacy-framework" }).safeguard,
    ).toEqualTypeOf<StoreSafeguard | undefined>();
    expectTypeOf(placementOf).returns.toEqualTypeOf<Placement>();
    defineConfig({
      storage: memory({ location: "eu" }),
      ports,
      readModels: { search: memory({ location: "us", safeguard: "data-privacy-framework" }) },
      runtime: {
        personalData: {
          keyWrapper: masterKey({
            from: "BOUNDA_MASTER_KEY",
            location: "us",
            safeguard: "standard-contractual-clauses",
          }),
          tenantKeys: defineTenantKeyStore(() => ({}) as never, {
            location: "ch",
          }),
          forgetLedger: {
            store: defineForgetLedger(() => ({}) as ForgetLedger, {
              location: "us",
              safeguard: "binding-corporate-rules",
            }),
          },
        },
      },
    });
    // @ts-expect-error a safeguard allows keeping data in a location, so it comes with one
    memory({ safeguard: "certification" });
    // @ts-expect-error a derogation covers occasional transfers alone, never a store
    memory({ location: "us", safeguard: "derogation" });
    // @ts-expect-error a safeguard is one of articles 45 to 47
    defineForgetLedger(() => ({}) as ForgetLedger, { location: "us", safeguard: "privacy-shield" });
    expectTypeOf<StoreTransfer>().toEqualTypeOf<{
      readonly safeguard: "adequacy" | StoreSafeguard;
      readonly article: string;
      readonly regime: LegalRegime;
      readonly partialAdequacy: PartialAdequacy | null;
    }>();
    expectTypeOf<GdprStore>().toEqualTypeOf<{ readonly transfer: StoreTransfer | null }>();
    expectTypeOf<InventoryHolder["laws"]>().toEqualTypeOf<{ readonly gdpr: GdprStore }>();
    expectTypeOf<InventoryRecord["laws"]>().toEqualTypeOf<{ readonly gdpr: GdprStore }>();
    expectTypeOf<ExportedStore>().toEqualTypeOf<{
      readonly store: "read-model" | "master-key" | "tenant-keys" | "forget-ledger";
      readonly readModel: string | null;
      readonly location: DataLocation;
      readonly laws: { readonly gdpr: GdprStore };
    }>();
    // A recipient's transfer says the same of the country it goes to, with any safeguard.
    expectTypeOf<RecipientTransfer>().toEqualTypeOf<{
      readonly safeguard: "adequacy" | TransferSafeguard;
      readonly article: string;
      readonly regime: LegalRegime;
      readonly partialAdequacy: PartialAdequacy | null;
    }>();
    expectTypeOf<GdprRecipient>().toEqualTypeOf<{
      readonly kind: RecipientKind;
      readonly transfer: RecipientTransfer | null;
    }>();
    expectTypeOf<InventoryRecipient>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly chosen: boolean;
      readonly name: string;
      readonly country: CountryCode;
      readonly laws: { readonly gdpr: GdprRecipient };
      readonly categories: readonly string[];
    }>();
    expectTypeOf<RecipientStatus>().toEqualTypeOf<{
      readonly port: string;
      readonly implementation: string;
      readonly declared: {
        readonly chosen: boolean;
        readonly recipient: {
          readonly name: string;
          readonly country: CountryCode;
          readonly laws: { readonly gdpr: GdprRecipient };
        } | null;
        readonly categories: readonly string[];
      } | null;
      readonly persons: number;
      readonly catchingUp: boolean;
      readonly failedNotices: number;
    }>();
    expectTypeOf<PersonalDataExport["stores"]>().toEqualTypeOf<readonly ExportedStore[]>();
    expectTypeOf<PersonalDataExportHeader["stores"]>().toEqualTypeOf<readonly ExportedStore[]>();
  });
});
