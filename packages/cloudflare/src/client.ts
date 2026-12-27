import {
  type AppLag,
  type AppRegistry,
  type AppStatus,
  type BoundaClient,
  type CommandsFacade,
  type Consistency,
  checkActor,
  checkConsistency,
  type DeadLetter,
  type DispatchOptions,
  type DispatchResult,
  type ForgetOptions,
  type ForgetTenantOptions,
  type IncludeRestrictedOptions,
  type ListDeadLettersArgs,
  type PersonalDataChange,
  type PersonalDataChangesPreview,
  type PersonalDataExport,
  type PersonalDataExportOptions,
  type PersonalDataExportPart,
  type PersonRecipient,
  type QueriesFacade,
  type QueryOptions,
  type ReadEventsArgs,
  type RebuildReadModelResult,
  type RedactedFields,
  type Registry,
  type RestrictOptions,
  type RotateTenantKeyOptions,
  type StoredDispatch,
  type StoredEvent,
  type SubscriberFailure,
  type TenantExportPart,
  type TenantForgottenResult,
  type TenantFrozenResult,
  type TenantKeyVersions,
  type UnrestrictOptions,
} from "@bounda-dev/core";
import type { TenantLaws } from "@bounda-dev/core/config";
import { unwrap } from "./outcome.ts";
import { partsOf } from "./parts.ts";

/**
 * The methods of a Bounda object's stub that `connect` calls. Structural on purpose: a stub from
 * `env.STORE.get(id)` fits, whatever Cloudflare's RPC types map its results to. Each answers an
 * outcome, which `connect` unwraps.
 */
export interface BoundaStub {
  command(
    name: string,
    payload?: unknown,
    options?: DispatchOptions,
    consistency?: Consistency,
    actor?: string,
  ): PromiseLike<unknown>;
  query(
    name: string,
    payload?: unknown,
    actor?: string,
    options?: QueryOptions,
  ): PromiseLike<unknown>;
  lag(): PromiseLike<unknown>;
  status(): PromiseLike<unknown>;
  listSubscriberFailures(actor?: string, options?: IncludeRestrictedOptions): PromiseLike<unknown>;
  getSubscriberFailure(
    subscriber: string,
    actor?: string,
    options?: IncludeRestrictedOptions,
  ): PromiseLike<unknown>;
  readEvents(args?: ReadEventsArgs): PromiseLike<unknown>;
  listDeadLetters(
    args?: ListDeadLettersArgs,
    actor?: string,
    options?: IncludeRestrictedOptions,
  ): PromiseLike<unknown>;
  retryDeadLetter(id: string, actor?: string): PromiseLike<unknown>;
  discardDeadLetter(id: string, actor?: string): PromiseLike<unknown>;
  rebuildReadModel(name: string): PromiseLike<unknown>;
  forget(
    personId: string,
    consistency?: Consistency,
    actor?: string,
    options?: ForgetOptions,
  ): PromiseLike<unknown>;
  exportPersonalData(
    personId: string,
    actor?: string,
    options?: PersonalDataExportOptions,
  ): PromiseLike<unknown>;
  streamPersonalData(
    personId: string,
    actor?: string,
    options?: PersonalDataExportOptions,
  ): PromiseLike<unknown>;
  recipientsOf(personId: string, actor?: string): PromiseLike<unknown>;
  getLaws(): PromiseLike<unknown>;
  restrict(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: RestrictOptions,
  ): PromiseLike<unknown>;
  unrestrict(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: UnrestrictOptions,
  ): PromiseLike<unknown>;
  redact(
    personId: string,
    consistency: Consistency | undefined,
    actor: string | undefined,
    options: RedactRequest,
  ): PromiseLike<unknown>;
  forgetTenant(tenant: string, actor?: string, options?: ForgetTenantOptions): PromiseLike<unknown>;
  exportTenant(tenant: string, actor?: string): PromiseLike<unknown>;
  freezeTenant(tenant: string, actor?: string): PromiseLike<unknown>;
  unfreezeTenant(tenant: string, actor?: string): PromiseLike<unknown>;
  rotateTenantKey(actor?: string, options?: RotateTenantKeyOptions): PromiseLike<unknown>;
  retireTenantKeys(actor?: string): PromiseLike<unknown>;
  personalDataChanges(actor?: string): PromiseLike<unknown>;
  previewPersonalDataChanges(actor?: string): PromiseLike<unknown>;
  acceptPersonalDataChanges(actor?: string): PromiseLike<unknown>;
}

/**
 * What a redaction asks the object, as `BoundaClient.redact` takes it.
 */
export interface RedactRequest {
  readonly events: readonly RedactedFields[];
}

export interface ConnectOptions {
  /**
   * Whether a command resolves once the read models reflect it, `"read-your-writes"` by default,
   * or as soon as its events are stored, `"eventual"`, with the object's alarm projecting them
   * right after.
   */
  readonly consistency?: Consistency;
}

export interface ConnectFunction {
  <R extends Registry = AppRegistry>(stub: BoundaStub, options?: ConnectOptions): BoundaClient<R>;
}

const sendable = (options: DispatchOptions | undefined): DispatchOptions | undefined => {
  if (options === undefined) return undefined;
  const { signal, ...rest } = options;
  signal?.throwIfAborted();
  return rest;
};

