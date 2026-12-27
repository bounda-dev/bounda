import type { StorageTransaction } from "../../adapter/adapter.ts";
import type {
  HeldPersonalKey,
  PersonalKeyStore,
} from "../../adapter/storage/personal-key-store.ts";
import { recipientLawsText } from "../../adapter/storage/recipient-laws.ts";
import {
  type RecipientAddress,
  recipientAddress,
  recipientKey,
  type StoredDisclosure,
} from "../../adapter/storage/recipient-store.ts";
import type {
  CountryCode,
  DisclosedPersonRecipient,
  PersonRecipient,
  UndisclosedPersonRecipient,
} from "../../modules/recipient.ts";
import { type Law, saidUnder, statedUnder } from "../laws/law.ts";
import type { PersonalCategories, StoredCategoryName } from "../personal-data/categories.ts";
import type { RecipientStatus } from "../status.ts";
import { presumedOf, presumedOfMany } from "./addressing.ts";
import {
  currentAddress,
  type ImplementationRecipient,
  type RecipientRuntime,
  type RecipientsRuntime,
} from "./build.ts";

export interface RecipientsOfArgs {
  readonly storage: Pick<StorageTransaction, "recipients" | "eventStore"> & {
    readonly personalKeys: Pick<PersonalKeyStore, "list">;
  };
  readonly recipients: RecipientsRuntime;
  readonly categories: PersonalCategories;
  readonly personId: string;
  // The laws to tell each recipient under, among the app's: every one of them when left out.
  readonly laws?: readonly Law[];
}

export interface RecipientsOfFunction {
  (args: RecipientsOfArgs): Promise<readonly PersonRecipient[]>;
}

// A recipient as a disclosure recorded it, in the order a listing gives it.
interface Disclosed
  extends Pick<DisclosedPersonRecipient, "port" | "implementation" | "name" | "country" | "laws"> {}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const identityText = ({ country, laws }: PersonRecipient): string =>
  JSON.stringify([country, recipientLawsText(laws)]);

const STATUS_ORDER: Readonly<Record<PersonRecipient["status"], number>> = {
  disclosed: 0,
  presumed: 1,
  declared: 2,
};

/**
 * The recipients of a person's data, as article 15(1)(c) and the last sentence of article 19 ask:
 * each one recorded as disclosed data of theirs, under the identity it had then; each one first
 * declared after their data already existed, presumed to hold it; and the one each port sends to
 * now, through the implementation chosen, for a category the person has data of and that it
 * received none of yet, which it may receive. Every one with the categories concerned, its country
 * and what each law says of it: for a disclosure, what it was recorded with; otherwise, what the
 * declaration reads now.
 */
export const recipientsOf: RecipientsOfFunction = async ({
  storage,
  recipients,
  categories,
  personId,
  laws = categories.laws,
}) =>
  recipientsFrom({
    recipients,
    categories,
    laws,
    disclosures: await storage.recipients.disclosures(personId),
    // A category the person holds no key of now was never theirs, or was forgotten and its
    // recipients told.
    held: new Set((await storage.personalKeys.list(personId)).map(({ category }) => category)),
    presumed: await presumedOf(storage, personId, currentAddress(recipients)),
  });

export interface RecipientsOfPageArgs {
  readonly storage: Pick<StorageTransaction, "recipients" | "eventStore">;
  readonly recipients: RecipientsRuntime;
  readonly categories: PersonalCategories;
  readonly persons: readonly string[];
  /**
   * The keys of `persons`, by person, as `PersonalKeyStore.listMany` reads them.
   */
  readonly keys: ReadonlyMap<string, readonly Pick<HeldPersonalKey, "category">[]>;
}

export interface RecipientsOfPageFunction {
  (args: RecipientsOfPageArgs): Promise<ReadonlyMap<string, readonly PersonRecipient[]>>;
}

/**
 * `recipientsOf` of each of a page of persons, their disclosures, the declared recipients and what
 * each is presumed to hold read once for the page.
 */
