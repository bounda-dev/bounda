import { DurableObject } from "cloudflare:workers";
import {
  type AppLag,
  type AppStatus,
  type BoundaApp,
  type BoundaClient,
  type CaptureStoredSamplesOptions,
  type Clock,
  ConfigurationError,
  type Consistency,
  checkGeneratedRegistry,
  createApp,
  type DeadLetter,
  type DispatchOptions,
  type DispatchResult,
  errorFields,
  type ForgetOptions,
  type ForgetTenantOptions,
  type HostRejectionReason,
  hostLogOf,
  type IdGenerator,
  type IncludeRestrictedOptions,
  type ListDeadLettersArgs,
  type Logger,
  NotFoundError,
  type PersonalDataChange,
  type PersonalDataChangesPreview,
  type PersonalDataExportAsk,
  type PersonalDataExportUnder,
  type PersonRecipient,
  type PrivacyLaw,
  privacyLawsOf,
  type QueryOptions,
  type ReadEventsArgs,
  ReadModelRestoringError,
  type RebuildReadModelResult,
  RebuildSupersededError,
  type RedactOptions,
  type Registry,
  type RemovedStaleTenantKeys,
  type RemoveKeyCopiesOptions,
  type RestrictOptions,
  type RotateTenantKeyOptions,
  type StoredDispatch,
  type StoredEvent,
  type SubscriberFailure,
  serializeStoredSamples,
  systemClock,
  type TenantForgottenResult,
  type TenantFrozenResult,
  type TenantKeyVersions,
  type UnrestrictOptions,
  type Witness,
  withErrorText,
} from "@bounda-dev/core";
import type { Adapter } from "@bounda-dev/core/adapter";
import type { Config, TenantLaws } from "@bounda-dev/core/config";
import { nextWake, wakeLagOf } from "@bounda-dev/core/host";
import { durableObjectAdapter } from "./adapter.ts";
import type { RedactRequest } from "./client.ts";
import { checkEveryStore, cloudflareStorageOf, isCloudflareDefinition } from "./definition.ts";
import { checkObjectJurisdiction } from "./jurisdiction.ts";
import { workersLogger } from "./logger.ts";
import { objectClock } from "./object-clock.ts";
import { type RpcOutcome, settle } from "./outcome.ts";
import { partLines } from "./parts.ts";
import type { DurableSqlStorage } from "./sql-database.ts";
import { witnessOf } from "./witnesses.ts";

export interface CreateBoundaObjectArgs<R extends Registry> {
  readonly registry: R;
  /**
   * The app's configuration, with `storage: cloudflare()`. Read models configured with
   * `cloudflare()` live in the same object; any other adapter is used as it is.
   */
  readonly config: Config;
  /**
   * At most this many rounds of dispatcher passes and due commands per alarm before the object
   * yields and wakes itself again. Defaults to 50.
   */
  readonly passesPerAlarm?: number;
  /**
   * At most about this many events per slice of a read model rebuild: the request that starts it
   * runs the first slice, and each alarm runs the next until the rebuilt table is swapped in.
   * Defaults to 5,000.
   */
  readonly eventsPerRebuildSlice?: number;
  /**
   * Defaults to one JSON line per entry on `console`, which Workers Logs parses into fields.
   */
  readonly logger?: Logger;
  readonly ids?: IdGenerator;
  readonly clock?: Clock;
}

/**
 * What a Bounda Durable Object answers over RPC. Every method runs inside the object, in order,
 * and answers an outcome: its value, or the refusal it threw as plain data, so `code` and
 * `issues` survive RPC on every compatibility date. Call it through `connect(stub)`, which types
 * commands and queries from the registry and throws refusals again.
 */
