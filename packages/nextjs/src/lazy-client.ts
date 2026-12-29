import {
  type BoundaClient,
  type CommandsFacade,
  checkActor,
  type QueriesFacade,
  type Registry,
} from "@bounda-dev/core";

export interface LazyClientArgs<R extends Registry> {
  /**
   * The client one call goes to: `target` names the call, as the host log does, and `actor` who
   * `as` was given, when it was.
   */
  readonly clientFor: (target: string, actor: string | undefined) => Promise<BoundaClient<R>>;
}

export interface LazyClientFunction {
  <R extends Registry>(args: LazyClientArgs<R>): BoundaClient<R>;
}

type Call = (...args: readonly unknown[]) => Promise<unknown>;

const byName = <T extends object>(callOf: (name: string) => Call): T =>
  new Proxy({} as T, {
    // Without a `then`, awaiting or returning the proxy does not take it for a promise.
    get: (_target, key) => (typeof key === "string" && key !== "then" ? callOf(key) : undefined),
  });

/**
 * A `BoundaClient` that finds its app on each call, for a module that exports the client before
 * any app runs.
 */
export const lazyClient: LazyClientFunction = <R extends Registry>({
  clientFor,
}: LazyClientArgs<R>): BoundaClient<R> => {
  const clientAs = (actor: string | undefined): BoundaClient<R> => {
    const of = <T>(target: string, call: (client: BoundaClient<R>) => Promise<T>): Promise<T> =>
      clientFor(target, actor).then(call);
    // A method of the client under its own name, its arguments and its type untouched.
    const method = <Name extends keyof BoundaClient<R> & string>(
      name: Name,
    ): BoundaClient<R>[Name] =>
      ((...args: readonly unknown[]) =>
        of(name, (client) => (client[name] as Call)(...args))) as BoundaClient<R>[Name];
    const facade = <
      Name extends "commands" | "queries" | "subscriberFailures" | "events" | "deadLetters",
    >(
      name: Name,
    ): BoundaClient<R>[Name] =>
      byName<BoundaClient<R>[Name]>(
        (member) =>
          (...args) =>
            of(`${name}.${member}`, (client) => {
              const call = (client[name] as Readonly<Record<string, Call | undefined>>)[member];
              if (call === undefined) throw new TypeError(`${name}.${member} is not a function`);
              return call(...args);
            }),
      );
    return {
      commands: facade("commands") as CommandsFacade<R>,
      queries: facade("queries") as QueriesFacade<R>,
      subscriberFailures: facade("subscriberFailures"),
      events: facade("events"),
      deadLetters: facade("deadLetters"),
      getLag: method("getLag"),
      status: method("status"),
      rebuildReadModel: method("rebuildReadModel"),
      forget: method("forget"),
      exportPersonalData: method("exportPersonalData"),
      streamPersonalData: method("streamPersonalData"),
      recipientsOf: method("recipientsOf"),
      getLaws: method("getLaws"),
      restrict: method("restrict"),
      unrestrict: method("unrestrict"),
      redact: method("redact"),
      forgetTenant: method("forgetTenant"),
      exportTenant: method("exportTenant"),
      freezeTenant: method("freezeTenant"),
      unfreezeTenant: method("unfreezeTenant"),
      rotateTenantKey: method("rotateTenantKey"),
      retireTenantKeys: method("retireTenantKeys"),
      personalDataChanges: method("personalDataChanges"),
      previewPersonalDataChanges: method("previewPersonalDataChanges"),
      acceptPersonalDataChanges: method("acceptPersonalDataChanges"),
      as: (next) => {
        checkActor(next);
        return clientAs(next);
      },
    };
  };
  return clientAs(undefined);
};
