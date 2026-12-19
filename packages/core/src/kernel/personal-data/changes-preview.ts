import type { Storage } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type { StoredPerson, StoredRestriction } from "../../adapter/storage/person-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type HeldPersonalKey,
} from "../../adapter/storage/personal-key-store.ts";
import { recipientAddress, recipientKey } from "../../adapter/storage/recipient-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { presumedOfMany } from "../recipients/addressing.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import {
  type DeclarationAcceptance,
  declaredKeeping,
  type Keeping,
  keepingOf,
  type PersonalDataChange,
} from "./accepted-declaration.ts";
import type { PersonalCategories } from "./categories.ts";
import { mergedIds } from "./merged-ids.ts";
import { covers } from "./refusal.ts";

/**
 * A change that waits, with what accepting it would have the worker destroy in its next passes.
 * What it destroys later, as the retention of others ends or they are forgotten, is not counted.
 */
export interface PersonalDataChangePreview extends PersonalDataChange {
  /**
   * How many persons the worker would forget the category of. For `default`, whose retention is
   * `runtime.personalData.retention`, those it would forget as a whole.
   */
  readonly persons: number;
  /**
   * How many more it would once the restriction that holds it is lifted: one that covers the
   * category, or for `default` any of the person's.
   */
  readonly restricted: number;
  /**
   * The recipients it would tell of the erasure of those `persons`, by port and implementation,
   * with how many each is told of. Empty when no one received their data.
   */
  readonly recipients: readonly {
    readonly port: string;
    readonly implementation: string;
    readonly persons: number;
  }[];
}

export interface PersonalDataChangesPreview {
  /**
   * What waits for `acceptPersonalDataChanges`, as `personalDataChanges` lists it.
   */
  readonly changes: readonly PersonalDataChangePreview[];
  /**
   * How many events the worker has yet to read for when each person was last active: the counts by
   * retention are exact at `0`. `0` too when nothing waits.
   */
  readonly behind: number;
}

export interface PreviewChangesArgs {
  readonly storage: Pick<
    Storage,
    "acceptedDeclaration" | "persons" | "personalKeys" | "recipients" | "eventStore"
  >;
  readonly acceptance: Pick<DeclarationAcceptance, "changes">;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly clock: Pick<Clock, "now">;
  /**
   * How far the record of each person's last activity is behind the stream.
   */
  readonly behind: () => Promise<number>;
  readonly batchSize: number;
}

export interface PreviewChangesFunction {
  (args: PreviewChangesArgs): Promise<PersonalDataChangesPreview>;
}

interface Forgets {
  readonly of: readonly string[];
  // Whether the app's retention does, the person as a whole.
  readonly whole: boolean;
}

interface Tally {
  persons: number;
  restricted: number;
  // By the `recipientKey` of each recipient.
  readonly told: Map<string, number>;
}

/**
 * Compares, for each person, what the database keeps of them now with what the declaration alone
 * would, as the retention's sweep decides both. Reads every person a page at a time, writing
 * nothing.
 */
