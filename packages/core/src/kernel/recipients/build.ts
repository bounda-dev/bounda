import {
  type DeclaredRecipient,
  declaredCategories,
  type RecipientAddress,
  type RecipientPort,
  type RecipientRename,
} from "../../adapter/storage/recipient-store.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { AppLawStatements } from "../../modules/law-statements.ts";
import { formerlyOf } from "../../modules/lineage.ts";
import type { PortModules } from "../../modules/port.ts";
import {
  COUNTRY_CODES,
  type CountryCode,
  RECIPIENT_HANDLERS,
  type RecipientDeclaration,
  type RecipientHandlerName,
  type RecipientModule,
} from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import { givenEachLaw } from "../laws/each-law.ts";
import { type Law, statedUnder } from "../laws/law.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { CreatedPorts } from "../ports/ports.ts";
import { declarationKey } from "./pending.ts";
import { type KnownRecipient, knownFrom, lostRecipients } from "./recipient-ledger.ts";

/**
 * Who receives what a port sends through one of its implementations, its declaration checked.
 */
export interface ImplementationRecipient {
  readonly implementation: string;
  readonly name: string;
  readonly country: CountryCode;
  // What each law says of it, as its lists read now: in a `RecipientRuntime`, every law the app
  // declares, so that a disclosure is recorded with what a law the tenant is put under later said
  // of it then. Whatever is told of it says what the tenant's own laws do.
  readonly laws: AppLawStatements<"recipient">;
}

/**
 * A port that sends personal data as the runtime holds it, its declaration checked.
 */
export interface RecipientRuntime {
  /**
   * `"<aggregate or read model>.<port>"`.
   */
  readonly port: string;
  readonly owner: string;
  /**
   * The port's name, under which its handlers receive it.
   */
  readonly name: string;
  /**
   * The implementation it sends through now; `null` for a port a test gave a double of its own, or
   * left out.
   */
  readonly chosen: string | null;
  /**
   * Who receives what it sends now, through the implementation chosen: `null` when nothing leaves
   * the app through it.
   */
  readonly recipient: ImplementationRecipient | null;
  /**
   * Who receives what goes through each implementation the app has of it, chosen or not.
   */
  readonly implementations: ReadonlyMap<string, ImplementationRecipient | null>;
  /**
   * The implementation each earlier file name is now.
   */
  readonly formerImplementations: ReadonlyMap<string, string>;
  readonly categories: readonly string[];
  readonly formerly: readonly string[];
  readonly handlers: Readonly<Record<RecipientHandlerName, (args: never) => unknown>>;
  /**
   * The implementation of that name, built when a handler first needs it unless the app sends
   * through it: a test app throws for one the test did not give.
   */
  readonly implementation: (name: string) => Promise<unknown>;
}

export interface RecipientsRuntime {
  readonly all: readonly RecipientRuntime[];
  /**
   * By port, and by every key a port had before a rename.
   */
  readonly byPort: Readonly<Record<string, RecipientRuntime>>;
  /**
   * By owner, then by port name: the ports whose calls disclose what a run opened.
   */
  readonly byOwner: Readonly<Record<string, Readonly<Record<string, RecipientRuntime>>>>;
}

export interface CurrentAddressFunction {
  <Address extends RecipientAddress>(address: Address): Address;
}

export interface CurrentAddressOfFunction {
  (recipients: Pick<RecipientsRuntime, "byPort">): CurrentAddressFunction;
}

// Where what was sent through an address is now, once its port or its implementation was renamed:
// the one it was given otherwise.
export const currentAddress: CurrentAddressOfFunction = (recipients) => (address) => {
  const recipient = recipients.byPort[address.port];
  if (recipient === undefined) return address;
  const { port, formerImplementations } = recipient;
  const implementation =
    formerImplementations.get(address.implementation) ?? address.implementation;
  return { ...address, port, implementation };
};

export interface RecipientRenamesFunction {
  (recipients: RecipientsRuntime): readonly RecipientRename[];
}

// The renames a start makes in its database: the ports' first, so an implementation's is of its
// port's name now.
export const recipientRenames: RecipientRenamesFunction = ({ all }) => [
  ...all.flatMap(({ port, formerly }) =>
    formerly.map((former) => ({ from: { port: former }, to: { port } })),
  ),
  ...all.flatMap(({ port, formerImplementations }) =>
    [...formerImplementations].map(([former, implementation]) => ({
      from: { port, implementation: former },
      to: { port, implementation },
    })),
  ),
];

// The recipients of an app that declares none.
export const NO_RECIPIENTS: RecipientsRuntime = { all: [], byPort: {}, byOwner: {} };

