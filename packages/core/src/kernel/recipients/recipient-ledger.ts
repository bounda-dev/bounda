import { codePointOrder } from "../../adapter/sql/order.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import {
  afterRename,
  type DeclaredRecipient,
  declaredCategories,
  type RecipientRename,
} from "../../adapter/storage/recipient-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import type { FormerDeclarationLedgersFunction } from "../personal-data/declaration-ledger.ts";
import { spelled, spelledIn } from "../personal-data/mark-text.ts";
import { digest } from "../read-model/fingerprint.ts";
import { isPresumed } from "./addressing.ts";
import { declarationKey } from "./pending.ts";

/**
 * A recipient a database declared, as the forget ledger keeps it: names of the code alone.
 */
export interface KnownRecipient {
  readonly port: string;
  // `null` for that its port was first declared with one nothing leaves the app through.
  readonly implementation: string | null;
  readonly categories: readonly string[];
  // Whether it is presumed to hold what its port sent before it was declared.
  readonly presumed: boolean;
}

// What a forget ledger holds of the recipients a database declared, in marks, whose values are
// numbers. Each change is kept whole, spelled out under a digest of itself, so two instances that
// write at once never mix theirs. `LISTS` takes its time once the rest is there: one the ledger
// took part of reads as never written.
const LISTS = "personal-data:recipients";
// The digest of the list written then: two when two instances wrote at once.
const listAt = (at: number): string => `${LISTS}:${at}`;
// The time of the latest list its writer had read, of whichever store: it holds what that one did.
const readAt = (at: number): string => `${LISTS}:${at}:read`;
// How many marks spell the list, then each.
const lengthOf = (list: number): string => `${LISTS}:list:${list}`;
const partOf = (list: number, nth: number): string => `${LISTS}:list:${list}:${nth}`;

interface JoinedFunction {
  (recipients: readonly KnownRecipient[]): readonly KnownRecipient[];
}

// Each once, with whatever any says of it, in one order whatever theirs.
const joined: JoinedFunction = (recipients) => {
  const known = new Map<string, KnownRecipient>();
  for (const each of recipients) {
    const held = known.get(declarationKey(each));
    known.set(declarationKey(each), {
      port: each.port,
      implementation: each.implementation,
      categories: [...declaredCategories(held?.categories ?? [], each.categories)].sort(
        codePointOrder,
      ),
      presumed: each.presumed || held?.presumed === true,
    });
  }
  return [...known.entries()]
    .sort(([one], [other]) => codePointOrder(one, other))
    .map(([, each]) => each);
};

// Whether its port was first declared with it on a database that held nothing yet, which presumes
// none: a copy that holds something, and not the declaration, does.
const firstBeforeAnyEvent = (
  { port, implementation, declaredAt }: DeclaredRecipient,
  declared: readonly DeclaredRecipient[],
): boolean =>
  implementation !== null &&
  declared.every(
    (row) =>
      row.port !== port ||
      row.implementation === implementation ||
      (!isPresumed(row) && row.implementation !== null && row.declaredAt > declaredAt),
  );

const renamed = (
  known: readonly KnownRecipient[],
  renames: readonly RecipientRename[],
): readonly KnownRecipient[] =>
  joined(known.map((each) => renames.reduce((held, rename) => afterRename(rename, held), each)));

export interface KnownFromFunction {
  (
    declared: readonly DeclaredRecipient[],
    renames: readonly RecipientRename[],
  ): readonly KnownRecipient[];
}

// What a database declares, as the ledger keeps it: by the names its recipients have after
// `renames`, those renamed to one already there as one with it, though the database joins them later.
export const knownFrom: KnownFromFunction = (declared, renames) =>
  renamed(
    declared.map((row) => ({
      port: row.port,
      implementation: row.implementation,
      categories: row.categories,
      presumed: isPresumed(row) || firstBeforeAnyEvent(row, declared),
    })),
    renames,
  );

export interface LostRecipientsFunction {
  (known: readonly KnownRecipient[], held: readonly KnownRecipient[]): readonly KnownRecipient[];
}

// Those a database that declares `held` does not hold, or not with every category, as a copy from
// before does not.
export const lostRecipients: LostRecipientsFunction = (known, held) => {
  const holding = new Map(held.map((each) => [declarationKey(each), new Set(each.categories)]));
  return known.filter((each) => {
    const categories = holding.get(declarationKey(each));
    return categories === undefined || each.categories.some((name) => !categories.has(name));
  });
};

const textOf = (known: readonly KnownRecipient[]): string =>
  JSON.stringify(
    known.map(({ port, implementation, categories, presumed }) => [
      port,
      implementation,
      categories,
      presumed ? 1 : 0,
    ]),
  );

const knownIn = (text: string): readonly KnownRecipient[] =>
  (JSON.parse(text) as [string, string | null, string[], number][]).map(
    ([port, implementation, categories, presumed]) => ({
      port,
      implementation,
      categories,
      presumed: presumed === 1,
    }),
  );

const numberOf = (text: string): number => Number.parseInt(digest(text).slice(0, 12), 16);

type MarkStore = Pick<ForgetLedger, "readMark" | "raiseMark">;

// When each list was written, the latest first.
const timesIn = async (store: MarkStore): Promise<readonly number[]> => [
  ...new Set((await store.readMark(LISTS)).map(({ value }) => value)),
];

const markIn = async (store: MarkStore, name: string): Promise<number> => {
  const [mark] = await store.readMark(name);
  if (mark === undefined) throw new Error(`The forget ledger lost the mark ${name}`);
  return mark.value;
};

const listIn = async (store: MarkStore, list: number): Promise<readonly KnownRecipient[]> => {
  const parts = Array.from({ length: await markIn(store, lengthOf(list)) }, (_, nth) =>
    markIn(store, partOf(list, nth)),
  );
  return knownIn(spelledIn(await Promise.all(parts)));
};