export const recipientsOfPage: RecipientsOfPageFunction = async ({
  storage,
  recipients,
  categories,
  persons,
  keys,
}) => {
  const [disclosures, declared] = await Promise.all([
    storage.recipients.disclosuresOfMany(persons),
    storage.recipients.declared(),
  ]);
  const presumed = await presumedOfMany(storage, persons, declared, currentAddress(recipients));
  const listed = new Map<string, readonly PersonRecipient[]>();
  for (const personId of persons) {
    listed.set(
      personId,
      recipientsFrom({
        recipients,
        categories,
        laws: categories.laws,
        disclosures: disclosures.get(personId) ?? [],
        held: new Set((keys.get(personId) ?? []).map(({ category }) => category)),
        presumed: presumed.get(personId) ?? new Map(),
      }),
    );
  }
  return listed;
};

interface RecipientsFromArgs {
  readonly recipients: RecipientsRuntime;
  readonly categories: PersonalCategories;
  // Two disclosures that differ in what another law says alone are one recipient under these.
  readonly laws: readonly Law[];
  readonly disclosures: readonly StoredDisclosure[];
  // The categories the person holds a key of.
  readonly held: ReadonlySet<string>;
  readonly presumed: ReadonlyMap<string, ReadonlySet<string>>;
}

const recipientsFrom = ({
  recipients,
  categories,
  laws: asked,
  disclosures,
  held,
  presumed,
}: RecipientsFromArgs): readonly PersonRecipient[] => {
  const listed: PersonRecipient[] = [];
  const addressOf = currentAddress(recipients);
  const concerned = (names: Iterable<string>): PersonRecipient["categories"] =>
    [...new Set(names)].sort().map((name) => ({
      name: name as StoredCategoryName,
      laws: statedUnder<"recipientCategory">(asked, (law) =>
        law.recipientCategory(categories.of(name)),
      ),
    }));
  const declared = ({ port, implementation }: RecipientAddress): boolean =>
    recipients.byPort[port]?.implementations.has(implementation) === true;
  const undisclosed = (
    {
      port,
      implementation,
      name,
      country,
      laws,
    }: { readonly port: string } & ImplementationRecipient,
    status: UndisclosedPersonRecipient["status"],
    names: Iterable<string>,
  ): UndisclosedPersonRecipient => ({
    port,
    implementation,
    name,
    country,
    laws: saidUnder(laws, asked),
    status,
    categories: concerned(names),
    firstDisclosedAt: null,
    lastDisclosedAt: null,
    declared: declared({ port, implementation }),
  });
  // What went through one implementation says nothing of what another may receive.
  const covered = new Map<string, Set<string>>();
  const cover = (address: RecipientAddress, names: Iterable<string>): void => {
    const key = recipientKey(address);
    covered.set(key, new Set([...(covered.get(key) ?? []), ...names]));
  };
  const disclosed = new Map<
    string,
    { identity: Disclosed; names: Set<string>; first: string; last: string }
  >();
  for (const row of disclosures) {
    const { port, implementation } = addressOf(row);
    const laws = saidUnder(row.laws, asked);
    const key = JSON.stringify([
      port,
      implementation,
      row.recipient,
      row.country,
      recipientLawsText(laws),
    ]);
    const held = disclosed.get(key);
    if (held === undefined) {
      disclosed.set(key, {
        identity: {
          port,
          implementation,
          name: row.recipient,
          country: row.country as CountryCode,
          laws,
        },
        names: new Set([row.category]),
        first: row.firstAt,
        last: row.lastAt,
      });
    } else {
      held.names.add(row.category);
      if (row.firstAt < held.first) held.first = row.firstAt;
      if (row.lastAt > held.last) held.last = row.lastAt;
    }
    cover({ port, implementation }, [row.category]);
  }
  for (const { identity, names, first, last } of disclosed.values()) {
    listed.push({
      ...identity,
      status: "disclosed",
      categories: concerned(names),
      firstDisclosedAt: first,
      lastDisclosedAt: last,
      declared: declared(identity),
    });
  }
  for (const [key, names] of presumed) {
    const { port, implementation } = recipientAddress(key);
    const recipient = recipients.byPort[port]?.implementations.get(implementation) ?? null;
    if (recipient === null) continue;
    const identity = { port, ...recipient };
    const left = [...names].filter((name) => held.has(name) && !covered.get(key)?.has(name));
    if (left.length === 0) continue;
    listed.push(undisclosed(identity, "presumed", left));
    cover(identity, left);
  }
  for (const { port, recipient, categories: sent } of recipients.all) {
    if (recipient === null) continue;
    const identity = { port, ...recipient };
    const left = sent.filter(
      (name) => held.has(name) && !covered.get(recipientKey(identity))?.has(name),
    );
    if (left.length === 0) continue;
    listed.push(undisclosed(identity, "declared", left));
  }
  return listed.sort(
    (a, b) =>
      byText(a.port, b.port) ||
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      byText(a.name, b.name) ||
      byText(a.firstDisclosedAt ?? "", b.firstDisclosedAt ?? "") ||
      byText(identityText(a), identityText(b)),
  );
};

