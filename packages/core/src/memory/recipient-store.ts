import { codePointOrder } from "../adapter/sql/order.ts";
import {
  type DeclaredRecipient,
  type Disclosure,
  declaredCategories,
  disclosureKey,
  type ForgottenRecipient,
  forgottenKey,
  mergedDeclaration,
  type RecipientStore,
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
    [...recipients.values()].sort((a, b) => codePointOrder(a.port, b.port));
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
        for (const { port, categories } of ports) {
          const held = recipients.get(port);
          recipients.set(
            port,
            held === undefined
              ? {
                  port,
                  categories: declaredCategories([], categories),
                  presumedThrough: position,
                  caughtUpThrough: 0,
                  declaredAt: at,
                }
              : { ...held, categories: declaredCategories(held.categories, categories) },
          );
        }
        return declared();
      },
      declared,
      presumeThrough: async (position) => {
        for (const [port, row] of recipients) {
          if (row.presumedThrough < position) {
            recipients.set(port, { ...row, presumedThrough: position });
          }
        }
      },
      rename: async (from, to) => {
        for (const [key, row] of [...disclosures]) {
          if (row.port !== from) continue;
          disclosures.delete(key);
          const moved = { ...row, port: to };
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
          if (row.port !== from) continue;
          forgotten.delete(key);
          count({ ...row, port: to });
        }
        const former = recipients.get(from);
        if (former === undefined) return;
        const held = recipients.get(to);
        const merged =
          held === undefined ? { ...former, port: to } : mergedDeclaration(former, held);
        if (merged === null) return;
        recipients.delete(from);
        recipients.set(to, merged);
      },
      caughtUp: async (port, position) => {
        const held = recipients.get(port);
        if (held !== undefined && held.caughtUpThrough < position) {
          recipients.set(port, { ...held, caughtUpThrough: position });
        }
      },
      summary: async () => {
        const persons = new Map<string, Set<string>>();
        for (const { port, person } of disclosures.values()) {
          persons.set(port, (persons.get(port) ?? new Set()).add(person));
        }
        return [...persons.entries()]
          .sort(([a], [b]) => codePointOrder(a, b))
          .map(([port, named]) => ({ port, persons: named.size }));
      },
      received: async () => {
        const received = new Map<string, Set<string>>();
        for (const { port, category } of disclosures.values()) {
          received.set(port, (received.get(port) ?? new Set()).add(category));
        }
        return new Map(
          [...received.entries()]
            .sort(([a], [b]) => codePointOrder(a, b))
            .map(([port, categories]) => [port, [...categories].sort(codePointOrder)]),
        );
      },
      countForgotten: async (counts) => {
        for (const counted of counts) count(counted);
      },
      forgottenCounts: async () => [...forgotten.values()],
      personsOf: async ({ port, after, limit }) =>
        [
          ...new Set(
            [...disclosures.values()]
              .filter(
                (row) =>
                  row.port === port && (after === null || codePointOrder(row.person, after) > 0),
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
