import { codePointOrder } from "../adapter/sql/order.ts";
import {
  afterRename,
  type DeclaredRecipient,
  type Disclosure,
  declaredAfter,
  disclosureKey,
  type ForgottenRecipient,
  forgottenKey,
  mergedDeclaration,
  type ReceivedCategories,
  type RecipientAddress,
  type RecipientStore,
  recipientKey,
  renames,
  type StoredDisclosure,
} from "../adapter/storage/recipient-store.ts";
import { transferText } from "../adapter/storage/recipient-transfer.ts";

export interface KeptRecipientStore {
  readonly store: RecipientStore;
  /**
   * Remembers every row as it is now, and resolves to what puts them back.
   */
  snapshot(): () => void;
  disclosureRows(): readonly Readonly<Record<string, unknown>>[];
  recipientRows(): readonly Readonly<Record<string, unknown>>[];
  forgottenRows(): readonly Readonly<Record<string, unknown>>[];
}

export interface CreateKeptRecipientStoreFunction {
  (): KeptRecipientStore;
}

const byDisclosure = (a: StoredDisclosure, b: StoredDisclosure): number =>
  codePointOrder(a.port, b.port) ||
  codePointOrder(a.implementation, b.implementation) ||
  codePointOrder(a.recipient, b.recipient) ||
  codePointOrder(a.category, b.category) ||
  codePointOrder(a.firstAt, b.firstAt) ||
  codePointOrder(a.kind, b.kind) ||
  codePointOrder(a.country, b.country) ||
  // No transfer reads `null`, before any transfer's text, as SQL's `''` does.
  codePointOrder(String(transferText(a.transfer)), String(transferText(b.transfer)));

const byAddress = (a: RecipientAddress, b: RecipientAddress): number =>
  codePointOrder(a.port, b.port) || codePointOrder(a.implementation, b.implementation);

// A declaration's key, `''` for no implementation as SQL keeps it.
const declarationKey = ({
  port,
  implementation,
}: Pick<DeclaredRecipient, "port" | "implementation">): string =>
  recipientKey({ port, implementation: implementation ?? "" });

