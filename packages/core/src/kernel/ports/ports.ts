/// <reference lib="esnext.disposable" />

import { type RecipientAddress, recipientKey } from "../../adapter/storage/recipient-store.ts";
import { chosenImplementations, type PortOwner } from "../../config/ports.ts";
import type { PortsConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, type SnapshotError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CreateArgs, ImplementationModule, PortModules } from "../../modules/port.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv, TestPortsChoice } from "../../register/index.ts";
import { asError } from "../shared/retry.ts";
import { type PortChoice, selectTestImplementations } from "./test-ports.ts";
import { onReadOf } from "./watched-double.ts";

/**
 * What the handlers of a module receive as its ports, by module (an aggregate or a read model) and
 * then by port.
 */
export type ModulePorts = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/**
 * How a test app chooses: only what the test names is built, and a port it leaves out has no
 * implementation, so reading it throws a `ConfigurationError`, which `onMissing` hears first.
 */
export interface TestChoice {
  readonly ports: TestPortsChoice;
  onMissing(error: ConfigurationError): void;
  /**
   * Told of a snapshot that did not stand for its stream in a subscriber's batch, which the
   * dispatcher only logs.
   */
  onSnapshotError(error: SnapshotError): void;
}

export type CreatePortsArgs = {
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly logger: Logger;
  readonly clock: Clock;
} & ({ readonly config: PortsConfig } | { readonly test: TestChoice });

export interface CreatedPorts {
  readonly byAggregate: ModulePorts;
  /**
   * What the read models' queries receive; their projections receive none.
   */
  readonly byReadModel: ModulePorts;
  /**
   * The implementation each port got, by `"<aggregate or read model>.<port>"`; a port a test gave a
   * double standing in for none, or left out, has none.
   */
  readonly chosen: Readonly<Record<string, string>>;
  /**
   * One implementation of a port, chosen or not: one the app does not use is built the first time
   * it is asked for, and again after a `create` that failed. A test app builds none: it hands out
   * the double standing in for it, or throws a `ConfigurationError`, which `onMissing` hears first.
   */
  implementation(address: RecipientAddress): Promise<unknown>;
  /**
   * Closes what the `create` exports built, in reverse order. Never fails: a close that throws is
   * logged and the rest still close.
   */
  dispose(): Promise<void>;
}

export interface CreatePortsFunction {
  (args: CreatePortsArgs): Promise<CreatedPorts>;
}

interface Disposer {
  readonly module: string;
  readonly port: string;
  readonly close: () => Promise<void>;
}

const disposerOf = (port: unknown): (() => Promise<void>) | undefined => {
  if (typeof port !== "function" && (typeof port !== "object" || port === null)) return undefined;
  const dispose: unknown = Reflect.get(port, Symbol.asyncDispose);
  if (typeof dispose !== "function") return undefined;
  return async () => {
    await (dispose as (this: unknown) => unknown).call(port);
  };
};

/**
 * Chooses every aggregate's and read model's implementations before building any, so a
 * configuration error never leaves a client open. `create` runs one at a time, so closing in
 * reverse undoes the order of creation; a `default` export is shared by every app the process
 * holds, and a test's double belongs to the test, so neither is ever closed.
 */
