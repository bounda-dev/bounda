import { ConfigurationError } from "../../contracts/errors.ts";
import { formerlyOf } from "../../modules/lineage.ts";
import type { PortModules } from "../../modules/port.ts";
import {
  ADEQUATE_COUNTRIES,
  COUNTRY_CODES,
  type CountryCode,
  EEA_COUNTRIES,
  PARTIAL_ADEQUACY,
  type PartialAdequacy,
  RECIPIENT_HANDLERS,
  RECIPIENT_KINDS,
  type RecipientDeclaration,
  type RecipientHandlerName,
  type RecipientKind,
  type RecipientModule,
  type RecipientTransfer,
  type SendsPersonalData,
  TRANSFER_SAFEGUARDS,
  type TransferSafeguard,
} from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { CreatedPorts } from "../ports/ports.ts";
import { recipientTransferOf } from "./transfer.ts";

/**
 * Who receives what a port sends through one of its implementations, its declaration checked.
 */
export interface ImplementationRecipient {
  readonly implementation: string;
  readonly name: string;
  readonly kind: RecipientKind;
  readonly country: CountryCode;
  readonly transfer: RecipientTransfer | null;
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
   * Who receives what it sends now, through the implementation chosen: `null` when nothing leaves
   * the app through it.
   */
  readonly recipient: ImplementationRecipient | null;
  /**
   * Every implementation the app has of it, chosen or not.
   */
  readonly implementations: ReadonlySet<string>;
  readonly categories: readonly string[];
  readonly formerly: readonly string[];
  readonly handlers: Readonly<Record<RecipientHandlerName, (args: never) => unknown>>;
  /**
   * The port's implementation, read when a handler runs: a test app's port left out throws only
   * then.
   */
  readonly implementation: () => unknown;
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

export interface CurrentPortFunction {
  (recipients: RecipientsRuntime): (port: string) => string;
}

// The key a port goes by now, of a key it had before a rename: the one it was given otherwise.
export const currentPort: CurrentPortFunction = (recipients) => (port) =>
  recipients.byPort[port]?.port ?? port;

// The recipients of an app that declares none.
export const NO_RECIPIENTS: RecipientsRuntime = { all: [], byPort: {}, byOwner: {} };

export interface BuildRecipientsArgs {
  readonly registry: Registry;
  readonly categories: PersonalCategories;
  readonly ports: Pick<CreatedPorts, "byAggregate" | "byReadModel" | "chosen">;
}

export interface BuildRecipientsFunction {
  (args: BuildRecipientsArgs): RecipientsRuntime;
}

const COUNTRIES: ReadonlySet<unknown> = new Set(COUNTRY_CODES);
const EEA: ReadonlySet<string> = new Set(EEA_COUNTRIES);
const ADEQUATE: ReadonlySet<string> = new Set(ADEQUATE_COUNTRIES);
const PARTIAL: ReadonlyMap<unknown, PartialAdequacy> = new Map(Object.entries(PARTIAL_ADEQUACY));
const PORT_KEY = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listed = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(", ");

// Where the recipient is and what its transfer rests on.
const checkTransfer = (
  recipient: Readonly<Record<string, unknown>>,
  fail: (message: string) => never,
): void => {
  const { country, safeguard, adequacyScope } = recipient;
  if (!COUNTRIES.has(country)) {
    fail(`recipient.country ${JSON.stringify(country)} is not an ISO 3166-1 alpha-2 code`);
  }
  const inEea = EEA.has(country as string);
  if (inEea && safeguard !== undefined) {
    fail(`recipient.country ${country} is in the European Economic Area, so it takes no safeguard`);
  }
  if (!inEea && !TRANSFER_SAFEGUARDS.includes(safeguard as TransferSafeguard)) {
    fail(
      `recipient.country ${country} is outside the European Economic Area, so recipient.safeguard names what the transfer rests on: one of ${listed(TRANSFER_SAFEGUARDS)}`,
    );
  }
  if (safeguard === "adequacy" && !ADEQUATE.has(country as string)) {
    fail(
      `recipient.country ${country} has no adequacy decision of the European Commission, so the transfer rests on another safeguard: one of ${listed(TRANSFER_SAFEGUARDS.filter((known) => known !== "adequacy"))}`,
    );
  }
  const partial = PARTIAL.get(country);
  if (safeguard === "adequacy" && partial !== undefined && adequacyScope !== partial.scope) {
    fail(
      `recipient.country ${country} has an adequacy decision, ${partial.decision}, for ${partial.covers} alone${adequacyScope === undefined ? "" : `, and recipient.adequacyScope ${JSON.stringify(adequacyScope)} is not its scope`}: once you verified the recipient is ${partial.condition}, declare adequacyScope: ${JSON.stringify(partial.scope)} beside the safeguard, or rest the transfer on another safeguard: one of ${listed(TRANSFER_SAFEGUARDS.filter((known) => known !== "adequacy"))}`,
    );
  }
  if (adequacyScope !== undefined && (safeguard !== "adequacy" || partial === undefined)) {
    fail(
      safeguard === "adequacy"
        ? `recipient.adequacyScope ${JSON.stringify(adequacyScope)} names part of a partial adequacy decision, and the decision for ${country} covers every recipient there: remove it`
        : `recipient.adequacyScope ${JSON.stringify(adequacyScope)} names part of a partial adequacy decision, so it goes beside safeguard: "adequacy" alone: remove it`,
    );
  }
};

const RECIPIENT_FIELDS: Readonly<Record<keyof RecipientDeclaration, true>> = {
  name: true,
  kind: true,
  country: true,
  safeguard: true,
  adequacyScope: true,
};
const PORT_FIELDS: Readonly<Record<keyof SendsPersonalData, true>> = {
  categories: true,
  formerly: true,
};

const checkFields = (
  recipient: Readonly<Record<string, unknown>>,
  fail: (message: string) => never,
): void => {
  for (const field of Object.keys(recipient)) {
    if (Object.hasOwn(RECIPIENT_FIELDS, field)) continue;
    fail(
      Object.hasOwn(PORT_FIELDS, field)
        ? `recipient.${field} is the port's: say it in its sendsPersonalData, and remove it here`
        : `recipient has no field ${JSON.stringify(field)}: it takes ${listed(Object.keys(RECIPIENT_FIELDS))}`,
    );
  }
};

export interface ImplementationRecipientsArgs {
  // `"<aggregate or read model>.<port>"`.
  readonly port: string;
  readonly implementations: PortModules[string];
}

export interface ImplementationRecipientsFunction {
  (args: ImplementationRecipientsArgs): ReadonlyMap<string, ImplementationRecipient | null>;
}

/**
 * Who receives what a port that sends personal data sends through each of its implementations,
 * `null` for one nothing leaves the app through. Throws `ConfigurationError` for an implementation
 * that does not say, or whose declaration has a field it does not take, or lacks a name, a kind, an
 * ISO country, the safeguard a country outside the European Economic Area takes, or the
 * `adequacyScope` a partial adequacy decision takes and only it.
 */
export const implementationRecipients: ImplementationRecipientsFunction = ({
  port,
  implementations,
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
      if (!RECIPIENT_KINDS.includes(kind as RecipientKind)) {
        fail(`recipient.kind ${JSON.stringify(kind)} is none of ${listed(RECIPIENT_KINDS)}`);
      }
      checkTransfer(declared, fail);
      return [
        implementation,
        {
          implementation,
          name: name.trim(),
          kind: kind as RecipientKind,
          country: country as CountryCode,
          transfer: recipientTransferOf(
            country as CountryCode,
            (safeguard as TransferSafeguard | undefined) ?? null,
          ),
        },
      ];
    }),
  );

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
 * that is a port now or that two ports claim; and for an implementation that names a recipient of a
 * port that sends nothing.
 */
