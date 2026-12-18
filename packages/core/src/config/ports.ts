import { ConfigurationError } from "../contracts/errors.ts";
import type { ImplementationModule, PortModules } from "../modules/port.ts";

export interface PortOwner {
  readonly kind: "aggregate" | "read model";
  readonly name: string;
}

export interface DescribeOwnerFunction {
  (owner: PortOwner): string;
}

export const describeOwner: DescribeOwnerFunction = ({ kind, name }) =>
  `${kind === "aggregate" ? "Aggregate" : "Read model"} "${name}"`;

export interface SelectImplementationsArgs {
  readonly owner: PortOwner;
  readonly implementations: PortModules;
  // The owner's entry of `ports` in the configuration: port to implementation name.
  readonly config: Readonly<Record<string, string>> | undefined;
}

export interface SelectImplementationsFunction {
  (args: SelectImplementationsArgs): Readonly<Record<string, ImplementationModule<unknown>>>;
}

export interface DescribeNamesFunction {
  (names: readonly string[]): string;
}

export const describeNames: DescribeNamesFunction = (names) =>
  names.map((name) => `"${name}"`).join(", ");

export interface ImplementationNotFoundArgs {
  readonly owner: string;
  readonly port: string;
  readonly chosen: string;
  readonly options: readonly string[];
}

export interface ImplementationNotFoundFunction {
  (args: ImplementationNotFoundArgs): ConfigurationError;
}

export const implementationNotFound: ImplementationNotFoundFunction = ({
  owner,
  port,
  chosen,
  options,
}) =>
  new ConfigurationError(
    `${owner}, port "${port}": implementation "${chosen}" not found. Available: ${describeNames(options)}`,
  );

export interface ChosenImplementationsFunction {
  (args: SelectImplementationsArgs): Readonly<Record<string, string>>;
}

// The name of the implementation each port of the owner gets.
export const chosenImplementations: ChosenImplementationsFunction = ({
  owner,
  implementations,
  config,
}) => {
  const label = describeOwner(owner);
  const selected = Object.entries(implementations).map(([port, available]) => {
    const options = Object.keys(available);
    const chosen = config?.[port];
    if (chosen !== undefined) {
      if (!Object.hasOwn(available, chosen))
        throw implementationNotFound({ owner: label, port, chosen, options });
      return [port, chosen] as const;
    }
    const [only, ...others] = options;
    if (only !== undefined && others.length === 0) return [port, only] as const;
    throw new ConfigurationError(
      `${label}, port "${port}": choose an implementation with ports.${owner.name}.${port}. Available: ${describeNames(options)}`,
    );
  });
  const unknown = Object.keys(config ?? {}).filter((port) => !Object.hasOwn(implementations, port));
  if (unknown.length > 0) {
    throw new ConfigurationError(
      `${label}: configuration names ports that do not exist: ${describeNames(unknown)}`,
    );
  }
  return Object.fromEntries(selected);
};

export const selectImplementations: SelectImplementationsFunction = (args) =>
  Object.fromEntries(
    Object.entries(chosenImplementations(args)).map(([port, name]) => [
      port,
      args.implementations[port]?.[name] as ImplementationModule<unknown>,
    ]),
  );
