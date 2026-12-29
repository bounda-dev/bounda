import {
  type BoundaClient,
  type CommandsFacade,
  checkActor,
  type QueriesFacade,
  type Registry,
} from "@bounda-dev/core";
import { runtimeText } from "@bounda-dev/core/adapter";
import type { ErrorText } from "@bounda-dev/core/config";
import { heldUntilRead } from "./held-until-read.ts";
import { partsWithoutText, withoutText } from "./without-text.ts";

export interface FoundClient<R extends Registry> {
  readonly client: BoundaClient<R>;
  /**
   * Whether what a call throws keeps its text.
   */
  readonly errorText: ErrorText;
  /**
   * Called once the call no longer needs the app, with whether it failed.
   */
  readonly release: (failed?: boolean) => void;
}

export interface LazyClientArgs<R extends Registry> {
  /**
   * The client one call goes to: `target` names the call, as the host log does, and `actor` who
   * `as` was given, when it was. What it rejects with reaches the caller as it is.
   */
  readonly clientFor: (target: string, actor: string | undefined) => Promise<FoundClient<R>>;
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
    const of = async <T>(
      target: string,
      call: (client: BoundaClient<R>) => Promise<T>,
    ): Promise<T> => {
      const { client, errorText, release } = await clientFor(target, actor);
      try {
        const result = await call(client);
        release();
        return result;
      } catch (error) {
        release(true);
        throw withoutText(error, errorText);
      }
    };
    // A method of the client under its own name, its arguments and its type untouched.
    const method = <Name extends keyof BoundaClient<R> & string>(
      name: Name,
    ): BoundaClient<R>[Name] =>
      ((...args: readonly unknown[]) =>
        of(name, (client) => (client[name] as Call)(...args))) as BoundaClient<R>[Name];
    // One that resolves to what is read later, which needs the app and may fail then.
    const streaming = <Name extends "streamPersonalData" | "exportTenant">(
      name: Name,
    ): BoundaClient<R>[Name] =>
      (async (...args: readonly unknown[]) => {
        const { client, errorText, release } = await clientFor(name, actor);
        try {
          const parts = (await (client[name] as Call)(...args)) as AsyncIterable<unknown>;
          return heldUntilRead(partsWithoutText(parts, errorText), release);
        } catch (error) {
          release();
          throw withoutText(error, errorText);
        }
      }) as unknown as BoundaClient<R>[Name];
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
              if (call === undefined) {
                throw runtimeText(new TypeError(`${name}.${member} is not a function`));
              }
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
      streamPersonalData: streaming("streamPersonalData"),
      recipientsOf: method("recipientsOf"),
      getLaws: method("getLaws"),
      restrict: method("restrict"),
      unrestrict: method("unrestrict"),
      redact: method("redact"),
      forgetTenant: method("forgetTenant"),
      exportTenant: streaming("exportTenant"),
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
