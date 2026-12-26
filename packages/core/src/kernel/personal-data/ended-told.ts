import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger, ForgetLedgerLanding } from "../../adapter/storage/forget-ledger.ts";
import { digest } from "../read-model/fingerprint.ts";
import { placesOf } from "./field-moves.ts";

// Below what a mark of the ledger, and a double, hold whole.
const DIGESTS = 2 ** 48;

export interface EndedDigestFunction {
  (person: string, category: string, record: string): number;
}

// A value a move ended, as one term of the sum that stands for all of those one did.
export const endedDigest: EndedDigestFunction = (person, category, record) =>
  Number.parseInt(digest(JSON.stringify([person, category, record])).slice(0, 12), 16);

export interface AddEndedFunction {
  (sum: number, digests: Iterable<number>): number;
}

export const addEnded: AddEndedFunction = (sum, digests) => {
  let total = sum;
  for (const each of digests) total = (total + each) % DIGESTS;
  return total;
};

export const ENDED_NAMES_PER_MOVE = 10_000;
export const ENDED_NAMES_PER_TENANT = 100_000;
const PAGE = 1_000;

// What the entries of the forget ledger tell a restored copy of what the moves it took in from
// there ended, by when those were accepted.
export interface EndedTold {
  // Whether an entry names the record among the values they ended, whatever others they do not.
  names(acceptedAt: string, person: string, record: string, categories: readonly string[]): boolean;
  // Whether the entries name every value they ended: one they do not name went on.
  complete(acceptedAt: string): boolean;
}

export interface EndedToldReader extends EndedTold {
  // Reads the entries for what the declaration took in from the ledger, unless it read them for the
  // same already: again to hear of those that landed since. Reads nothing for a database that took
  // in no move, nor for moves the ledger tells ended nothing.
  read(declaration: AcceptedDeclaration | null, again: boolean): Promise<void>;
}

export interface CreateEndedToldArgs {
  readonly ledger: Pick<ForgetLedger, "readLanded"> | null;
  readonly perMove?: number;
  readonly perTenant?: number;
}

export interface CreateEndedToldFunction {
  (args: CreateEndedToldArgs): EndedToldReader;
}

interface Told {
  readonly names: ReadonlySet<number>;
  readonly complete: boolean;
}

export const createEndedTold: CreateEndedToldFunction = ({
  ledger,
  perMove = ENDED_NAMES_PER_MOVE,
  perTenant = ENDED_NAMES_PER_TENANT,
}) => {
  let told: ReadonlyMap<string, Told> = new Map();
  let readFor = "[]";

  // The names of each move among `times`, `null` for one that names more than are held.
  const namesOf = async (
    store: Pick<ForgetLedger, "readLanded">,
    times: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlySet<number> | null>> => {
    const names = new Map<string, Set<number> | null>(times.map((at) => [at, new Set()]));
    let held = 0;
    let after: ForgetLedgerLanding | undefined;
    for (;;) {
      const page = await store.readLanded({
        ...(after === undefined ? {} : { after }),
        limit: PAGE,
      });
      for (const { personId, endedMoves = [] } of page) {
        for (const { acceptedAt, category, records } of endedMoves) {
          const those = names.get(acceptedAt);
          if (those === undefined || those === null) continue;
          held -= those.size;
          for (const record of records) those.add(endedDigest(personId, category, record));
          if (those.size > perMove || held + those.size > perTenant) names.set(acceptedAt, null);
          else held += those.size;
        }
      }
      const last = page.at(-1);
      if (last === undefined || page.length < PAGE) return names;
      after = { landed: last.landed, eventId: last.eventId };
    }
  };

  return {
    names: (acceptedAt, person, record, categories) => {
      const names = told.get(acceptedAt)?.names;
      return (
        names !== undefined &&
        names.size > 0 &&
        categories.some((category) => names.has(endedDigest(person, category, record)))
      );
    },
    complete: (acceptedAt) => told.get(acceptedAt)?.complete === true,
    read: async (declaration, again) => {
      const places = Object.values(declaration?.fields ?? {}).flatMap(placesOf);
      const reads =
        ledger !== null &&
        places.some(({ fromLedger }) => fromLedger === true) &&
        places.some(({ whole, own }) => whole === true && own === true);
      const times = reads
        ? [...new Set(places.flatMap(({ own, acceptedAt }) => (own ? [acceptedAt] : [])))].sort()
        : [];
      const wanted = JSON.stringify(times);
      if (times.length === 0 || ledger === null) {
        told = new Map();
        readFor = wanted;
        return;
      }
      if (!again && wanted === readFor) return;
      const names = await namesOf(ledger, times);
      // Replaced at once, as a walk may be asking.
      told = new Map(
        [...names].flatMap(([at, those]) => {
          if (those === null) return [];
          const sum = addEnded(0, those);
          // Those moved at one time share the values it ended: one whose walk has yet to end may
          // still add to them.
          const complete = places
            .filter(({ acceptedAt }) => acceptedAt === at)
            .every(({ whole, ended = 0 }) => whole === true && ended === sum);
          return [[at, { names: those, complete }] as const];
        }),
      );
      readFor = wanted;
    },
  };
};