export interface BoundaObjectMethods {
  /**
   * Dispatches a command. When it resolves its events are stored and, under
   * `"read-your-writes"`, the default, every read model reflects them, so a query issued next
   * sees them; under `"eventual"` the object's alarm brings the read models up to date. Policies
   * and processes run right after, in the object's alarm. Every method that takes an `actor`
   * acts as it, as `BoundaClient.as` does, and as nobody without it.
   */
  command(
    name: string,
    payload?: unknown,
    options?: DispatchOptions,
    consistency?: Consistency,
    actor?: string,
  ): Promise<RpcOutcome<DispatchResult>>;
  query(
    name: string,
    payload?: unknown,
    actor?: string,
    options?: QueryOptions,
  ): Promise<RpcOutcome<unknown>>;
  lag(): Promise<RpcOutcome<AppLag>>;
  /**
   * Arms the object's alarm at once, so its background work runs now: what `createWorker`'s
   * `scheduled` calls on an object whose tenant's key is still under a previous master key, which
   * its rotation then rewraps.
   */
  wake(): Promise<RpcOutcome<null>>;
  /**
   * Removes every copy of the object's tenant's key left in a store its configuration names among
   * `formerTenantKeys`, as `BoundaApp.removeKeyCopies` does, the object being the one writer of
   * its tenant's record, its start having moved first the only record of its tenant into the
   * store in force: what `createWorker`'s `scheduled` calls on every tenant such a store holds.
   * `despiteForgetting` removes too a copy of its tenant's forgetting the store in force holds a
   * live record against, for a tenant meant to live again, from a Worker of your own.
   */
  removeKeyCopies(options?: RemoveKeyCopiesOptions): Promise<RpcOutcome<RemovedStaleTenantKeys>>;
  status(): Promise<RpcOutcome<AppStatus>>;
  /**
   * Each subscriber's last failure with its text opened, recorded in the access log as
   * `BoundaClient.subscriberFailures` records it.
   */
  listSubscriberFailures(
    actor?: string,
    options?: IncludeRestrictedOptions,
  ): Promise<RpcOutcome<readonly SubscriberFailure[]>>;
  getSubscriberFailure(
    subscriber: string,
    actor?: string,
    options?: IncludeRestrictedOptions,
  ): Promise<RpcOutcome<SubscriberFailure | null>>;
  readEvents(args?: ReadEventsArgs): Promise<RpcOutcome<readonly StoredEvent[]>>;
  listDeadLetters(
    args?: ListDeadLettersArgs,
    actor?: string,
    options?: IncludeRestrictedOptions,
  ): Promise<RpcOutcome<readonly DeadLetter[]>>;
  retryDeadLetter(id: string, actor?: string): Promise<RpcOutcome<DeadLetter>>;
  discardDeadLetter(id: string, actor?: string): Promise<RpcOutcome<DeadLetter>>;
  /**
   * Starts or continues rebuilding a read model with one slice of `eventsPerRebuildSlice` events.
   * When the result is not `done` the object's alarm runs the next slices, one per alarm, until
   * the rebuilt table takes the live one's place; queries keep reading the live table meanwhile.
   */
  rebuildReadModel(name: string): Promise<RpcOutcome<RebuildReadModelResult>>;
  /**
   * Forgets a person, as `BoundaClient.forget` does, and like `command` waits for the read models
   * that handle it unless `consistency` is `"eventual"`.
   */
  forget(
    personId: string,
    consistency?: Consistency,
    actor?: string,
  ): Promise<RpcOutcome<StoredDispatch>>;
  /**
   * Exports a person's data, as `BoundaClient.exportPersonalData` does: after the `actor`, the
   * `options`, which an app under two laws or more gives with the `laws` the export is asked
   * under.
   */
  exportPersonalData(
    personId: string,
    ...asked: [actor?: string, ...PersonalDataExportAsk]
  ): Promise<RpcOutcome<PersonalDataExportUnder>>;
  /**
   * Streams a person's data, as `BoundaClient.streamPersonalData` does, and takes what
   * `exportPersonalData` here does: once the header is read, the parts, one JSON per line, read
   * only as the stream is; cancelling it stops the export.
   */
  streamPersonalData(
    personId: string,
    ...asked: [actor?: string, ...PersonalDataExportAsk]
  ): Promise<RpcOutcome<ReadableStream<Uint8Array>>>;
  /**
   * The recipients of a person's data, as `BoundaClient.recipientsOf` lists them.
   */
  recipientsOf(personId: string, actor?: string): Promise<RpcOutcome<readonly PersonRecipient[]>>;
  /**
   * The privacy laws the object's tenant is under, as `BoundaClient.getLaws` gives them.
   */
  getLaws(): Promise<RpcOutcome<TenantLaws>>;
  /**
   * Restricts the processing of a person's data, as `BoundaClient.restrict` does, waiting for the
   * read models that handle it as `forget` does.
   */
  restrict(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: RestrictOptions,
  ): Promise<RpcOutcome<StoredDispatch>>;
  /**
   * Lifts or announces the lift of restrictions, as `BoundaClient.unrestrict` does, waiting the
   * same way; the alarm then lifts an announced one when it comes due, and retries the dead
   * letters a lift leaves to retry.
   */
  unrestrict(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: UnrestrictOptions,
  ): Promise<RpcOutcome<StoredDispatch>>;
  /**
   * Redacts fields of a person's events, as `BoundaClient.redact` does, waiting for the read
   * models that write over the old values as `forget` does.
   */
  redact(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: RedactRequest,
  ): Promise<RpcOutcome<StoredDispatch>>;
  /**
   * Forgets the object's tenant, as `BoundaClient.forgetTenant` does: from then on the object
   * serves nothing but the notices to the recipients of the tenant's data, which its alarm runs.
   */
  forgetTenant(
    tenant: string,
    actor?: string,
    options?: ForgetTenantOptions,
  ): Promise<RpcOutcome<TenantForgottenResult>>;
  /**
   * Hands the object's tenant back, as `BoundaClient.exportTenant` does: once the header is read,
   * the parts, one JSON per line, read only as the stream is; cancelling it stops the export.
   */
  exportTenant(tenant: string, actor?: string): Promise<RpcOutcome<ReadableStream<Uint8Array>>>;
  /**
   * Freezes the object's tenant, as `BoundaClient.freezeTenant` does: its alarm stays unarmed
   * until the freeze is lifted.
   */
  freezeTenant(tenant: string, actor?: string): Promise<RpcOutcome<TenantFrozenResult>>;
  /**
   * Lifts the freeze, as `BoundaClient.unfreezeTenant` does, and arms the alarm for what waited.
   */
  unfreezeTenant(tenant: string, actor?: string): Promise<RpcOutcome<undefined>>;
  /**
   * Puts a new version of the tenant's key in force, as `BoundaClient.rotateTenantKey` does; the
   * alarm rewraps every key under it, or with `reseal` replaces every key and seals the object's
   * personal data again under the new ones.
   */
  rotateTenantKey(
    actor?: string,
    options?: RotateTenantKeyOptions,
  ): Promise<RpcOutcome<TenantKeyVersions>>;
  /**
   * Retires the older versions of the tenant's key, as `BoundaClient.retireTenantKeys` does.
   */
  retireTenantKeys(actor?: string): Promise<RpcOutcome<readonly string[]>>;
  /**
   * What the code declares that keeps personal data for less than the object accepted, as
   * `BoundaClient.personalDataChanges` lists it.
   */
  personalDataChanges(actor?: string): Promise<RpcOutcome<readonly PersonalDataChange[]>>;
  /**
   * The same with what accepting it would destroy now, as `BoundaClient.previewPersonalDataChanges`
   * counts it.
   */
  previewPersonalDataChanges(actor?: string): Promise<RpcOutcome<PersonalDataChangesPreview>>;
  /**
   * Accepts it, as `BoundaClient.acceptPersonalDataChanges` does, and arms the alarm, which
   * destroys what is no longer kept.
   */
  acceptPersonalDataChanges(actor?: string): Promise<RpcOutcome<readonly PersonalDataChange[]>>;
  /**
   * Captures redacted samples of what the object's store holds, as
   * `BoundaApp.captureStoredSamples` does, and answers the text of the samples file
   * `bounda samples capture` writes, for `checkStoredSamples`. Call it through
   * `captureStoredSamples(stub)`, from an operator's route of your own Worker.
   */
  captureStoredSamples(options?: CaptureStoredSamplesOptions): Promise<RpcOutcome<string>>;
  /**
   * Captures the failure of a dead letter, as `BoundaApp.captureReproduction` does, and answers the
   * JSON of what it returns, for `bounda reproduce --from`. Call it through
   * `captureReproduction(stub, letterId)`, from an operator's route of your own Worker.
   */
  captureReproduction(letterId: string): Promise<RpcOutcome<string>>;
  /**
   * Runs the next slice of every paused rebuild, then policies, processes, due scheduled commands
   * and retries, in bounded slices, and arms the next alarm. Called by the platform.
   */
  alarm(): Promise<void>;
}

