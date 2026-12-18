import type { RecipientTransfer } from "../../modules/recipient.ts";
import { transferText } from "./recipient-transfer.ts";

/**
 * Personal data of one category of a person that a port handed to its recipient, under the
 * recipient's identity as the implementation declared it then.
 */
export interface Disclosure {
  readonly person: string;
  /**
   * `"<aggregate or read model>.<port>"`.
   */
  readonly port: string;
  /**
   * The implementation of the port the data went through, by its file name.
   */
  readonly implementation: string;
  readonly recipient: string;
  readonly kind: string;
  readonly country: string;
  /**
   * The transfer out of the European Economic Area the disclosure rested on, as
   * `PersonRecipient.transfer` named it when it was recorded, `null` for a recipient in it. A store
   * keeps it as it was given, every field: the regime of a country, the article of a safeguard and a
   * partial adequacy decision are those of that day.
   */
  readonly transfer: RecipientTransfer | null;
  readonly category: string;
}

/**
 * A disclosure as the store keeps it: when it was first and last recorded under its identity and
 * transfer, as ISO timestamps.
 */
export interface StoredDisclosure extends Disclosure {
  readonly firstAt: string;
  readonly lastAt: string;
}

/**
 * A port the app declared a recipient of, as the store first saw it: data of persons named by
 * events at or before `presumedThrough` may have gone to it before anything was recorded.
 */
export interface DeclaredRecipient {
  readonly port: string;
  /**
   * Every category its declarations named, those they name no more included: it may hold any of
   * them still.
   */
  readonly categories: readonly string[];
  readonly presumedThrough: number;
  /**
   * How far the runtime has told it, presumed, of what the person's streams recorded before it
   * was declared: the forgettings, restrictions and redactions it could not have been told of.
   */
  readonly caughtUpThrough: number;
  readonly declaredAt: string;
}

/**
 * A port as the app declares its recipient when it starts.
 */
export interface RecipientPort {
  readonly port: string;
  readonly categories: readonly string[];
}

/**
 * How many persons a port's recipient holds disclosures of.
 */
export interface RecipientSummary {
  readonly port: string;
  readonly persons: number;
}

/**
 * How a forgotten person's data stood with a recipient: recorded as disclosed to it, or presumed
 * to have gone to it before it was declared.
 */
export type ForgottenRecipientStatus = "disclosed" | "presumed";

/**
 * How many persons forgettings took off a recipient's list under one identity it had, its port,
 * implementation, name, kind, country and transfer, and one status: those whose data of `category` it was listed
 * with, or, with `category` `null`, those it was listed with no more. A count, never whom, and no
 * time.
 */
export interface ForgottenRecipient {
  readonly port: string;
  readonly implementation: string;
  readonly recipient: string;
  readonly kind: string;
  readonly country: string;
  /**
   * As the person was listed with it: the transfer a disclosure was recorded with, kept as it was.
   */
  readonly transfer: RecipientTransfer | null;
  readonly status: ForgottenRecipientStatus;
  readonly category: string | null;
  readonly persons: number;
}

/**
 * Which personal data went to which recipient, which recipients the app declared, and how many
 * forgotten persons each was listed with. Rows hold ids, names, times and counts alone, never a
 * value.
 *
 * `disclose` records disclosures at `at`, one apart from another by person, port, implementation, the recipient's
 * name, kind and country, transfer and category, so a later one to a recipient under another
 * identity or transfer is kept beside the first (article 15(2)): a new one with both times at it, a
 * known one with its last moved forward, never back; it resolves to those it had not recorded
 * before. `forget` removes
 * the person's disclosures of those categories, of every category when `null`. `declare` records
 * each port it has not seen with `presumedThrough` at `position`, adds the categories of those it
 * has to theirs, never removing one, and resolves to every port declared; `presumeThrough` moves
 * every port's `presumedThrough` up to `position`, never down, for a database whose disclosures
 * since may have been lost. `rename` moves what the store holds under the port `from` to the port
 * `to`, a disclosure held under both kept once, from the first time to the last, and counts held
 * under both summed; a declaration held under both becomes one, with the categories of both,
 * presumed through the later position, once neither is behind (`caughtUpThrough` short of
 * `presumedThrough`), and stays under `from` until then. `caughtUp` moves a port's
 * `caughtUpThrough` up to `position`, never down. `countForgotten` adds each count's `persons` to what the store
 * holds for its identity, status and category, from none; `forgottenCounts` resolves to every count
 * held, in no order.
 */