export const createPorts: CreatePortsFunction = async (args) => {
  const { registry, env, tenant, logger, clock } = args;
  const createArgs: CreateArgs = { env, tenant, logger, clock };
  const test = "test" in args ? args.test : undefined;
  const config = "config" in args ? args.config : {};
  const owners: readonly (readonly [PortOwner, PortModules])[] = [
    ...Object.entries(registry.aggregates).map(
      ([name, entry]) => [{ kind: "aggregate", name }, entry.ports ?? {}] as const,
    ),
    ...Object.entries(registry.readModels).map(
      ([name, entry]) => [{ kind: "read model", name }, entry.ports ?? {}] as const,
    ),
  ];
  for (const name of Object.keys(test?.ports ?? config)) {
    if (!owners.some(([owner]) => owner.name === name)) {
      throw new ConfigurationError(
        `ports.${name}: there is no aggregate or read model "${name}" whose ports to choose`,
      );
    }
  }
  const selected = owners.map(([owner, implementations]) => {
    const choices: Readonly<Record<string, PortChoice>> =
      test === undefined
        ? Object.fromEntries(
            Object.entries(
              chosenImplementations({ owner, implementations, config: config[owner.name] }),
            ).map(([port, implementation]) => [
              port,
              {
                module: implementations[port]?.[implementation] as ImplementationModule<unknown>,
                implementation,
              },
            ]),
          )
        : selectTestImplementations({ owner, implementations, chosen: test.ports[owner.name] });
    return [owner, choices] as const;
  });
  const disposers: Disposer[] = [];
  const dispose = async (): Promise<void> => {
    disposed = true;
    for (const { module, port, close } of disposers.splice(0).toReversed()) {
      try {
        await close();
      } catch (error) {
        // The ports' logger reads `error` as any value: what was thrown goes as an error, so a
        // thrown string is reduced too.
        logger.error("implementation could not be closed", { module, port, error: asError(error) });
      }
    }
  };
  let disposed = false;
  const build = async (
    module: ImplementationModule<unknown>,
    owner: string,
    port: string,
  ): Promise<unknown> => {
    if (module.create === undefined) return module.default;
    const created = await module.create(createArgs);
    const close = disposerOf(created);
    if (close !== undefined) {
      disposers.push({ module: owner, port, close });
      // Built while the app stopped, after the rest had closed.
      if (disposed) await dispose();
    }
    return created;
  };
  const byAggregate: Record<string, Readonly<Record<string, unknown>>> = {};
  const byReadModel: Record<string, Readonly<Record<string, unknown>>> = {};
  const chosen: Record<string, string> = {};
  const doubles = new Map<string, ReadonlyMap<string, unknown>>();
  try {
    for (const [owner, choices] of selected) {
      const ports: Record<string, unknown> = {};
      for (const [port, choice] of Object.entries(choices)) {
        if ("missing" in choice) {
          const { missing } = choice;
          Object.defineProperty(ports, port, {
            enumerable: true,
            get: () => {
              const error = missing();
              test?.onMissing(error);
              throw error;
            },
          });
          continue;
        }
        if (choice.implementation !== null) {
          chosen[`${owner.name}.${port}`] = choice.implementation;
        }
        if ("double" in choice) {
          const { double } = choice;
          const onRead = onReadOf(double);
          Object.defineProperty(ports, port, {
            enumerable: true,
            get: () => {
              onRead?.();
              return double;
            },
          });
          doubles.set(`${owner.name}.${port}`, choice.others);
          continue;
        }
        ports[port] = await build(choice.module, owner.name, port);
      }
      (owner.kind === "aggregate" ? byAggregate : byReadModel)[owner.name] = ports;
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  const others = new Map<string, Promise<unknown>>();
  const implementation: CreatedPorts["implementation"] = async (address) => {
    const at = address.port.indexOf(".");
    const [name, port] = [address.port.slice(0, at), address.port.slice(at + 1)];
    if (chosen[address.port] === address.implementation) {
      return { ...byAggregate, ...byReadModel }[name]?.[port];
    }
    if (test !== undefined) {
      const given = doubles.get(address.port) ?? new Map<string, unknown>();
      if (given.has(address.implementation)) return given.get(address.implementation);
      const sending = chosen[address.port];
      const standIns = [
        ...(sending === undefined ? [] : [sending]),
        ...given.keys(),
        address.implementation,
      ].map((each) => `standInFor("${each}", <double>)`);
      const error = new ConfigurationError(
        `Port ${address.port}: this test app was not given its implementation "${address.implementation}", which its recipient is told through. Pass createTestApp ports: { ${name}: { ${port}: ${standIns.length === 1 ? standIns[0] : `[${standIns.join(", ")}]`} } }${standIns.length === 1 ? "" : ", the one it sends through first"}.`,
      );
      test.onMissing(error);
      throw error;
    }
    const modules = owners.find(([owner]) => owner.name === name)?.[1][port];
    const module = modules?.[address.implementation];
    if (module === undefined) {
      throw new ConfigurationError(
        `Port ${address.port} has no implementation "${address.implementation}"`,
      );
    }
    const key = recipientKey(address);
    const held = others.get(key);
    if (held !== undefined) return held;
    const built = build(module, name, port);
    others.set(key, built);
    // Built again by the next call, as a notice's retry is, rather than failed for good.
    built.catch(() => others.delete(key));
    return built;
  };
  return { byAggregate, byReadModel, chosen, implementation, dispose };
};