/**
 * The class `createBoundaObject` returns, to export from the Worker and bind in `wrangler.jsonc`.
 */
export interface BoundaObjectClass {
  new (ctx: DurableObjectState, env: Cloudflare.Env): DurableObject & BoundaObjectMethods;
}

export interface CreateBoundaObjectFunction {
  <R extends Registry>(args: CreateBoundaObjectArgs<R>): BoundaObjectClass;
}

const DEFAULT_PASSES_PER_ALARM = 50;
const DEFAULT_EVENTS_PER_REBUILD_SLICE = 5_000;
const MIN_RETRY_MS = 1_000;

export interface ConfigForObjectFunction {
  // `laws` name those the app is under, the GDPR alone without them.
  (
    config: Config,
    storage: DurableSqlStorage,
    discard?: () => Promise<void>,
    laws?: readonly PrivacyLaw[],
  ): Config;
}

// Without keys the object records no tenant: it is one tenant's alone by what it is, and it may
// start under its name or, reached through an id without one, under the id.
const unowned = (adapter: Adapter): Adapter => ({
  ...adapter,
  createStorage: async () => ({
    ...(await adapter.createStorage()),
    tenancy: {
      get: async () => null,
      bind: async (tenancy) => ({ ...tenancy, forgottenAt: null }),
      forget: async () => {},
    },
  }),
});