export interface DeclaredPortsFunction {
  (recipients: RecipientsRuntime): readonly RecipientPort[];
}

// What a start declares: each port with the implementation chosen, if anyone receives through it.
export const declaredPorts: DeclaredPortsFunction = ({ all }) =>
  all.map(({ port, recipient, categories }) => ({
    port,
    implementation: recipient?.implementation ?? null,
    categories,
  }));

export interface PortsWithLostArgs {
  readonly recipients: RecipientsRuntime;
  // Those the forget ledger holds, by their names now.
  readonly known: readonly KnownRecipient[];
  readonly declared: readonly DeclaredRecipient[];
  readonly categories: Pick<PersonalCategories, "of">;
}

export interface PortsWithLost {
  readonly ports: readonly RecipientPort[];
  // The ports it lost that the app has not, so none could tell their recipients: the ledger still
  // holds them for code that has the port, which tells them all.
  readonly left: readonly string[];
}

export interface PortsWithLostFunction {
  (args: PortsWithLostArgs): PortsWithLost;
}

// What a start declares on a database that may have lost some of `known`: each as it stood, so none
// chosen since is presumed in place of the one its port was first declared with.
export const portsWithLost: PortsWithLostFunction = ({
  recipients,
  known,
  declared,
  categories: { of },
}) => {
  const held = knownFrom(declared, recipientRenames(recipients));
  const lost = lostRecipients(known, held);
  const isNamed = ({ port }: KnownRecipient): boolean => recipients.byPort[port] !== undefined;
  const own = declaredPorts(recipients);
  const taken = lost
    .filter(isNamed)
    .map(({ port, implementation, categories, presumed }): RecipientPort => {
      const chosen = own.find(
        (each) => each.port === port && each.implementation === implementation,
      );
      return {
        port,
        implementation,
        categories: declaredCategories(
          // Of one the app has not, the database holds nothing.
          categories.filter((name) => of(name) !== undefined),
          chosen?.categories ?? [],
        ),
        presumed,
      };
    });
  const beside = own.flatMap((port): readonly RecipientPort[] => {
    if (taken.some((each) => declarationKey(each) === declarationKey(port))) return [];
    const others = [...known, ...held].filter(
      (each) => each.port === port.port && each.implementation !== port.implementation,
    );
    if (others.length === 0) return [port];
    // One nothing leaves through says nothing beside those. Another is said not to be the first, as
    // what waits for a thaw may be written to a copy that knows none of them.
    return port.implementation === null ? [] : [{ ...port, presumed: false }];
  });
  return {
    ports: [...beside, ...taken],
    left: [
      ...new Set(lost.filter((each) => each.presumed && !isNamed(each)).map(({ port }) => port)),
    ],
  };
};

export interface BuildRecipientsArgs {
  readonly registry: Registry;
  readonly categories: PersonalCategories;
  readonly ports: Pick<CreatedPorts, "chosen" | "implementation">;
}

export interface BuildRecipientsFunction {
  (args: BuildRecipientsArgs): RecipientsRuntime;
}

const COUNTRIES: ReadonlySet<unknown> = new Set(COUNTRY_CODES);
const PORT_KEY = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;
const FILE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listed = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(", ");

const RECIPIENT_FIELDS: Readonly<Record<keyof RecipientDeclaration, true>> = {
  name: true,
  kind: true,
  country: true,
  safeguard: true,
  formerly: true,
};

const checkFields = (
  recipient: Readonly<Record<string, unknown>>,
  fail: (message: string) => never,
): void => {
  for (const field of Object.keys(recipient)) {
    if (Object.hasOwn(RECIPIENT_FIELDS, field)) continue;
    fail(
      field === "categories"
        ? "recipient.categories is the port's: say it in its sendsPersonalData, and remove it here"
        : `recipient has no field ${JSON.stringify(field)}: it takes ${listed(Object.keys(RECIPIENT_FIELDS))}`,
    );
  }
};

export interface ImplementationRecipientsArgs {
  // `"<aggregate or read model>.<port>"`.
  readonly port: string;
  readonly implementations: PortModules[string];
  readonly laws: readonly Law[];
}

export interface ImplementationRecipientsFunction {
  (args: ImplementationRecipientsArgs): ReadonlyMap<string, ImplementationRecipient | null>;
}

/**
 * Who receives what a port that sends personal data sends through each of its implementations,
 * `null` for one nothing leaves the app through. Throws `ConfigurationError` for an implementation
 * that does not say, or whose declaration has a field it does not take, or lacks a name, a kind, an
 * ISO country or the safeguard its country takes, or has one where it takes none.
 */
