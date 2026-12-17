import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type {
  AcceptedCategory,
  AcceptedDeclaration,
} from "../../adapter/storage/accepted-declaration-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { fenceError, isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import { type Retention, retentionEnd, retentionStart } from "../../contracts/duration.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { PersonalDataForgottenReason } from "../../modules/bounda-events.ts";
import type { ErasureExemption } from "../../modules/personal-data.ts";
import {
  formatRetention,
  objectable,
  type PersonalCategories,
  type PersonalCategory,
} from "./categories.ts";
import {
  type DeclarationLedger,
  latestOf,
  type ReadDeclarationLedgerArgs,
  readDeclarationLedger,
} from "./declaration-ledger.ts";
import type { EndsKeptFunction } from "./intention.ts";
import type { NewKeys } from "./new-keys.ts";

type CategoryRule = Omit<AcceptedCategory, "acceptedAt">;

// What an upheld objection leaves to keep: data an obligation of law requires, and what legal
// claims need, which article 21(1) spares; the other exemptions rest on the very processing the
// person objected to.
const SURVIVE_OBJECTION: readonly ErasureExemption[] = ["legal-obligation", "legal-claims"];

const ruleOf = (category: PersonalCategory): CategoryRule => ({
  // Whole, as the forget ledger keeps it: `"1.1d"` is no whole number of milliseconds.
  retention:
    category.retention === null
      ? null
      : { ...category.retention, ms: Math.ceil(category.retention.ms) },
  survivesRequest: category.exemptions.length > 0,
  survivesObjection: objectable(category)
    ? category.exemptions.some((exemption) => SURVIVE_OBJECTION.includes(exemption))
    : category.exemptions.length > 0,
  survivesTenant: category.basis === "legal-obligation",
});

/**
 * What keeps personal data from being destroyed: what the code declares and what the database
 * accepted, each alone enough. Read in the transaction that destroys, so neither a declaration
 * nobody accepted nor one an instance of other code still runs destroys what the other keeps.
 */
export interface Keeping {
  /**
   * Whether a forgetting for `reason` keeps the category's keys in force, under an exemption of
   * article 17(3).
   */
  keeps(category: string, reason: PersonalDataForgottenReason): boolean;
  /**
   * What an earlier forgetting kept that one for `reason` ends: after an objection, what no
   * exemption it spares keeps of a category it reaches.
   */
  ends(reason: PersonalDataForgottenReason | undefined): EndsKeptFunction;
  /**
   * Whether forgetting the tenant destroys the category only when told to, as an obligation of law
   * keeps it.
   */
  survivesTenant(category: string): boolean;
  /**
   * The categories a forgetting on request keeps.
   */
  readonly outliving: readonly string[];
  /**
   * When the retention of what was last active at `start` ends, `Infinity` for never, as for a
   * category only other code declares.
   */
  endOf(category: string, start: number): number;
  /**
   * The latest last activity whose retention has ended by `end`, `null` when none ever does, of a
   * category the app declares.
   */
  startOf(category: string, end: number): number | null;
}

export interface KeepingOfFunction {
  (
    stores: Pick<StorageTransaction, "acceptedDeclaration">,
    categories: PersonalCategories,
  ): Promise<Keeping>;
}