export const createKeptRecipientStore: CreateKeptRecipientStoreFunction = () => {
  let disclosures = new Map<string, StoredDisclosure>();
  let recipients = new Map<string, DeclaredRecipient>();
  let forgotten = new Map<string, ForgottenRecipient>();
  const count = (counted: ForgottenRecipient): void => {
    const key = forgottenKey(counted);
    const held = forgotten.get(key);
    forgotten.set(
      key,
      held === undefined ? counted : { ...held, persons: held.persons + counted.persons },
    );
  };
  const declared = async (): Promise<readonly DeclaredRecipient[]> =>
    [...recipients.values()].sort(
      (a, b) =>
        codePointOrder(a.port, b.port) ||
        codePointOrder(a.implementation ?? "", b.implementation ?? ""),
    );
  return {
    store: {
      disclose: async (rows, at) => {
        const added: Disclosure[] = [];
        for (const row of rows) {
          const key = disclosureKey(row);
          const held = disclosures.get(key);
          if (held === undefined) {
            disclosures.set(key, { ...row, firstAt: at, lastAt: at });
            added.push(row);
          } else if (held.lastAt < at) {
            disclosures.set(key, { ...held, lastAt: at });
          }
        }
        return added;
      },
      disclosures: async (person) =>
        [...disclosures.values()].filter((row) => row.person === person).sort(byDisclosure),
      disclosuresOfMany: async (persons) =>
        new Map(
          [...new Set(persons)].flatMap((person) => {
            const rows = [...disclosures.values()]
              .filter((row) => row.person === person)
              .sort(byDisclosure);
            return rows.length === 0 ? [] : [[person, rows] as const];
          }),
        ),
      forget: async (person, categories) => {
        for (const [key, row] of disclosures) {
          if (row.person === person && (categories === null || categories.includes(row.category))) {
            disclosures.delete(key);
          }
        }
      },
      declare: async (ports, position, at) => {
        const held = await declared();
        for (const port of ports) {
          const row = declaredAfter({ held, declared: port, position, at });
          if (row !== null) recipients.set(declarationKey(row), row);
        }
        return declared();
      },
      declared,
      presumeThrough: async (position) => {
        for (const [key, row] of recipients) {
          if (row.implementation !== null && row.presumedThrough < position) {
            recipients.set(key, { ...row, presumedThrough: position });
          }
        }
      },
      rename: async (rename) => {
        for (const [key, row] of [...disclosures]) {
          if (!renames(rename, row)) continue;
          disclosures.delete(key);
          const moved = afterRename(rename, row);
          const held = disclosures.get(disclosureKey(moved));
          disclosures.set(
            disclosureKey(moved),
            held === undefined
              ? moved
              : {
                  ...held,
                  firstAt: (row.firstAt < held.firstAt ? row : held).firstAt,
                  lastAt: (row.lastAt > held.lastAt ? row : held).lastAt,
                },
          );
        }
        for (const [key, row] of [...forgotten]) {
          if (!renames(rename, row)) continue;
          forgotten.delete(key);
          count(afterRename(rename, row));
        }
        for (const [key, former] of [...recipients]) {
          if (!renames(rename, former)) continue;
          const moved = afterRename(rename, former);
          const held = recipients.get(declarationKey(moved));
          const merged = held === undefined ? moved : mergedDeclaration(former, held);
          if (merged === null) continue;
          recipients.delete(key);
          recipients.set(declarationKey(moved), merged);
        }
      },
      caughtUp: async (recipient, position) => {
        const key = declarationKey(recipient);
        const held = recipients.get(key);
        if (held !== undefined && held.caughtUpThrough < position) {
          recipients.set(key, { ...held, caughtUpThrough: position });
        }
      },
      summary: async () => {
        const persons = new Map<string, RecipientAddress & { readonly named: Set<string> }>();
        for (const { port, implementation, person } of disclosures.values()) {
          const key = recipientKey({ port, implementation });
          const held = persons.get(key) ?? { port, implementation, named: new Set<string>() };
          held.named.add(person);
          persons.set(key, held);
        }
        return [...persons.values()].sort(byAddress).map(({ port, implementation, named }) => ({
          port,
          implementation,
          persons: named.size,
        }));
      },
      received: async () => {
        const received = new Map<string, ReceivedCategories>();
        for (const { port, implementation, category } of disclosures.values()) {
          const key = recipientKey({ port, implementation });
          const categories = new Set([...(received.get(key)?.categories ?? []), category]);
          received.set(key, {
            port,
            implementation,
            categories: [...categories].sort(codePointOrder),
          });
        }
        return [...received.values()].sort(byAddress);
      },
      countForgotten: async (counts) => {
        for (const counted of counts) count(counted);
      },
      forgottenCounts: async () => [...forgotten.values()],
      personsOf: async ({ port, implementation, after, limit }) =>
        [
          ...new Set(
            [...disclosures.values()]
              .filter(
                (row) =>
                  row.port === port &&
                  row.implementation === implementation &&
                  (after === null || codePointOrder(row.person, after) > 0),
              )
              .map(({ person }) => person),
          ),
        ]
          .sort(codePointOrder)
          .slice(0, limit),
    },
    snapshot: () => {
      const kept = {
        disclosures: new Map(disclosures),
        recipients: new Map(recipients),
        forgotten: new Map(forgotten),
      };
      return () => {
        disclosures = kept.disclosures;
        recipients = kept.recipients;
        forgotten = kept.forgotten;
      };
    },
    disclosureRows: () =>
      [...disclosures.values()].map((row) => ({
        person: row.person,
        port: row.port,
        implementation: row.implementation,
        recipient: row.recipient,
        kind: row.kind,
        country: row.country,
        category: row.category,
        first_at: row.firstAt,
        last_at: row.lastAt,
        transfer: transferText(row.transfer) ?? "",
      })),
    recipientRows: () =>
      [...recipients.values()].map((row) => ({
        port: row.port,
        implementation: row.implementation ?? "",
        categories: JSON.stringify(row.categories),
        presumed_through: row.presumedThrough,
        caught_up_through: row.caughtUpThrough,
        declared_at: row.declaredAt,
      })),
    forgottenRows: () =>
      [...forgotten.values()].map((row) => ({
        port: row.port,
        implementation: row.implementation,
        recipient: row.recipient,
        kind: row.kind,
        country: row.country,
        status: row.status,
        category: row.category ?? "",
        persons: row.persons,
        transfer: transferText(row.transfer) ?? "",
      })),
  };
};