export const configForObject: ConfigForObjectFunction = (config, storage, discard, laws) => {
  const own = (options: { readonly tablePrefix?: string }) =>
    durableObjectAdapter({ storage, options, ...(discard === undefined ? {} : { discard }) });
  const objectStorage = own(cloudflareStorageOf(config, privacyLawsOf({ laws })).options);
  return {
    ...config,
    storage:
      config.runtime?.personalData?.keyWrapper === undefined
        ? unowned(objectStorage)
        : objectStorage,
    ...(config.readModels === undefined
      ? {}
      : {
          readModels: Object.fromEntries(
            Object.entries(config.readModels).map(([name, definition]) => [
              name,
              isCloudflareDefinition(definition) ? own(definition.options) : definition,
            ]),
          ),
        }),
  };
};

// Only a facade's own members, each a function: a name such as `constructor` or `toString` reaches
// a Function of `Object.prototype` through a plain lookup, and the Worker lets any identifier
// through.
const ownFunction = <F extends (...args: never[]) => unknown>(
  target: object,
  name: string,
): F | undefined => (Object.hasOwn(target, name) ? (Reflect.get(target, name) as F) : undefined);

/**
 * Builds the Durable Object class that runs one Bounda store: the app's events, ledgers and read
 * models in the object's SQLite, with no background loop. A command updates the read models
 * before it resolves unless the caller asks for `"eventual"` consistency; policies, processes,
 * scheduled commands and retries run in the object's alarm, which it arms itself for whatever
 * comes next. One object is one store: give each tenant its own, reached with `tenantStub`. Port
 * implementations receive the object's `env` in `create`, once per object, and that name as
 * `tenant`, the id itself for an object reached through an id without a name; the tenant's key,
 * under `runtime.personalData.tenantKeys`, goes by the same. `BOUNDA_ERROR_TEXT`
 * in that `env`, such as `.dev.vars` sets in development, overrides `runtime.telemetry.errorText`;
 * any value but `"omit"` or `"include"` fails the object's start with `ConfigurationError`, as
 * do a registry an older `bounda generate` wrote, and an object created in another jurisdiction
 * than the one `cloudflare()` names, or in one when it names none, before anything is stored in
 * it. A call for a command or query it does not
 * know, or with an actor `as` refuses, is recorded in the host log, the `onHostRejection` of the
 * registry's `bounda.audit.ts`, before it is refused.
 */