const keepingUnder = (
  declaration: AcceptedDeclaration | null,
  categories: PersonalCategories,
): Keeping => {
  const accepted = new Map(Object.entries(declaration?.categories ?? {}));
  const rulesOf = (name: string): readonly CategoryRule[] =>
    [categories.of(name)]
      .flatMap((category) => (category === undefined ? [] : [ruleOf(category)]))
      .concat(accepted.get(name) ?? []);
  const keeps: Keeping["keeps"] = (name, reason) =>
    rulesOf(name).some(({ survivesObjection, survivesRequest }) =>
      reason === "objection" ? survivesObjection : survivesRequest,
    );
  return {
    keeps,
    ends: (reason) => (name) => {
      const category = categories.of(name);
      return (
        reason === "objection" &&
        category !== undefined &&
        objectable(category) &&
        !keeps(name, reason)
      );
    },
    survivesTenant: (name) => rulesOf(name).some((rule) => rule.survivesTenant),
    outliving: [...new Set([...categories.all.map(({ name }) => name), ...accepted.keys()])].filter(
      (name) => keeps(name, "requested"),
    ),
    endOf: (name, start) => {
      const rules = rulesOf(name);
      return categories.of(name) === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(
            ...rules.map(({ retention }) =>
              retention === null ? Number.POSITIVE_INFINITY : retentionEnd(start, retention),
            ),
          );
    },
    startOf: (name, end) => {
      const starts = rulesOf(name).map(({ retention }) =>
        retention === null ? null : retentionStart(end, retention),
      );
      const ending = starts.filter((start) => start !== null);
      return ending.length === 0 || ending.length < starts.length ? null : Math.min(...ending);
    },
  };
};

export const keepingOf: KeepingOfFunction = async ({ acceptedDeclaration }, categories) =>
  keepingUnder(await acceptedDeclaration.get(), categories);

export interface DeclaredKeepingFunction {
  (categories: PersonalCategories): Keeping;
}

/**
 * What the code declares alone keeps, as once everything that waits is accepted.
 */
export const declaredKeeping: DeclaredKeepingFunction = (categories) =>
  keepingUnder(null, categories);

const DAY_MS = 86_400_000;

// The fewest and the most days a number of calendar months spans, whatever day they start on.
const fewestDays = (months: number): number => Math.floor(months / 12) * 365 + (months % 12) * 28;
const mostDays = (months: number): number => Math.floor(months / 12) * 366 + (months % 12) * 31;

// Whether `one` ends no earlier than `other` whenever both start: not told of months against days
// that some date would tell apart, such as a month against 30 days.
const lastsAsLong = (one: Retention | null, other: Retention | null): boolean => {
  if (one === null) return true;
  if (other === null) return false;
  const months = one.months - other.months;
  const ms = one.ms - other.ms;
  return months >= 0 ? fewestDays(months) * DAY_MS + ms >= 0 : ms >= mostDays(-months) * DAY_MS;
};

/**
 * What `bounda.personal-data.ts`, or `runtime.personalData.retention` for the category `default`,
 * declares of a category that keeps its data for less than the database accepted: nothing is
 * destroyed for it until `acceptPersonalDataChanges`.
 */
export interface PersonalDataChange {
  readonly category: string;
  /**
   * When the database accepted what it still applies, as an ISO timestamp.
   */
  readonly acceptedAt: string;
  /**
   * The retention in force and the shorter one declared, as configuration writes them, `"6y"` or
   * `"30d"`, `accepted` `null` for none; `null` when the retention is no shorter.
   */
  readonly retention: { readonly accepted: string | null; readonly declared: string } | null;
  /**
   * The forgettings the category would no longer outlive, as its erasure exemptions changed: those
   * a person requests, which also ends what earlier forgettings kept, those after an objection, the
   * tenant's, which no longer asks for `despiteLegalObligations`, or none.
   */
  readonly erasedBy: readonly ("requested" | "objection" | "tenant")[];
}

// A category may go by a name every object has, as `constructor`.
const acceptedOf = (
  declaration: AcceptedDeclaration | null,
  name: string,
): AcceptedCategory | undefined =>
  declaration !== null && Object.hasOwn(declaration.categories, name)
    ? declaration.categories[name]
    : undefined;

