import { recipientLawsText } from "../../adapter/storage/recipient-laws.ts";
import type { ForgottenRecipient } from "../../adapter/storage/recipient-store.ts";
import type {
  CountryCode,
  DisclosedPersonRecipient,
  PersonRecipient,
} from "../../modules/recipient.ts";
import { saidUnder, statedUnder } from "../laws/law.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import type { PersonalCategories, StoredCategoryName } from "./categories.ts";
import type { TenantExportForgottenRecipient, TenantExportRecipient } from "./tenant-export.ts";

// The recipients the `person` parts list, summed as each page of them is built: it holds one entry
// per identity and status, however many persons there are.
export interface RecipientTally {
  // Those one person is listed with, as their part lists them.
  add(listed: readonly PersonRecipient[]): void;
  recipients(): readonly TenantExportRecipient[];
}

export interface TallyRecipientsArgs {
  readonly recipients: Pick<RecipientsRuntime, "all">;
  readonly categories: Pick<PersonalCategories, "of" | "laws">;
}

export interface TallyRecipientsFunction {
  (args: TallyRecipientsArgs): RecipientTally;
}

type Identity = Pick<
  DisclosedPersonRecipient,
  "port" | "implementation" | "name" | "country" | "laws"
>;

type Told = PersonRecipient["categories"][number]["laws"];

interface Tallied {
  readonly recipient: PersonRecipient;
  readonly categories: Map<string, Told>;
  persons: number;
  first: string | null;
  last: string | null;
}

const identityOf = ({ port, implementation, name, country, laws }: Identity): string =>
  JSON.stringify([port, implementation, name, country, recipientLawsText(laws)]);

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const STATUS_ORDER: Readonly<Record<PersonRecipient["status"], number>> = {
  disclosed: 0,
  presumed: 1,
  declared: 2,
};

// The entries of one key share a status, and only a disclosed one has times, so `a` and `b` are
// both timestamps or both `null`.
const earlier = (a: string | null, b: string | null): string | null =>
  (b as string) < (a as string) ? b : a;

const later = (a: string | null, b: string | null): string | null =>
  (b as string) > (a as string) ? b : a;

export const tallyRecipients: TallyRecipientsFunction = ({ recipients, categories }) => {
  const tallied = new Map<string, Tallied>();
  return {
    add: (listed) => {
      for (const recipient of listed) {
        const key = JSON.stringify([identityOf(recipient), recipient.status]);
        const held = tallied.get(key);
        if (held === undefined) {
          tallied.set(key, {
            recipient,
            categories: new Map(recipient.categories.map(({ name, laws }) => [name, laws])),
            persons: 1,
            first: recipient.firstDisclosedAt,
            last: recipient.lastDisclosedAt,
          });
          continue;
        }
        for (const { name, laws } of recipient.categories) held.categories.set(name, laws);
        held.persons += 1;
        held.first = earlier(held.first, recipient.firstDisclosedAt);
        held.last = later(held.last, recipient.lastDisclosedAt);
      }
    },
    recipients: () => {
      const listed = [...tallied.values()].map(
        ({ recipient, categories: named, persons, first, last }) =>
          ({
            ...recipient,
            categories: [...named.keys()].sort(byText).map((name) => ({
              name: name as StoredCategoryName,
              laws: named.get(name) as Told,
            })),
            firstDisclosedAt: first,
            lastDisclosedAt: last,
            persons,
          }) as TenantExportRecipient,
      );
      const identities = new Set(listed.map(identityOf));
      for (const declared of recipients.all) {
        if (declared.recipient === null) continue;
        const recipient = {
          port: declared.port,
          ...declared.recipient,
          laws: saidUnder(declared.recipient.laws, categories.laws),
        };
        if (identities.has(identityOf(recipient))) continue;
        listed.push({
          ...recipient,
          status: "declared",
          categories: [...declared.categories].sort(byText).map((name) => ({
            name: name as StoredCategoryName,
            laws: statedUnder<"recipientCategory">(categories.laws, (law) =>
              law.recipientCategory(categories.of(name)),
            ),
          })),
          firstDisclosedAt: null,
          lastDisclosedAt: null,
          declared: true,
          persons: 0,
        });
      }
      // As `recipientsOf` lists a person's: a recipient's transfers from the earliest.
      return listed.sort(
        (a, b) =>
          byText(a.port, b.port) ||
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          byText(a.name, b.name) ||
          byText(a.firstDisclosedAt ?? "", b.firstDisclosedAt ?? "") ||
          byText(identityOf(a), identityOf(b)),
      );
    },
  };
};

export interface ForgottenRecipientsArgs {
  readonly recipients: Pick<RecipientsRuntime, "byPort">;
  readonly categories: Pick<PersonalCategories, "of" | "laws">;
  // As `RecipientStore.forgottenCounts` resolves them.
  readonly counted: readonly ForgottenRecipient[];
}

export interface ForgottenRecipientsFunction {
  (args: ForgottenRecipientsArgs): readonly TenantExportForgottenRecipient[];
}

interface Summed {
  readonly recipient: Omit<TenantExportForgottenRecipient, "persons" | "categories">;
  persons: number;
  readonly categories: Map<string, number>;
}

/**
 * The counts the store holds of forgotten persons, one entry per identity and status, under the
 * address each has now, in the order of the `recipient` parts.
 */
export const forgottenRecipients: ForgottenRecipientsFunction = ({
  recipients,
  categories,
  counted,
}) => {
  const addressOf = currentAddress(recipients);
  const summed = new Map<string, Summed>();
  for (const row of counted) {
    const { port, implementation } = addressOf(row);
    const recipient: Summed["recipient"] = {
      port,
      implementation,
      name: row.recipient,
      country: row.country as CountryCode,
      // What a law the tenant left said then is kept, and told no more: two that differ in it are one.
      laws: saidUnder(row.laws, categories.laws),
      status: row.status,
      declared: recipients.byPort[port]?.implementations.has(implementation) === true,
    };
    const key = JSON.stringify([identityOf(recipient), row.status]);
    const held = summed.get(key) ?? { recipient, persons: 0, categories: new Map() };
    summed.set(key, held);
    if (row.category === null) held.persons += row.persons;
    else held.categories.set(row.category, (held.categories.get(row.category) ?? 0) + row.persons);
  }
  return [...summed.values()]
    .map(({ recipient, persons, categories: named }) => ({
      ...recipient,
      persons,
      categories: [...named.keys()].sort(byText).map((name) => ({
        name: name as StoredCategoryName,
        laws: statedUnder<"recipientCategory">(categories.laws, (law) =>
          law.recipientCategory(categories.of(name)),
        ),
        persons: named.get(name) as number,
      })),
    }))
    .sort(
      (a, b) =>
        byText(a.port, b.port) ||
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        byText(a.name, b.name) ||
        byText(identityOf(a), identityOf(b)),
    );
};