export const createBoundaObject: CreateBoundaObjectFunction = <R extends Registry>({
  registry,
  config,
  passesPerAlarm = DEFAULT_PASSES_PER_ALARM,
  eventsPerRebuildSlice = DEFAULT_EVENTS_PER_REBUILD_SLICE,
  logger = workersLogger,
  ids,
  clock = systemClock,
}: CreateBoundaObjectArgs<R>): BoundaObjectClass => {
  return class BoundaObject extends DurableObject implements BoundaObjectMethods {
    #app: BoundaApp<R> | undefined;
    // What the object logs itself: through its witness too, once its app opened, when
    // `witnessObjects` gave its class one.
    #logger: Logger = logger;
    readonly #witness: Witness | undefined;

    constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
      super(ctx, env);
      this.#witness = witnessOf(new.target);
      void ctx.blockConcurrencyWhile(() => this.#open(env));
    }

    async #open(env: Cloudflare.Env): Promise<void> {
      checkGeneratedRegistry(registry);
      const laws = privacyLawsOf({ registry });
      const { binding, jurisdiction } = checkEveryStore(config, laws).options;
      checkObjectJurisdiction({
        id: this.ctx.id,
        jurisdiction,
        namespace: Reflect.get(env, binding) as DurableObjectNamespace | undefined,
      });
      const app = await createApp<R>({
        registry,
        // The configuration is one bundle for every environment, so `.dev.vars` decides in
        // development.
        config: configForObject(
          withErrorText({ config, env }),
          this.ctx.storage,
          async () => {
            await this.ctx.storage.deleteAll();
            // The app over the storage just emptied is dropped: the next call opens one anew.
            const discarded = this.#app;
            void this.ctx.blockConcurrencyWhile(async () => {
              await discarded?.stop().catch(() => undefined);
              await this.#open(env);
            });
          },
          laws,
        ),
        env,
        tenant: this.ctx.id.name ?? this.ctx.id.toString(),
        logger,
        clock: objectClock(clock),
        ...(ids === undefined ? {} : { ids }),
        ...(this.#witness === undefined ? {} : { witness: this.#witness }),
      });
      this.#app = app;
      // The object stands for its own app, of its own tenant, among every object the witness
      // watches.
      this.#witness?.watch(this, app);
      this.#logger = this.#witness?.logger(logger, app) ?? logger;
    }

    #ready(): BoundaApp<R> {
      if (this.#app === undefined) throw new ConfigurationError("The Bounda app is not ready");
      return this.#app;
    }

    #errorFields(error: unknown) {
      return errorFields({ error, errorText: this.#app?.config.runtime.telemetry.errorText });
    }

    // In the host log, as the Worker in front records what it refuses itself.
    #refused(reason: HostRejectionReason, target: string | null, actor: string | undefined) {
      return hostLogOf({ registry, env: this.env, logger: this.#logger, clock })({
        tenant: this.ctx.id.name ?? this.ctx.id.toString(),
        reason,
        target,
        actor: actor ?? null,
      });
    }

    // `as` checks the actor, so one that came over RPC malformed is refused like a bad payload.
    async #as(actor: string | undefined): Promise<BoundaClient<R>> {
      const app = this.#ready();
      if (actor === undefined) return app;
      try {
        return app.as(actor);
      } catch (error) {
        await this.#refused("actor-invalid", null, undefined);
        throw error;
      }
    }

    async #rearm(settled: boolean, idle: boolean, rebuildFailed = false): Promise<void> {
      const app = this.#ready();
      const [lag, due, rebuilds] = await Promise.all([
        app.getLag(),
        app.nextDueAt(),
        app.pendingRebuilds(),
      ]);
      const now = clock.now().getTime();
      const at = nextWake({
        idle,
        settled,
        ...wakeLagOf(lag),
        // A frozen tenant has nothing to do until lifting the freeze wakes the object again.
        rebuild: rebuilds.length === 0 || lag.frozen ? "none" : rebuildFailed ? "held" : "next",
        due,
        now,
        retryMs: Math.max(app.config.runtime.dispatcher.pollIntervalMs, MIN_RETRY_MS),
      });
      if (at === null) {
        await this.ctx.storage.deleteAlarm();
        return;
      }
      // `at` is on the app's clock, which need not be the wall clock the alarm is set on.
      await this.ctx.storage.setAlarm(Date.now() + (at - now));
    }

    // A read refused until its read model is rebuilt has the alarm go on with the rebuild, instead
    // of waiting for enough reads to do it.
    async #read<T>(run: () => Promise<T>): Promise<T> {
      try {
        return await run();
      } catch (error) {
        if (error instanceof ReadModelRestoringError) await this.#rearm(false, true);
        throw error;
      }
    }

    async #continueRebuilds(): Promise<boolean> {
      const app = this.#ready();
      let failed = false;
      for (const name of await app.pendingRebuilds()) {
        try {
          const { done, position } = await app.rebuildReadModel(name, {
            maxEvents: eventsPerRebuildSlice,
          });
          this.#logger.info(done ? "bounda rebuild finished" : "bounda rebuild continues", {
            readModel: name,
            position,
          });
        } catch (error) {
          if (error instanceof RebuildSupersededError) {
            this.#logger.info("bounda rebuild slice taken over by another rebuild", {
              readModel: name,
            });
            continue;
          }
          failed = true;
          this.#logger.error("bounda rebuild slice failed", {
            readModel: name,
            ...this.#errorFields(error),
          });
        }
      }
      return failed;
    }

    command(
      name: string,
      payload?: unknown,
      options?: DispatchOptions,
      consistency?: Consistency,
      actor?: string,
    ): Promise<RpcOutcome<DispatchResult>> {
      return settle(async () => {
        const app = this.#ready();
        const dispatch = ownFunction<
          (payload?: unknown, options?: DispatchOptions) => Promise<DispatchResult>
        >((await this.#as(actor)).commands, name);
        if (dispatch === undefined) {
          await this.#refused("unknown-command", `commands.${name}`, actor);
          throw new NotFoundError(`Unknown command "${name}"`);
        }
        const result = await dispatch(payload, options);
        // Under "eventual" the read models are behind, so the rearm arms the alarm for now.
        if (consistency !== "eventual") await app.catchUpReadModels({ through: result });
        await this.#rearm(false, true);
        return result;
      });
    }

    query(
      name: string,
      payload?: unknown,
      actor?: string,
      options?: QueryOptions,
    ): Promise<RpcOutcome<unknown>> {
      return settle(async () => {
        const run = ownFunction<(payload?: unknown, options?: QueryOptions) => Promise<unknown>>(
          (await this.#as(actor)).queries,
          name,
        );
        if (run === undefined) {
          await this.#refused("unknown-query", `queries.${name}`, actor);
          throw new NotFoundError(`Unknown query "${name}"`);
        }
        return this.#read(() => run(payload, options));
      });
    }

    lag(): Promise<RpcOutcome<AppLag>> {
      return settle(() => this.#ready().getLag());
    }

    wake(): Promise<RpcOutcome<null>> {
      return settle(async () => {
        await this.#rearm(false, false);
        return null;
      });
    }

    removeKeyCopies(options?: RemoveKeyCopiesOptions): Promise<RpcOutcome<RemovedStaleTenantKeys>> {
      return settle(() => this.#ready().removeKeyCopies(options));
    }

    status(): Promise<RpcOutcome<AppStatus>> {
      return settle(() => this.#ready().status());
    }

    listSubscriberFailures(
      actor?: string,
      options?: IncludeRestrictedOptions,
    ): Promise<RpcOutcome<readonly SubscriberFailure[]>> {
      return settle(async () => (await this.#as(actor)).subscriberFailures.list(options));
    }

    getSubscriberFailure(
      subscriber: string,
      actor?: string,
      options?: IncludeRestrictedOptions,
    ): Promise<RpcOutcome<SubscriberFailure | null>> {
      return settle(async () =>
        (await this.#as(actor)).subscriberFailures.get(subscriber, options),
      );
    }

    readEvents(args?: ReadEventsArgs): Promise<RpcOutcome<readonly StoredEvent[]>> {
      return settle(() => this.#ready().events.read(args));
    }

    listDeadLetters(
      args?: ListDeadLettersArgs,
      actor?: string,
      options?: IncludeRestrictedOptions,
    ): Promise<RpcOutcome<readonly DeadLetter[]>> {
      return settle(async () => (await this.#as(actor)).deadLetters.list(args, options));
    }

    retryDeadLetter(id: string, actor?: string): Promise<RpcOutcome<DeadLetter>> {
      return settle(async () => {
        const letter = await (await this.#as(actor)).deadLetters.retry(id);
        await this.#rearm(false, true);
        return letter;
      });
    }

    discardDeadLetter(id: string, actor?: string): Promise<RpcOutcome<DeadLetter>> {
      return settle(async () => (await this.#as(actor)).deadLetters.discard(id));
    }

    rebuildReadModel(name: string): Promise<RpcOutcome<RebuildReadModelResult>> {
      return settle(async () => {
        const result = await this.#ready().rebuildReadModel(name, {
          maxEvents: eventsPerRebuildSlice,
        });
        await this.#rearm(false, true);
        return result;
      });
    }

    // A change to a person answers like a command: its read models caught up, the alarm armed.
    #onPerson(
      act: (client: BoundaClient<R>) => Promise<StoredDispatch>,
      consistency: Consistency | undefined,
      actor: string | undefined,
    ): Promise<RpcOutcome<StoredDispatch>> {
      return settle(async () => {
        const app = this.#ready();
        const result = await act(await this.#as(actor));
        if (consistency !== "eventual") await app.catchUpReadModels({ through: result });
        await this.#rearm(false, true);
        return result;
      });
    }

    exportPersonalData(
      personId: string,
      actor?: string,
      ...options: PersonalDataExportAsk
    ): Promise<RpcOutcome<PersonalDataExportUnder>> {
      return settle(async () => {
        const client = await this.#as(actor);
        return this.#read(() => client.exportPersonalData(personId, ...options));
      });
    }

    streamPersonalData(
      personId: string,
      actor?: string,
      ...options: PersonalDataExportAsk
    ): Promise<RpcOutcome<ReadableStream<Uint8Array>>> {
      return settle(async () =>
        partLines(
          await this.#read(async () =>
            (await this.#as(actor)).streamPersonalData(personId, ...options),
          ),
        ),
      );
    }

    recipientsOf(
      personId: string,
      actor?: string,
    ): Promise<RpcOutcome<readonly PersonRecipient[]>> {
      return settle(async () => (await this.#as(actor)).recipientsOf(personId));
    }

    getLaws(): Promise<RpcOutcome<TenantLaws>> {
      return settle(async () => (await this.#as(undefined)).getLaws());
    }

    forget(
      personId: string,
      consistency?: Consistency,
      actor?: string,
      options?: ForgetOptions,
    ): Promise<RpcOutcome<StoredDispatch>> {
      return this.#onPerson((client) => client.forget(personId, options), consistency, actor);
    }

    restrict(
      personId: string,
      consistency: Consistency | undefined,
      actor: string | undefined,
      options: RestrictOptions,
    ): Promise<RpcOutcome<StoredDispatch>> {
      return this.#onPerson((client) => client.restrict(personId, options), consistency, actor);
    }

    unrestrict(
      personId: string,
      consistency: Consistency | undefined,
      actor: string | undefined,
      options: UnrestrictOptions,
    ): Promise<RpcOutcome<StoredDispatch>> {
      return this.#onPerson((client) => client.unrestrict(personId, options), consistency, actor);
    }

    redact(
      personId: string,
      consistency: Consistency | undefined,
      actor: string | undefined,
      options: RedactRequest,
    ): Promise<RpcOutcome<StoredDispatch>> {
      return this.#onPerson(
        (client) => client.redact(personId, options as RedactOptions<R>),
        consistency,
        actor,
      );
    }

    forgetTenant(
      tenant: string,
      actor?: string,
      options?: ForgetTenantOptions,
    ): Promise<RpcOutcome<TenantForgottenResult>> {
      return settle(async () => {
        const forgotten = await (await this.#as(actor)).forgetTenant(tenant, options);
        await this.#rearm(false, true);
        return forgotten;
      });
    }

    exportTenant(tenant: string, actor?: string): Promise<RpcOutcome<ReadableStream<Uint8Array>>> {
      return settle(async () => partLines(await (await this.#as(actor)).exportTenant(tenant)));
    }

    freezeTenant(tenant: string, actor?: string): Promise<RpcOutcome<TenantFrozenResult>> {
      return settle(async () => {
        const frozen = await (await this.#as(actor)).freezeTenant(tenant);
        await this.#rearm(false, true);
        return frozen;
      });
    }

    unfreezeTenant(tenant: string, actor?: string): Promise<RpcOutcome<undefined>> {
      return settle(async () => {
        await (await this.#as(actor)).unfreezeTenant(tenant);
        await this.#rearm(false, true);
        return undefined;
      });
    }

    rotateTenantKey(
      actor?: string,
      options?: RotateTenantKeyOptions,
    ): Promise<RpcOutcome<TenantKeyVersions>> {
      return settle(async () => {
        const versions = await (await this.#as(actor)).rotateTenantKey(options);
        await this.#rearm(false, true);
        return versions;
      });
    }

    retireTenantKeys(actor?: string): Promise<RpcOutcome<readonly string[]>> {
      return settle(async () => (await this.#as(actor)).retireTenantKeys());
    }

    personalDataChanges(actor?: string): Promise<RpcOutcome<readonly PersonalDataChange[]>> {
      return settle(async () => (await this.#as(actor)).personalDataChanges());
    }

    previewPersonalDataChanges(actor?: string): Promise<RpcOutcome<PersonalDataChangesPreview>> {
      return settle(async () => (await this.#as(actor)).previewPersonalDataChanges());
    }

    acceptPersonalDataChanges(actor?: string): Promise<RpcOutcome<readonly PersonalDataChange[]>> {
      return settle(async () => {
        const accepted = await (await this.#as(actor)).acceptPersonalDataChanges();
        await this.#rearm(false, true);
        return accepted;
      });
    }

    captureStoredSamples(options?: CaptureStoredSamplesOptions): Promise<RpcOutcome<string>> {
      return settle(async () =>
        serializeStoredSamples(await this.#ready().captureStoredSamples(options)),
      );
    }

    captureReproduction(letterId: string): Promise<RpcOutcome<string>> {
      return settle(
        async () =>
          `${JSON.stringify(await this.#ready().captureReproduction(letterId), null, 2)}\n`,
      );
    }

    override async alarm(): Promise<void> {
      let idle = true;
      let rebuildFailed = false;
      try {
        rebuildFailed = await this.#continueRebuilds();
      } catch (error) {
        rebuildFailed = true;
        this.#logger.error("bounda rebuilds could not be listed", {
          ...this.#errorFields(error),
        });
      }
      try {
        ({ idle } = await this.#ready().runUntilIdle({ maxPasses: passesPerAlarm }));
      } catch (error) {
        this.#logger.error("bounda alarm failed; it will be retried", {
          ...this.#errorFields(error),
        });
      }
      try {
        await this.#rearm(true, idle, rebuildFailed);
      } catch (error) {
        this.#logger.error("bounda alarm could not re-arm", {
          ...this.#errorFields(error),
        });
      }
    }
  };
};
