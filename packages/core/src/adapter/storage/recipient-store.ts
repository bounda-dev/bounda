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
 * Through what a recipient receives data: a port, `"<aggregate or read model>.<port>"`, and the
 * implementation of it, by its file name.
 */
export interface RecipientAddress {
  readonly port: string;
  readonly implementation: string;
}

export interface RecipientKeyFunction {
  (address: RecipientAddress): string;
}

// The one name of an address, `"customer.mailer.mailchimp"`.
export const recipientKey: RecipientKeyFunction = ({ port, implementation }) =>
  `${port}.${implementation}`;

export interface RecipientAddressFunction {
  (key: string): RecipientAddress;
}

// The address `recipientKey` names so: a file name holds no dot.
export const recipientAddress: RecipientAddressFunction = (key) => {
  const at = key.lastIndexOf(".");
  return { port: key.slice(0, at), implementation: key.slice(at + 1) };
};

/**
 * What a rename names: an address, or every address of a port without `implementation`.
 */
export interface RenamedRecipient {
  readonly port: string;
  readonly implementation?: string;
}

/**
 * A port, or an implementation of one, known by another name from now on: both ends name an
 * implementation, or neither does.
 */
export interface RecipientRename {
  readonly from: RenamedRecipient;
  readonly to: RenamedRecipient;
}

export interface RenamesFunction {
  (
    { from }: RecipientRename,
    address: { readonly port: string; readonly implementation: string | null },
  ): boolean;
}

// Whether the rename moves what is held under the address.
export const renames: RenamesFunction = ({ from }, { port, implementation }) =>
  port === from.port &&
  (from.implementation === undefined || from.implementation === implementation);

export interface AfterRenameFunction {
  <Address extends { readonly port: string; readonly implementation: string | null }>(
    rename: RecipientRename,
    address: Address,
  ): Address;
}

export const afterRename: AfterRenameFunction = (rename, address) =>
  renames(rename, address) ? { ...address, ...rename.to } : address;

/**
 * An implementation the app sent through when it started, as the store first saw it: data of
 * persons named by events at or before `presumedThrough` may have gone to its recipient before
 * anything was recorded. `implementation` is `null` for a port first declared with one that
 * nothing leaves the app through, which is never presumed to hold anything.
 */
export interface DeclaredRecipient {
  readonly port: string;
  readonly implementation: string | null;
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
 * A port that sends personal data as the app declares it when it starts, with the implementation
 * chosen, `null` when nothing leaves the app through it.
 */
export interface RecipientPort {
  readonly port: string;
  readonly implementation: string | null;
  readonly categories: readonly string[];
}

/**
 * How many persons the store holds disclosures of through one implementation.
 */
export interface RecipientSummary extends RecipientAddress {
  readonly persons: number;
}

/**
 * Every category disclosed through one implementation, of any person.
 */
export interface ReceivedCategories extends RecipientAddress {
  readonly categories: readonly string[];
}

/**
 * How a forgotten person's data stood with a recipient: recorded as disclosed to it, or presumed
 * to have gone to it before it was declared.
 */
export type ForgottenRecipientStatus = "disclosed" | "presumed";

/**
 * How many persons forgettings took off a recipient's list under one identity it had, its port,
 * implementation, name, kind, country and transfer, and one status: those whose data of `category`
 * it was listed with, or, with `category` `null`, those it was listed with no more. A count, never
 * whom, and no time.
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
 * `disclose` records disclosures at `at`, one apart from another by person, port, implementation,
 * the recipient's name, kind and country, transfer and category, so a later one to a recipient
 * under another identity or transfer is kept beside the first (article 15(2)): a new one with both
 * times at it, a known one with its last moved forward, never back; it resolves to those it had
 * not recorded before. `forget` removes the person's disclosures of those categories, of every
 * category when `null`. `declare` records the implementation of each port as `declaredAfter` says,
 * and resolves to every one declared; `presumeThrough` moves the `presumedThrough` of every
 * implementation declared up to `position`, never down, for a database whose disclosures since may
 * have been lost. `rename` moves what the store holds under `from` to `to`, a disclosure held
 * under both kept once, from the first time to the last, and counts held under both summed; a
 * declaration held under both becomes one, with the categories of both, presumed through the later
 * position, once neither is behind (`caughtUpThrough` short of `presumedThrough`), and stays under
 * `from` until then. `caughtUp` moves a declaration's `caughtUpThrough` up to `position`, never
 * down. `countForgotten` adds each count's `persons` to what the store holds for its identity,
 * status and category, from none; `forgottenCounts` resolves to every count held, in no order.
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
  rename(rename: RecipientRename): Promise<void>;
  caughtUp(recipient: RecipientAddress, position: number): Promise<void>;
  summary(): Promise<readonly RecipientSummary[]>;
  countForgotten(counts: readonly ForgottenRecipient[]): Promise<void>;
  forgottenCounts(): Promise<readonly ForgottenRecipient[]>;
  /**
   * Every category disclosed through each implementation, of any person, in order of their
   * address.
   */
  received(): Promise<readonly ReceivedCategories[]>;
  /**
   * The persons disclosed through the implementation, in order of their id, past `after`, at most
   * `limit`.
   */
  personsOf(args: PersonsOfArgs): Promise<readonly string[]>;
}

/**
 * Which persons `personsOf` lists: those disclosed through the implementation whose id comes after
 * `after`, from the first when `null`, at most `limit`.
 */
export interface PersonsOfArgs extends RecipientAddress {
  readonly after: string | null;
  readonly limit: number;
}

export interface DeclaredCategoriesFunction {
  (held: readonly string[], named: readonly string[]): readonly string[];
}

// What a declaration holds once it names `named` too: a category leaves it never, since its
// recipient is presumed to hold what came before it was declared of each.
export const declaredCategories: DeclaredCategoriesFunction = (held, named) => [
  ...new Set([...held, ...named]),
];

export interface DeclaredAfterArgs {
  readonly held: readonly DeclaredRecipient[];
  readonly declared: RecipientPort;
  readonly position: number;
  readonly at: string;
}

export interface DeclaredAfterFunction {
  (args: DeclaredAfterArgs): DeclaredRecipient | null;
}

/**
 * The row declaring a port writes to a store that holds `held`, `null` for none. Only the
 * implementation a port is first declared with may hold data sent before, so it alone is presumed
 * to, through `position`: what one chosen later is sent was recorded from its first call.
 */
export const declaredAfter: DeclaredAfterFunction = ({
  held,
  declared: { port, implementation, categories },
  position,
  at,
}) => {
  const known = held.filter((row) => row.port === port);
  const row = known.find((each) => each.implementation === implementation);
  if (row !== undefined) {
    return { ...row, categories: declaredCategories(row.categories, categories) };
  }
  if (implementation === null && known.length > 0) return null;
  return {
    port,
    implementation,
    categories: declaredCategories([], categories),
    presumedThrough: implementation === null || known.length > 0 ? 0 : position,
    caughtUpThrough: 0,
    declaredAt: at,
  };
};

export interface MergedDeclarationFunction {
  (former: DeclaredRecipient, held: DeclaredRecipient): DeclaredRecipient | null;
}

const behind = ({ caughtUpThrough, presumedThrough }: DeclaredRecipient): boolean =>
  caughtUpThrough < presumedThrough;

// `held` once the declaration renamed to it joins it; `null` while either is still told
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
 * What tells one disclosure from another: the person, the port, the implementation, the recipient's
 * identity, its name, kind and country, the transfer and the category.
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