export interface RecipientStore {
  disclose(disclosures: readonly Disclosure[], at: string): Promise<readonly Disclosure[]>;
  disclosures(person: string): Promise<readonly StoredDisclosure[]>;
  /**
   * `disclosures` of each of `persons` at once, by person; a person without any is left out.
   */
  disclosuresOfMany(
    persons: readonly string[],
  ): Promise<ReadonlyMap<string, readonly StoredDisclosure[]>>;
  forget(person: string, categories: readonly string[] | null): Promise<void>;
  declare(
    ports: readonly RecipientPort[],
    position: number,
    at: string,
  ): Promise<readonly DeclaredRecipient[]>;
  declared(): Promise<readonly DeclaredRecipient[]>;
  presumeThrough(position: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  caughtUp(port: string, position: number): Promise<void>;
  summary(): Promise<readonly RecipientSummary[]>;
  countForgotten(counts: readonly ForgottenRecipient[]): Promise<void>;
  forgottenCounts(): Promise<readonly ForgottenRecipient[]>;
  /**
   * Every category disclosed to each port, of any person, by port.
   */
  received(): Promise<ReadonlyMap<string, readonly string[]>>;
  /**
   * The persons disclosed to the port, in order of their id, past `after`, at most `limit`.
   */
  personsOf(args: PersonsOfArgs): Promise<readonly string[]>;
}

/**
 * Which persons `personsOf` lists: those disclosed to `port` whose id comes after `after`, from
 * the first when `null`, at most `limit`.
 */
export interface PersonsOfArgs {
  readonly port: string;
  readonly after: string | null;
  readonly limit: number;
}

export interface DeclaredCategoriesFunction {
  (held: readonly string[], named: readonly string[]): readonly string[];
}

// What a port's declaration holds once it names `named` too: a category leaves it never, since the
// port is presumed to hold what came before it was declared of each.
export const declaredCategories: DeclaredCategoriesFunction = (held, named) => [
  ...new Set([...held, ...named]),
];

export interface MergedDeclarationFunction {
  (former: DeclaredRecipient, held: DeclaredRecipient): DeclaredRecipient | null;
}

const behind = ({ caughtUpThrough, presumedThrough }: DeclaredRecipient): boolean =>
  caughtUpThrough < presumedThrough;

// `held` once the declaration of a port renamed to it joins it; `null` while either is still told
// of what came before it was declared, as one position cannot say how far each was told of what.
export const mergedDeclaration: MergedDeclarationFunction = (former, held) =>
  behind(former) || behind(held)
    ? null
    : {
        ...held,
        categories: declaredCategories(held.categories, former.categories),
        presumedThrough: Math.max(held.presumedThrough, former.presumedThrough),
        caughtUpThrough: Math.max(held.caughtUpThrough, former.caughtUpThrough),
      };

export interface DisclosureKeyFunction {
  (disclosure: Disclosure): string;
}

/**
 * What tells one disclosure from another: the person, the port, the implementation, the recipient's identity, its
 * name, kind and country, the transfer and the category.
 */
export const disclosureKey: DisclosureKeyFunction = ({
  person,
  port,
  implementation,
  recipient,
  kind,
  country,
  transfer,
  category,
}) =>
  JSON.stringify([
    person,
    port,
    implementation,
    recipient,
    kind,
    country,
    transferText(transfer),
    category,
  ]);

export interface ForgottenKeyFunction {
  (counted: ForgottenRecipient): string;
}

export const forgottenKey: ForgottenKeyFunction = ({
  port,
  implementation,
  recipient,
  kind,
  country,
  transfer,
  status,
  category,
}) =>
  JSON.stringify([
    port,
    implementation,
    recipient,
    kind,
    country,
    transferText(transfer),
    status,
    category,
  ]);