const byName = <T extends object>(call: (name: string, ...args: unknown[]) => unknown): T =>
  new Proxy({} as T, {
    get: (_target, key) =>
      // Without a `then`, awaiting or returning the proxy does not take it for a promise.
      typeof key === "string" && key !== "then"
        ? (...args: unknown[]) => call(key, ...args)
        : undefined,
  });

/**
 * A typed client for a Bounda Durable Object: the same `commands` and `queries` as the app's,
 * typed from the registry, plus the operations an operator needs. Without a type argument it
 * takes the registry the generator registered, like `boot()`:
 *
 * ```ts
 * const store = connect(env.STORE.get(env.STORE.idFromName(tenant)));
 * await store.commands.placeOrder({ orderId, customerId, total });
 * ```
 *
 * Every call is a round trip to the object. A command's `signal` only counts before the call
 * leaves the Worker: RPC cannot carry it into the object, where the command then runs to the end.
 * `as(actor)` sends the actor with every call, and the object acts as it. Throws
 * `ConfigurationError` for a `consistency` it does not know.
 */
export const connect: ConnectFunction = <R extends Registry = AppRegistry>(
  stub: BoundaStub,
  { consistency = "read-your-writes" }: ConnectOptions = {},
): BoundaClient<R> => {
  checkConsistency(consistency);
  const clientAs = (actor: string | undefined): BoundaClient<R> => ({
    commands: byName<CommandsFacade<R>>(async (name, payload, options) =>
      unwrap<DispatchResult>(
        stub.command(
          name,
          payload,
          sendable(options as DispatchOptions | undefined),
          consistency,
          actor,
        ),
      ),
    ),
    queries: byName<QueriesFacade<R>>((name, payload, options) =>
      unwrap(stub.query(name, payload, actor, options as QueryOptions | undefined)),
    ),
    getLag: () => unwrap<AppLag>(stub.lag()),
    status: () => unwrap<AppStatus>(stub.status()),
    subscriberFailures: {
      list: (options) =>
        unwrap<readonly SubscriberFailure[]>(stub.listSubscriberFailures(actor, options)),
      get: (subscriber, options) =>
        unwrap<SubscriberFailure | null>(stub.getSubscriberFailure(subscriber, actor, options)),
    },
    events: { read: (args) => unwrap<readonly StoredEvent[]>(stub.readEvents(args)) },
    deadLetters: {
      list: (args, options) =>
        unwrap<readonly DeadLetter[]>(stub.listDeadLetters(args, actor, options)),
      retry: (id) => unwrap<DeadLetter>(stub.retryDeadLetter(id, actor)),
      discard: (id) => unwrap<DeadLetter>(stub.discardDeadLetter(id, actor)),
    },
    rebuildReadModel: (name) => unwrap<RebuildReadModelResult>(stub.rebuildReadModel(name)),
    forget: (personId, options) =>
      unwrap<StoredDispatch>(stub.forget(personId, consistency, actor, options)),
    exportPersonalData: (personId, options) =>
      unwrap<PersonalDataExport>(stub.exportPersonalData(personId, actor, options)),
    streamPersonalData: async (personId, options) =>
      partsOf<PersonalDataExportPart>(
        await unwrap<ReadableStream<Uint8Array>>(stub.streamPersonalData(personId, actor, options)),
      ),
    recipientsOf: (personId) =>
      unwrap<readonly PersonRecipient[]>(stub.recipientsOf(personId, actor)),
    getLaws: () => unwrap<TenantLaws>(stub.getLaws()),
    restrict: (personId, options) =>
      unwrap<StoredDispatch>(stub.restrict(personId, consistency, actor, options)),
    unrestrict: (personId, options) =>
      unwrap<StoredDispatch>(stub.unrestrict(personId, consistency, actor, options)),
    redact: (personId, options) =>
      unwrap<StoredDispatch>(stub.redact(personId, consistency, actor, options)),
    forgetTenant: (tenant, options) =>
      unwrap<TenantForgottenResult>(stub.forgetTenant(tenant, actor, options)),
    exportTenant: async (tenant) =>
      partsOf<TenantExportPart>(
        await unwrap<ReadableStream<Uint8Array>>(stub.exportTenant(tenant, actor)),
      ),
    freezeTenant: (tenant) => unwrap<TenantFrozenResult>(stub.freezeTenant(tenant, actor)),
    unfreezeTenant: (tenant) => unwrap<undefined>(stub.unfreezeTenant(tenant, actor)),
    rotateTenantKey: (options) => unwrap<TenantKeyVersions>(stub.rotateTenantKey(actor, options)),
    retireTenantKeys: () => unwrap<readonly string[]>(stub.retireTenantKeys(actor)),
    personalDataChanges: () =>
      unwrap<readonly PersonalDataChange[]>(stub.personalDataChanges(actor)),
    previewPersonalDataChanges: () =>
      unwrap<PersonalDataChangesPreview>(stub.previewPersonalDataChanges(actor)),
    acceptPersonalDataChanges: () =>
      unwrap<readonly PersonalDataChange[]>(stub.acceptPersonalDataChanges(actor)),
    as: (next) => {
      checkActor(next);
      return clientAs(next);
    },
  });
  return clientAs(undefined);
};