export const implementationRecipients: ImplementationRecipientsFunction = ({
  port,
  implementations,
  laws,
}) =>
  new Map(
    Object.entries(implementations).map(([implementation, module]) => {
      const fail = (message: string): never => {
        throw new ConfigurationError(
          `Port ${port}, implementation "${implementation}": ${message}`,
        );
      };
      const declared = module.recipient;
      if (declared === null) return [implementation, null];
      if (declared === undefined) {
        fail(
          "the port sends personal data, so it exports recipient: who receives it, or null when nothing leaves the app through it",
        );
      }
      if (!isRecord(declared)) {
        return fail("recipient must be an object, { name, kind, country }, or null");
      }
      checkFields(declared, fail);
      const { name, kind, country, safeguard } = declared;
      if (typeof name !== "string" || name.trim() === "") {
        return fail("recipient.name must name who receives the data");
      }
      if (!COUNTRIES.has(country)) {
        fail(`recipient.country ${JSON.stringify(country)} is not an ISO 3166-1 alpha-2 code`);
      }
      const where = country as CountryCode;
      const at = `Port ${port}, implementation "${implementation}": recipient`;
      const kindUnder = givenEachLaw({ given: kind, field: "kind", laws, at });
      const taking = laws.filter((law) => law.takesSafeguard(where));
      // Under one law, what its country asks of a safeguard is the law's own to say.
      if (laws.length > 1 && taking.length === 0 && safeguard !== undefined) {
        fail(
          `no law the app is under takes a safeguard in ${where}, so recipient takes none: remove it`,
        );
      }
      if (laws.length > 1 && taking.length > 0 && safeguard === undefined) {
        const [take, each] = taking.length === 1 ? ["takes", "it"] : ["take", "each"];
        fail(
          `recipient gives no safeguard, and ${taking.map(({ name }) => name).join(" and ")} ${take} one in ${where}: give ${each} the safeguard the transfer rests on`,
        );
      }
      const safeguardUnder = givenEachLaw({
        given: safeguard,
        field: "safeguard",
        laws,
        at,
        asked: { laws: taking, unasked: `takes none in ${where}` },
      });
      return [
        implementation,
        {
          implementation,
          name: name.trim(),
          country: where,
          laws: statedUnder<"recipient">(laws, (law) =>
            law.recipient({
              kind: kindUnder(law),
              country: where,
              // Where no law takes one, each is told what is given, to say why it takes none.
              safeguard: taking.length === 0 ? safeguard : safeguardUnder(law),
              fail,
            }),
          ),
        },
      ];
    }),
  );

// The implementation each earlier file name a `recipient.formerly` lists is now.
const formerImplementationsOf = (
  port: string,
  implementations: PortModules[string],
): ReadonlyMap<string, string> => {
  const former = new Map<string, string>();
  for (const [implementation, { recipient }] of Object.entries(implementations)) {
    const named: unknown = isRecord(recipient) ? recipient.formerly : undefined;
    if (named === undefined) continue;
    const fail = (message: string): never => {
      throw new ConfigurationError(`Port ${port}, implementation "${implementation}": ${message}`);
    };
    if (!Array.isArray(named) || named.some((name) => !FILE_NAME.test(String(name)))) {
      return fail(
        'recipient.formerly must list file names such as "mailchimp", the implementation\'s before a rename',
      );
    }
    for (const name of named as readonly string[]) {
      if (Object.hasOwn(implementations, name)) {
        fail(`recipient.formerly names ${name}, which is an implementation of the port`);
      }
      const claimed = former.get(name);
      if (claimed !== undefined) {
        fail(`recipient.formerly names ${name}, which is formerly ${claimed} too`);
      }
      former.set(name, implementation);
    }
  }
  return former;
};