const changeOf = (
  category: PersonalCategory,
  accepted: AcceptedCategory | undefined,
): PersonalDataChange | null => {
  if (accepted === undefined) return null;
  const declared = ruleOf(category);
  const retention =
    declared.retention === null || lastsAsLong(declared.retention, accepted.retention)
      ? null
      : {
          accepted: accepted.retention === null ? null : formatRetention(accepted.retention),
          declared: formatRetention(declared.retention),
        };
  const erasedBy = [
    ...(accepted.survivesRequest && !declared.survivesRequest ? (["requested"] as const) : []),
    ...(accepted.survivesObjection && !declared.survivesObjection ? (["objection"] as const) : []),
    ...(accepted.survivesTenant && !declared.survivesTenant ? (["tenant"] as const) : []),
  ];
  return retention === null && erasedBy.length === 0
    ? null
    : {
        category: category.name,
        acceptedAt: accepted.acceptedAt,
        retention,
        erasedBy,
      };
};

const sameRule = (one: CategoryRule, other: CategoryRule): boolean =>
  one.survivesRequest === other.survivesRequest &&
  one.survivesObjection === other.survivesObjection &&
  one.survivesTenant === other.survivesTenant &&
  one.retention?.months === other.retention?.months &&
  one.retention?.ms === other.retention?.ms;

// What keeps as much as either, until the code or an operator's acceptance settles on one: of two
// retentions neither of which always lasts as long as the other, the one in force.
const widest = (known: CategoryRule, declared: CategoryRule): CategoryRule => ({
  retention: lastsAsLong(declared.retention, known.retention)
    ? declared.retention
    : known.retention,
  survivesRequest: known.survivesRequest || declared.survivesRequest,
  survivesObjection: known.survivesObjection || declared.survivesObjection,
  survivesTenant: known.survivesTenant || declared.survivesTenant,
});

export interface DeclarationAcceptance {
  /**
   * Takes in what the code declares: at once, what keeps as much as the database accepted or more
   * and what changes a category no data is held of; the rest waits. First, what the forget ledger
   * holds accepted since, as a database that went back to a copy lacks it. What the start does, and
   * a restore found while the app runs.
   */
  settle(): Promise<void>;
  /**
   * Settles again unless the last settle finished, and rejects while one does not: with
   * `ForgetLedgerUnavailableError` when the ledger could not be read, with the database's own error
   * otherwise. The database may have gone back to a copy that accepted less, so nothing is destroyed
   * before.
   */
  current(): Promise<void>;
  /**
   * Once this instance stored data under a key it made: settles again if it keeps the data for
   * longer than the database accepted, as other code may have started while none was held. Never
   * rejects.
   */
  stored(events: readonly StoredEvent[]): Promise<void>;
  /**
   * What waits for `accept`, in the order the categories are declared.
   */
  changes(): Promise<readonly PersonalDataChange[]>;
  /**
   * Accepts what `changes` lists, and resolves to it. Recorded in the forget ledger first, so it
   * rejects with `ForgetLedgerUnavailableError`, accepting nothing, when that takes no write.
   * `changing` runs before the first write.
   */
  accept(changing?: () => void): Promise<readonly PersonalDataChange[]>;
}

export interface CreateDeclarationAcceptanceArgs extends ReadDeclarationLedgerArgs {
  /**
   * The database as the adapter opened it.
   */
  readonly storage: Pick<Storage, "transact" | "acceptedDeclaration" | "fence">;
  readonly categories: PersonalCategories;
  /**
   * The keys this instance made that no event it stored was sealed under yet.
   */
  readonly newKeys: Pick<NewKeys, "storedIn">;
  readonly clock: Pick<Clock, "now">;
  readonly logger: Logger;
}

export interface CreateDeclarationAcceptanceFunction {
  (args: CreateDeclarationAcceptanceArgs): DeclarationAcceptance;
}