export interface RecipientStatusesArgs {
  readonly storage: Pick<StorageTransaction, "recipients" | "deadLetterStore">;
  readonly recipients: RecipientsRuntime;
  // The laws the tenant is under, which each recipient is told of under.
  readonly laws: readonly Law[];
}

export interface RecipientStatusesFunction {
  (args: RecipientStatusesArgs): Promise<readonly RecipientStatus[]>;
}

/**
 * Every implementation of the app's ports that send personal data, and every other one the store
 * recorded a disclosure through or a declaration of, as `status` reports them.
 */
export const recipientStatuses: RecipientStatusesFunction = async ({
  storage,
  recipients,
  laws,
}) => {
  // Under its address now: the store joins a former one's declaration to its successor's later.
  const addressOf = currentAddress(recipients);
  const declared = (await storage.recipients.declared()).flatMap(
    ({ port, implementation, caughtUpThrough, presumedThrough }) =>
      implementation === null
        ? []
        : [
            {
              key: recipientKey(addressOf({ port, implementation })),
              behind: caughtUpThrough < presumedThrough,
            },
          ],
  );
  const persons = new Map(
    (await storage.recipients.summary()).map((held) => [recipientKey(held), held.persons]),
  );
  const keys = new Set([
    ...recipients.all.flatMap(({ port, implementations }) =>
      [...implementations.keys()].map((implementation) => recipientKey({ port, implementation })),
    ),
    ...declared.map(({ key }) => key),
    ...persons.keys(),
  ]);
  return Promise.all(
    [...keys].sort(byText).map(async (key): Promise<RecipientStatus> => {
      const { port, implementation } = recipientAddress(key);
      const sending = recipients.all.find((each) => each.port === port);
      const recipient = sending?.implementations.get(implementation);
      return {
        port,
        implementation,
        declared:
          sending === undefined || recipient === undefined
            ? null
            : {
                chosen: sending.chosen === implementation,
                recipient: recipient === null ? null : identityOf(recipient, laws),
                categories: sending.categories,
              },
        persons: persons.get(key) ?? 0,
        catchingUp: declared.some((row) => row.key === key && row.behind),
        failedNotices: (
          await Promise.all(
            namesOf(sending, { port, implementation }).map((handler) =>
              storage.deadLetterStore.count({ kind: "recipient", handler, status: "failed" }),
            ),
          )
        ).reduce((sum, count) => sum + count, 0),
      };
    }),
  );
};

const identityOf = (
  { name, country, laws }: ImplementationRecipient,
  told: readonly Law[],
): NonNullable<NonNullable<RecipientStatus["declared"]>["recipient"]> => ({
  name,
  country,
  laws: saidUnder(laws, told),
});

// Every name a notice to the recipient may be filed under: one of an event that named a former
// address is filed under that one.
const namesOf = (
  sending: RecipientRuntime | undefined,
  { port, implementation }: RecipientAddress,
): readonly string[] =>
  [port, ...(sending?.formerly ?? [])].flatMap((name) =>
    [
      implementation,
      ...[...(sending?.formerImplementations ?? [])]
        .filter(([, current]) => current === implementation)
        .map(([former]) => former),
    ].map((file) => recipientKey({ port: name, implementation: file })),
  );