// The digests of the lists written then.
const digestsAt = async (store: MarkStore, at: number): Promise<readonly number[]> => {
  const lists = new Set((await store.readMark(listAt(at))).map(({ value }) => value));
  if (lists.size === 0) throw new Error(`The forget ledger lost the mark ${listAt(at)}`);
  return [...lists];
};

export interface RecipientLedger {
  /**
   * The recipients the ledger holds, each by its name now: read whole only when they are others than
   * those of `declared`. Rejects with `ForgetLedgerUnavailableError` when it cannot be read.
   */
  known(declared?: readonly DeclaredRecipient[]): Promise<readonly KnownRecipient[]>;
  /**
   * Adds what the database declares to what the ledger in force holds, unless it says as much
   * already.
   */
  record(declared: readonly DeclaredRecipient[]): Promise<void>;
}

export interface CreateRecipientLedgerArgs {
  readonly ledger: MarkStore;
  /**
   * The stores the ledger was kept in before.
   */
  readonly formers?: FormerDeclarationLedgersFunction | undefined;
  /**
   * Those a start makes in its database.
   */
  readonly renames: readonly RecipientRename[];
  readonly clock: Clock;
}

export interface CreateRecipientLedgerFunction {
  (args: CreateRecipientLedgerArgs): RecipientLedger;
}

interface LatestList {
  readonly store: MarkStore;
  readonly at: number;
}

export const createRecipientLedger: CreateRecipientLedgerFunction = ({
  ledger,
  formers,
  renames,
  clock,
}) => {
  // Those read or written, by digest: a list never changes.
  const read = new Map<number, readonly KnownRecipient[]>();
  const listOf = async (store: MarkStore, list: number): Promise<readonly KnownRecipient[]> => {
    const known = read.get(list) ?? (await listIn(store, list));
    read.set(list, known);
    return known;
  };
  // The latest list each store holds, the latest of all first. A store it was kept in before that is
  // down is not waited for once the one in force holds one.
  const latest = async (): Promise<readonly LatestList[]> => {
    const [own = 0] = await timesIn(ledger);
    const found: LatestList[] = own === 0 ? [] : [{ store: ledger, at: own }];
    try {
      const opened = (await formers?.()) ?? { ledgers: [], failure: null };
      for (const { ledger: store } of opened.ledgers) {
        const [at = 0] = await timesIn(store);
        if (at > 0) found.push({ store, at });
      }
      if (opened.failure !== null) throw opened.failure.error;
    } catch (error) {
      if (own === 0) throw error;
    }
    found.sort((one, other) => other.at - one.at);
    return found;
  };
  // The latest list, with that of any other store its writer had not read. One it had read may name
  // recipients as they went by before a rename.
  const latestJoined = async ([last, ...others]: readonly LatestList[]): Promise<
    readonly KnownRecipient[]
  > => {
    if (last === undefined) return [];
    const known = await joinedAt(last.store, [last.at]);
    if (others.length === 0) return known;
    const taken = (await last.store.readMark(readAt(last.at))).map(({ value }) => value);
    const unread = others.filter(({ at }) => at > Math.min(...taken, last.at));
    const beside = await Promise.all(unread.map(({ store, at }) => joinedAt(store, [at])));
    return joined([...known, ...beside.flat()]);
  };
  const joinedAt = async (store: MarkStore, times: readonly number[]) => {
    const digests = (await Promise.all(times.map((at) => digestsAt(store, at)))).flat();
    const known = await Promise.all([...new Set(digests)].map((list) => listOf(store, list)));
    return joined(known.flatMap((list) => renamed(list, renames)));
  };
  const write = async (
    known: readonly KnownRecipient[],
    at: number,
    since: number,
  ): Promise<void> => {
    const text = textOf(known);
    const list = numberOf(text);
    const raisedAt = clock.now().toISOString();
    const parts = spelled(text);
    await Promise.all(
      parts.map((value, nth) => ledger.raiseMark(partOf(list, nth), { value, raisedAt })),
    );
    await ledger.raiseMark(lengthOf(list), { value: parts.length, raisedAt });
    await ledger.raiseMark(readAt(at), { value: since, raisedAt });
    await ledger.raiseMark(listAt(at), { value: list, raisedAt });
    await ledger.raiseMark(LISTS, { value: at, raisedAt });
    read.set(list, known);
  };
  const holdOf = (declared: readonly DeclaredRecipient[]): readonly KnownRecipient[] => {
    const own = knownFrom(declared, renames);
    read.set(numberOf(textOf(own)), own);
    return own;
  };
  return {
    known: async (declared = []) => {
      holdOf(declared);
      try {
        return await latestJoined(await latest());
      } catch (error) {
        throw new ForgetLedgerUnavailableError(error);
      }
    },
    record: async (declared) => {
      const own = holdOf(declared);
      if (own.length === 0) return;
      const lists = await latest();
      let { store, at } = lists[0] ?? { store: ledger, at: 0 };
      const since = at;
      let held = await latestJoined(lists);
      // Read again after each write, for one another instance wrote meanwhile: of two that write at
      // once, the last to read finds both.
      for (;;) {
        const known = joined([...held, ...own]);
        const said = at > 0 && store === ledger ? await digestsAt(ledger, at) : [];
        if (said.length === 1 && said[0] === numberOf(textOf(known))) return;
        // Past every other, as the clock of the instance that wrote one may run ahead.
        await write(known, Math.max(clock.now().getTime(), at + 1), at);
        store = ledger;
        const times = (await timesIn(ledger)).filter((time) => time > since);
        at = Math.max(...times);
        held = await joinedAt(ledger, times);
      }
    },
  };
};