export const createDeclarationAcceptance: CreateDeclarationAcceptanceFunction = ({
  storage,
  categories,
  ledger,
  formers,
  newKeys,
  clock,
  logger,
}) => {
  const changesIn = (
    accepted: AcceptedDeclaration | null,
  ): ReadonlyMap<string, PersonalDataChange> =>
    new Map(
      categories.all.flatMap((category) => {
        const change = changeOf(category, acceptedOf(accepted, category.name));
        return change === null ? [] : [[category.name, change]];
      }),
    );

  // Replaces the rules `next` gives, leaving every other as it is.
  const replace = async (
    next: (
      transaction: StorageTransaction,
      accepted: AcceptedDeclaration,
    ) => Promise<Readonly<Record<string, AcceptedCategory>>>,
  ): Promise<void> =>
    storage.transact(async (transaction) => {
      const accepted = (await transaction.acceptedDeclaration.get()) ?? { categories: {} };
      const replaced = await next(transaction, accepted);
      if (Object.keys(replaced).length === 0) return;
      await transaction.acceptedDeclaration.put({
        ...accepted,
        categories: { ...accepted.categories, ...replaced },
      });
    });

  // What the database holds and the ledger does not: never in the way of a start, whose next tries
  // again.
  const recordIn = async (held: DeclarationLedger): Promise<void> => {
    const accepted = await storage.acceptedDeclaration.get();
    await held.record(accepted ?? { categories: {} }).catch((error: unknown) => {
      logger.error("the forget ledger did not take the personal data declaration accepted", {
        error,
      });
    });
  };

  const declared = categories.all.map((category) => ({
    category,
    name: category.name,
    rule: ruleOf(category),
  }));

  const fromLedger = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      throw new ForgetLedgerUnavailableError(error);
    }
  };
  let warnedOf = "";
  const takeIn = async (): Promise<void> => {
    const current = await storage.acceptedDeclaration.get();
    const held = await fromLedger(() => readDeclarationLedger({ ledger, formers }));
    const since: ReadonlyMap<string, AcceptedCategory> =
      held.latest > latestOf(current)
        ? await fromLedger(() =>
            held.rules([
              ...new Set([
                ...declared.map(({ name }) => name),
                ...Object.keys(current?.categories ?? {}),
              ]),
            ]),
          )
        : new Map();
    const differs = declared.some(({ name, rule }) => {
      const known = since.get(name) ?? acceptedOf(current, name);
      return known === undefined || !sameRule(known, rule);
    });
    if (since.size > 0 || differs) {
      await replace(async ({ personalKeys, eventStore }, accepted) => {
        // Another instance may have taken it meanwhile, and gone on from there.
        const replaced = new Map(held.latest > latestOf(accepted) ? since : []);
        // Past every other, as the clock of the instance that accepted one may run ahead: of two
        // declarations, the one accepted last is in force.
        const acceptedAt = new Date(
          Math.max(clock.now().getTime(), latestOf(accepted) + 1, held.latest + 1),
        ).toISOString();
        const holding = await personalKeys.categories();
        for (const { category, name, rule } of declared) {
          const known = replaced.get(name) ?? acceptedOf(accepted, name);
          // Inactivity past the app's own retention forgets a person as a whole, one who holds no
          // key too, whom any event may name.
          const holds =
            name === DEFAULT_PERSONAL_CATEGORY
              ? (await eventStore.lastPosition()) > 0
              : holding.includes(name);
          const settled =
            known === undefined || !holds || changeOf(category, known) === null
              ? rule
              : widest(known, rule);
          if (known === undefined || !sameRule(known, settled)) {
            replaced.set(name, { ...settled, acceptedAt });
          }
        }
        return Object.fromEntries(replaced);
      });
    }
    await recordIn(held);
    const left = [...changesIn(await storage.acceptedDeclaration.get()).keys()];
    if (left.length > 0 && warnedOf !== left.join()) {
      logger.warn(
        "the personal data declaration keeps less than what the database accepted: nothing is destroyed for it until an operator accepts it, as bounda personal-data changes --apply does",
        { categories: left },
      );
    }
    warnedOf = left.join();
  };

  // Whether the last settle begun finished: one that failed, or that the start of a frozen tenant
  // left for its thaw, did not. One begun earlier proves nothing, as a restore may have come since.
  let settled = false;
  let begun = 0;
  const finish = async (): Promise<void> => {
    settled = false;
    begun += 1;
    const mine = begun;
    await takeIn();
    if (mine === begun) settled = true;
  };
  const settle = async (): Promise<void> => {
    try {
      await finish();
    } catch (error) {
      if (error instanceof ForgetLedgerUnavailableError) {
        logger.error(
          "what was accepted of the personal data declaration could not be read of the forget ledger: no personal data is destroyed until it is",
          { error: error.cause },
        );
        return;
      }
      logger.error(
        "the database could not take in the personal data declaration: no personal data is destroyed until it does",
        { error },
      );
      throw error;
    }
  };
  const current = async (): Promise<void> => {
    if (!settled) await finish();
  };

  // Whether the database would accept something of what this instance declares by itself.
  const keepsMore = (accepted: AcceptedDeclaration | null): boolean =>
    declared.some(({ name, rule }) => {
      const known = acceptedOf(accepted, name);
      return known === undefined || !sameRule(known, widest(known, rule));
    });

  return {
    settle,
    current,
    stored: async (events) => {
      if (!newKeys.storedIn(events)) return;
      try {
        if (keepsMore(await storage.acceptedDeclaration.get())) await settle();
      } catch (error) {
        settled = false;
        logger.error("the personal data declaration could not be checked again", { error });
      }
    },
    changes: async () => [...changesIn(await storage.acceptedDeclaration.get()).values()],
    accept: async (changing) => {
      // Told before the ledger hears of it, which a fence may not cover.
      const fence = await storage.fence.read();
      if (fence.state !== "open") throw fenceError(fence);
      const recorded = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (error) {
          if (isFenceError(error)) throw error;
          throw new ForgetLedgerUnavailableError(error, "declaration");
        }
      };
      await current().catch((error: unknown) => {
        throw error instanceof ForgetLedgerUnavailableError
          ? new ForgetLedgerUnavailableError(error.cause, "declaration")
          : error;
      });
      const listed = await storage.acceptedDeclaration.get();
      const waiting = changesIn(listed);
      if (listed === null || waiting.size === 0) return [];
      const held = await recorded(() => readDeclarationLedger({ ledger, formers }));
      const accepting = declared.filter(({ name }) => waiting.has(name));
      const at = Math.max(clock.now().getTime(), latestOf(listed) + 1, held.latest + 1);
      const acceptingAt = (time: number): Readonly<Record<string, AcceptedCategory>> =>
        Object.fromEntries(
          accepting.map(({ name, rule }) => [
            name,
            { ...rule, acceptedAt: new Date(time).toISOString() },
          ]),
        );
      changing?.();
      await recorded(() =>
        held.record({ ...listed, categories: { ...listed.categories, ...acceptingAt(at) } }),
      );
      // Only what was listed: a category that code keeping it for longer widened meanwhile waits
      // on. Accepted past what the ledger just took, which lacks what changed meanwhile.
      let taken: readonly string[] = [];
      await replace(async (_, accepted) => {
        const known = (name: string) => acceptedOf(accepted, name) as AcceptedCategory;
        taken = accepting
          .filter(
            ({ name, rule }) =>
              sameRule(known(name), rule) ||
              sameRule(known(name), acceptedOf(listed, name) as AcceptedCategory),
          )
          .map(({ name }) => name);
        const latest = latestOf(accepted);
        const unchanged = latest === latestOf(listed);
        const time = unchanged ? at : Math.max(latest, at) + 1;
        const rules = acceptingAt(time);
        return Object.fromEntries(
          accepting.map(({ name }) => [
            name,
            taken.includes(name)
              ? (rules[name] as AcceptedCategory)
              : { ...known(name), acceptedAt: new Date(time).toISOString() },
          ]),
        );
      });
      await recordIn(held);
      const done = [...waiting.values()].filter(({ category }) => taken.includes(category));
      logger.info("personal data declaration accepted", {
        categories: done.map(({ category }) => category),
      });
      return done;
    },
  };
};