export const previewChanges: PreviewChangesFunction = async ({
  storage,
  acceptance,
  categories,
  recipients,
  clock,
  behind,
  batchSize,
}) => {
  const waiting = await acceptance.changes();
  if (waiting.length === 0) return { changes: [], behind: 0 };
  // Before the persons, so a worker that catches up meanwhile never has stale counts pass for exact.
  const unread = await behind();
  const now = clock.now().getTime();
  const inForce = await keepingOf(storage, categories);
  const declared = declaredKeeping(categories);
  const ended = (keeping: Keeping, category: string, lastActiveAt: string | null): boolean =>
    lastActiveAt !== null && keeping.endOf(category, Date.parse(lastActiveAt)) <= now;
  const ends = (category: string, lastActiveAt: string | null): boolean =>
    ended(declared, category, lastActiveAt) && !ended(inForce, category, lastActiveAt);

  // What the worker would forget of the person for one change, `null` for nothing. Fields moved take
  // what happened to their values with them, so each key they leave is judged by the rules of the
  // category they go to.
  const forgetsFor = (
    { category: changed, moved }: PersonalDataChange,
    row: StoredPerson | null,
    keys: readonly HeldPersonalKey[],
  ): Forgets | null => {
    if (moved !== null) {
      const going = keys.filter(
        ({ category, retainedSince, lastActiveAt }) =>
          category === moved.from &&
          (ended(declared, changed, lastActiveAt) ||
            (retainedSince !== null && !declared.keeps(changed, "requested"))),
      );
      if (going.length === 0) return null;
      // What was kept goes on its own, whatever the app's retention does with the rest.
      const alone = going.every(({ retainedSince }) => retainedSince === null);
      return { of: [changed], whole: changed === DEFAULT_PERSONAL_CATEGORY && alone };
    }
    if (
      changed === DEFAULT_PERSONAL_CATEGORY &&
      row !== null &&
      row.forgottenAt === null &&
      ends(changed, row.lastActiveAt)
    ) {
      const kept = keys.filter(
        ({ category, lastActiveAt }) =>
          declared.keeps(category, "retention") && !ended(declared, category, lastActiveAt),
      );
      const of = categories.all
        .map(({ name }) => name)
        .filter((name) => !kept.some(({ category }) => category === name));
      return { of, whole: true };
    }
    const goes = keys.some(
      ({ category, retainedSince, lastActiveAt }) =>
        category === changed &&
        ((category !== DEFAULT_PERSONAL_CATEGORY && ends(category, lastActiveAt)) ||
          (retainedSince !== null &&
            inForce.keeps(category, "requested") &&
            !declared.keeps(category, "requested"))),
    );
    return goes ? { of: [changed], whole: false } : null;
  };

  // Any restriction holds the app's retention, which forgets the person as a whole; a category's is
  // held only by one that covers it.
  const isHeld = (
    { category }: PersonalDataChange,
    { whole }: Forgets,
    restrictions: readonly StoredRestriction[],
  ): boolean => (whole ? restrictions.length > 0 : covers(restrictions, category));

  const tallies = waiting.map((change): readonly [PersonalDataChange, Tally] => [
    change,
    { persons: 0, restricted: 0, told: new Map() },
  ]);
  const declaredRecipients = await storage.recipients.declared();
  const addressOf = currentAddress(recipients);
  const rows = new Map<string, StoredPerson>();
  const pages = mergedIds(
    [
      async (after) => {
        const page = await storage.persons.scan({ after, limit: batchSize });
        for (const row of page) rows.set(row.person, row);
        return page.map(({ person }) => person);
      },
      (after) => storage.personalKeys.persons({ after, limit: batchSize }),
    ],
    batchSize,
  );
  for await (const page of pages) {
    const keys = await storage.personalKeys.listMany(page);
    const forgotten: {
      readonly person: string;
      readonly tally: Tally;
      readonly of: readonly string[];
    }[] = [];
    for (const person of page) {
      // A row is read before its person comes out of the merge.
      const row = rows.get(person) ?? null;
      rows.delete(person);
      const restrictions =
        (row?.restrictedSince ?? null) === null ? [] : await storage.persons.restrictions(person);
      for (const [change, tally] of tallies) {
        const forgets = forgetsFor(change, row, keys.get(person) ?? []);
        if (forgets === null) continue;
        if (isHeld(change, forgets, restrictions)) {
          tally.restricted += 1;
          continue;
        }
        tally.persons += 1;
        forgotten.push({ person, tally, of: forgets.of });
      }
    }
    if (forgotten.length === 0) continue;
    const persons = [...new Set(forgotten.map(({ person }) => person))];
    const [disclosures, presumed] = await Promise.all([
      storage.recipients.disclosuresOfMany(persons),
      presumedOfMany(storage, persons, declaredRecipients, addressOf),
    ]);
    for (const { person, tally, of } of forgotten) {
      const told = new Set([
        ...(disclosures.get(person) ?? [])
          .filter(({ category }) => of.includes(category))
          .map((disclosure) => recipientKey(addressOf(disclosure))),
        ...[...(presumed.get(person) ?? [])]
          .filter(([, held]) => of.some((category) => held.has(category)))
          .map(([key]) => key),
      ]);
      for (const key of told) tally.told.set(key, (tally.told.get(key) ?? 0) + 1);
    }
  }
  return {
    changes: tallies.map(([change, { persons, restricted, told }]) => {
      return {
        ...change,
        persons,
        restricted,
        recipients: [...told]
          .sort(([one], [other]) => codePointOrder(one, other))
          .map(([key, count]) => ({ ...recipientAddress(key), persons: count })),
      };
    }),
    behind: unread,
  };
};
