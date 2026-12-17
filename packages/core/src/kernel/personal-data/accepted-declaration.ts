import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type {
  AcceptedCategory,
  AcceptedDeclaration,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { fenceError, isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import { type Retention, retentionEnd, retentionStart } from "../../contracts/duration.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { PersonalDataForgottenReason } from "../../modules/bounda-events.ts";
import type { ErasureExemption } from "../../modules/personal-data.ts";
import {
  formatRetention,
  objectable,
  type PersonalCategories,
  type PersonalCategory,
} from "./categories.ts";
import type { EndsKeptFunction } from "./intention.ts";

type CategoryRule = Omit<AcceptedCategory, "acceptedAt">;

// What an upheld objection leaves to keep: data an obligation of law requires, and what legal
// claims need, which article 21(1) spares; the other exemptions rest on the very processing the
// person objected to.
const SURVIVE_OBJECTION: readonly ErasureExemption[] = ["legal-obligation", "legal-claims"];

const ruleOf = (category: PersonalCategory): CategoryRule => ({
  retention: category.retention,
  survivesRequest: category.exemptions.length > 0,
  survivesObjection: objectable(category)
    ? category.exemptions.some((exemption) => SURVIVE_OBJECTION.includes(exemption))
    : category.exemptions.length > 0,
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

export const keepingOf: KeepingOfFunction = async ({ acceptedDeclaration }, categories) => {
  const accepted = new Map(Object.entries((await acceptedDeclaration.get())?.categories ?? {}));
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
   * The forgettings the category would no longer outlive, as its erasure exemptions changed, which
   * also ends what earlier ones kept: those a person requests, those after an objection, or none.
   */
  readonly erasedBy: readonly ("requested" | "objection")[];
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
  one.retention?.months === other.retention?.months &&
  one.retention?.ms === other.retention?.ms;

// The mark an operator's acceptance of a rule raises in the forget ledger, whose value is when: a
// copy of the database from before it, restored, finds there that the rule was accepted since.
const markOf = (category: PersonalCategory): string => {
  const { retention, survivesRequest, survivesObjection } = ruleOf(category);
  const kept = retention === null ? "none" : `${retention.months}mo+${retention.ms}ms`;
  const survives = [
    ...(survivesRequest ? ["requested"] : []),
    ...(survivesObjection ? ["objection"] : []),
  ];
  return `personal-data:accepted:${category.name}:${kept}:${survives.join("+")}`;
};

export interface DeclarationAcceptance {
  /**
   * Takes in what the code declares: at once, what keeps as much as the database accepted or more,
   * what changes a category no data is held of, and what an operator accepted before the database
   * went back to a copy; the rest waits. What the start does, and a restore found while the app
   * runs.
   */
  settle(): Promise<void>;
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

export interface CreateDeclarationAcceptanceArgs {
  /**
   * The database as the adapter opened it.
   */
  readonly storage: Pick<Storage, "transact" | "acceptedDeclaration" | "fence">;
  readonly categories: PersonalCategories;
  /**
   * The forget ledger in force, `null` without one.
   */
  readonly ledger: Pick<ForgetLedger, "readMark" | "raiseMark"> | null;
  /**
   * The stores the ledger was kept in before.
   */
  readonly formers?: () => Promise<{
    readonly ledgers: readonly { readonly ledger: Pick<ForgetLedger, "readMark"> }[];
    readonly failure: { readonly error: unknown } | null;
  }>;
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

  // When an operator last accepted each rule that waits, as the ledgers say, `null` when they
  // could not be read: those rules wait on, as nothing is lost by asking again.
  const acceptedInLedgers = async (
    waiting: readonly PersonalCategory[],
  ): Promise<ReadonlyMap<string, number> | null> => {
    const found = new Map<string, number>();
    if (waiting.length === 0) return found;
    try {
      const opened = (await formers?.()) ?? { ledgers: [], failure: null };
      if (opened.failure !== null) throw opened.failure.error;
      const stores = [
        ...(ledger === null ? [] : [ledger]),
        ...opened.ledgers.map((former) => former.ledger),
      ];
      for (const category of waiting) {
        for (const store of stores) {
          for (const { value } of await store.readMark(markOf(category))) {
            found.set(category.name, Math.max(value, found.get(category.name) ?? 0));
          }
        }
      }
      return found;
    } catch (error) {
      logger.error("what was accepted of the personal data declaration could not be read again", {
        error,
      });
      return null;
    }
  };

  // Replaces the rules `next` changes, leaving those of categories only other code declares.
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

  return {
    settle: async () => {
      const current = await storage.acceptedDeclaration.get();
      const differing = categories.all.filter((category) => {
        const accepted = acceptedOf(current, category.name);
        return accepted === undefined || !sameRule(accepted, ruleOf(category));
      });
      if (differing.length === 0) return;
      const waiting = changesIn(current);
      const confirmed = await acceptedInLedgers(differing.filter(({ name }) => waiting.has(name)));
      await replace(async ({ personalKeys, eventStore }, accepted) => {
        const held = await personalKeys.categories();
        const now = clock.now().toISOString();
        const replaced: Record<string, AcceptedCategory> = {};
        for (const category of differing) {
          const { name } = category;
          const declared = ruleOf(category);
          const known = acceptedOf(accepted, name);
          const since = known === undefined ? 0 : Date.parse(known.acceptedAt);
          const again = confirmed?.get(name) ?? 0;
          // Inactivity past the app's own retention forgets a person as a whole, one who holds no
          // key too, whom any event may name.
          const holds =
            name === DEFAULT_PERSONAL_CATEGORY
              ? (await eventStore.lastPosition()) > 0
              : held.includes(name);
          if (known === undefined || !holds || changeOf(category, known) === null) {
            if (known === undefined || !sameRule(known, declared)) {
              replaced[name] = { ...declared, acceptedAt: now };
            }
          } else if (again > since) {
            replaced[name] = { ...declared, acceptedAt: new Date(again).toISOString() };
          } else {
            const widest: CategoryRule = {
              retention: lastsAsLong(declared.retention, known.retention)
                ? declared.retention
                : known.retention,
              survivesRequest: known.survivesRequest || declared.survivesRequest,
              survivesObjection: known.survivesObjection || declared.survivesObjection,
            };
            // A ledger not read may hold an acceptance later than what is in force.
            if (!sameRule(known, widest)) {
              replaced[name] = {
                ...widest,
                acceptedAt: confirmed === null ? known.acceptedAt : now,
              };
            }
          }
        }
        return replaced;
      });
      const left = [...changesIn(await storage.acceptedDeclaration.get()).keys()];
      if (left.length > 0) {
        logger.warn(
          "the personal data declaration keeps less than what the database accepted: nothing is destroyed for it until an operator accepts it, as bounda personal-data changes --apply does",
          { categories: left },
        );
      }
    },
    changes: async () => [...changesIn(await storage.acceptedDeclaration.get()).values()],
    accept: async (changing) => {
      // Told before the ledger hears of it, which a fence may not cover.
      const fence = await storage.fence.read();
      if (fence.state !== "open") throw fenceError(fence);
      const current = await storage.acceptedDeclaration.get();
      const waiting = changesIn(current);
      if (waiting.size === 0) return [];
      // Past whatever is in force was accepted at, whatever the clock says, as the ledger's mark
      // counts only then.
      const at = Math.max(
        clock.now().getTime(),
        ...[...waiting.values()].map(({ acceptedAt }) => Date.parse(acceptedAt) + 1),
      );
      const acceptedAt = new Date(at).toISOString();
      const accepting = categories.all.filter(({ name }) => waiting.has(name));
      changing?.();
      if (ledger !== null) {
        try {
          for (const category of accepting) {
            await ledger.raiseMark(markOf(category), { value: at, raisedAt: acceptedAt });
          }
        } catch (error) {
          if (isFenceError(error)) throw error;
          throw new ForgetLedgerUnavailableError(error, "declaration");
        }
      }
      // Only what was listed: a category that code keeping it for longer widened meanwhile waits on.
      let taken: ReadonlySet<string> = new Set();
      await replace(async (_, accepted) => {
        const unmoved = accepting.filter((category) => {
          const listed = acceptedOf(current, category.name) as AcceptedCategory;
          const known = acceptedOf(accepted, category.name) as AcceptedCategory;
          return sameRule(known, listed) || sameRule(known, ruleOf(category));
        });
        taken = new Set(unmoved.map(({ name }) => name));
        return Object.fromEntries(
          unmoved.map((category) => [category.name, { ...ruleOf(category), acceptedAt }]),
        );
      });
      const done = [...waiting.values()].filter(({ category }) => taken.has(category));
      logger.info("personal data declaration accepted", {
        categories: done.map(({ category }) => category),
      });
      return done;
    },
  };
};