export const buildRecipients: BuildRecipientsFunction = ({ registry, categories, ports }) => {
  const all: RecipientRuntime[] = [];
  // With the names each aggregate had: its ports had those keys under them.
  const owners = [
    ...Object.entries(registry.aggregates).map(
      ([owner, entry]) =>
        [owner, entry, ports.byAggregate[owner] ?? {}, formerlyOf(entry.state)] as const,
    ),
    ...Object.entries(registry.readModels).map(
      ([owner, entry]) => [owner, entry, ports.byReadModel[owner] ?? {}, []] as const,
    ),
  ];
  for (const [owner, entry, implementations, formerNames] of owners) {
    for (const [name, module] of Object.entries(entry.recipients ?? {})) {
      const port = `${owner}.${name}`;
      if (entry.ports?.[name] === undefined) {
        throw new ConfigurationError(
          `Port ${port}: it sends personal data and has no implementation in infrastructure/${name}/`,
        );
      }
      const declared = checked(port, module, categories);
      const received = implementationRecipients({ port, implementations: entry.ports[name] });
      const chosen = ports.chosen[port];
      all.push({
        port,
        owner,
        name,
        recipient: chosen === undefined ? null : (received.get(chosen) ?? null),
        implementations: new Set(received.keys()),
        ...declared,
        formerly: [
          ...new Set([...declared.formerly, ...formerNames.map((former) => `${former}.${name}`)]),
        ],
        implementation: () => implementations[name],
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