const checked = (
  port: string,
  module: RecipientModule,
  categories: PersonalCategories,
): Pick<RecipientRuntime, "categories" | "formerly" | "handlers"> => {
  const fail = (message: string): never => {
    throw new ConfigurationError(`Port ${port}: ${message}`);
  };
  const declared: unknown = module.sendsPersonalData;
  if (!isRecord(declared)) return fail("sendsPersonalData must be an object: { categories }");
  const { formerly } = declared;
  const named = declared.categories;
  if (!Array.isArray(named) || named.length === 0) {
    fail("sendsPersonalData.categories must list the categories of personal data the port sends");
  }
  for (const category of named as readonly unknown[]) {
    const known = typeof category === "string" ? categories.of(category) : undefined;
    if (known === undefined) {
      fail(
        `sendsPersonalData.categories names ${JSON.stringify(category)}, which the app does not have`,
      );
    }
    if (known?.retired === true) {
      fail(
        `sendsPersonalData.categories names ${JSON.stringify(category)}, which bounda.personal-data.ts retired: the port sends no data of a retired category`,
      );
    }
  }
  if (new Set(named as readonly string[]).size !== (named as readonly string[]).length) {
    fail("sendsPersonalData.categories names a category twice");
  }
  if (
    formerly !== undefined &&
    (!Array.isArray(formerly) || formerly.some((key) => !PORT_KEY.test(String(key))))
  ) {
    fail(
      'sendsPersonalData.formerly must list keys such as "customer.mailer", the port\'s before a rename',
    );
  }
  for (const handler of Object.keys(RECIPIENT_HANDLERS) as RecipientHandlerName[]) {
    if (typeof module[handler] !== "function") {
      fail(
        `it sends personal data, so it exports ${handler}, which tells its recipient of ${RECIPIENT_HANDLERS[handler]}`,
      );
    }
  }
  return {
    categories: named as readonly string[],
    formerly: (formerly as readonly string[] | undefined) ?? [],
    handlers: Object.fromEntries(
      Object.keys(RECIPIENT_HANDLERS).map((handler) => [
        handler,
        module[handler as RecipientHandlerName],
      ]),
    ) as RecipientRuntime["handlers"],
  };
};

/**
 * Checks every port of the registry that sends personal data, and who receives it through each
 * implementation, as `implementationRecipients` does. Throws `ConfigurationError` too for a port
 * that names categories the app lacks, lacks a handler or has no implementation; for a former key
 * that is a port now or that two ports claim, and a former file name alike; and for an
 * implementation that names a recipient of a port that sends nothing.
 */
export const buildRecipients: BuildRecipientsFunction = ({ registry, categories, ports }) => {
  const all: RecipientRuntime[] = [];
  // With the names each aggregate had: its ports had those keys under them.
  const owners = [
    ...Object.entries(registry.aggregates).map(
      ([owner, entry]) => [owner, entry, formerlyOf(entry.state)] as const,
    ),
    ...Object.entries(registry.readModels).map(([owner, entry]) => [owner, entry, []] as const),
  ];
  for (const [owner, entry, formerNames] of owners) {
    for (const [name, module] of Object.entries(entry.recipients ?? {})) {
      const port = `${owner}.${name}`;
      if (entry.ports?.[name] === undefined) {
        throw new ConfigurationError(
          `Port ${port}: it sends personal data and has no implementation in infrastructure/${name}/`,
        );
      }
      const declared = checked(port, module, categories);
      const modules = entry.ports[name];
      const implementations = implementationRecipients({
        port,
        implementations: modules,
        laws: categories.declaredLaws,
      });
      const chosen = ports.chosen[port] ?? null;
      all.push({
        port,
        owner,
        name,
        chosen,
        recipient: chosen === null ? null : (implementations.get(chosen) ?? null),
        implementations,
        formerImplementations: formerImplementationsOf(port, modules),
        ...declared,
        formerly: [
          ...new Set([...declared.formerly, ...formerNames.map((former) => `${former}.${name}`)]),
        ],
        implementation: (implementation) => ports.implementation({ port, implementation }),
      });
    }
  }
  for (const [owner, entry] of owners) {
    for (const [name, implementations] of Object.entries(entry.ports ?? {})) {
      if (entry.recipients?.[name] !== undefined) continue;
      for (const [implementation, module] of Object.entries(implementations)) {
        if (module.recipient === undefined) continue;
        throw new ConfigurationError(
          `Port ${owner}.${name}, implementation "${implementation}": it exports recipient, and the port sends no personal data: export sendsPersonalData from the port, or remove it`,
        );
      }
    }
  }
  const byPort: Record<string, RecipientRuntime> = Object.fromEntries(
    all.map((recipient) => [recipient.port, recipient]),
  );
  const declaredPorts = new Set(
    owners.flatMap(([owner, entry]) =>
      Object.keys(entry.ports ?? {}).map((name) => `${owner}.${name}`),
    ),
  );
  for (const recipient of all) {
    for (const former of recipient.formerly) {
      if (declaredPorts.has(former)) {
        throw new ConfigurationError(
          `Port ${recipient.port}: sendsPersonalData.formerly names ${former}, which is a port of the app`,
        );
      }
      const claimed = byPort[former];
      if (claimed !== undefined) {
        throw new ConfigurationError(
          `Port ${recipient.port}: sendsPersonalData.formerly names ${former}, which is formerly ${claimed.port} too`,
        );
      }
      byPort[former] = recipient;
    }
  }
  const byOwner: Record<string, Record<string, RecipientRuntime>> = {};
  for (const recipient of all) {
    byOwner[recipient.owner] = { ...byOwner[recipient.owner], [recipient.name]: recipient };
  }
  return { all, byPort, byOwner };
};
