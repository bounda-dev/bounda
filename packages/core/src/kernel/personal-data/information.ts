import type { StoredPerson } from "../../adapter/storage/person-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type HeldPersonalKey,
} from "../../adapter/storage/personal-key-store.ts";
import { decisionUnderLaws, type Law, underLaws } from "../laws/law.ts";
import type { Keeping } from "./accepted-declaration.ts";
import { formatRetention, type PersonalCategories } from "./categories.ts";
import type { ExportedCategory, PersonalDataExport } from "./export.ts";

export interface PersonalDataInformationArgs {
  readonly categories: PersonalCategories;
  // The laws to tell it under, among the app's: every one of them when left out.
  readonly laws?: readonly Law[];
  /**
   * What says until when: a declaration the database has not accepted ends nothing sooner.
   */
  readonly keeping: Pick<Keeping, "endOf" | "keeps">;
  /**
   * The person's keys, in force and kept.
   */
  readonly keys: readonly HeldPersonalKey[];
  readonly person: StoredPerson | null;
}

export interface PersonalDataInformationFunction {
  (
    args: PersonalDataInformationArgs,
  ): Pick<PersonalDataExport, "categories" | "automatedDecisions" | "laws">;
}

const instant = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

const earliest = (ends: readonly (number | null)[]): number | null => {
  const known = ends.filter((end): end is number => end !== null);
  return known.length === 0 ? null : Math.min(...known);
};

export const personalDataInformation: PersonalDataInformationFunction = ({
  categories,
  laws = categories.laws,
  keeping,
  keys,
  person,
}) => {
  const endOf = (category: string, at: string | null): number | null => {
    const end = at === null ? Number.POSITIVE_INFINITY : keeping.endOf(category, Date.parse(at));
    return Number.isFinite(end) ? end : null;
  };
  // The default category's retention forgets the person as a whole, from their last activity.
  const whole = endOf(DEFAULT_PERSONAL_CATEGORY, person?.lastActiveAt ?? null);
  const exported: Record<string, ExportedCategory> = {};
  for (const category of categories.all) {
    const { name, purposes, sources, retention } = category;
    const theirs = keys.filter(({ category }) => category === name);
    const live = theirs.filter(({ retainedSince }) => retainedSince === null);
    const kept = theirs.flatMap(({ retainedSince, lastActiveAt }) => {
      const end = retainedSince === null ? null : endOf(name, lastActiveAt);
      return end === null ? [] : [end];
    });
    const own = earliest(live.map(({ lastActiveAt }) => endOf(name, lastActiveAt)));
    // A forgetting as a whole keeps what an exemption of article 17(3) spares until its own
    // retention ends.
    const until =
      name === DEFAULT_PERSONAL_CATEGORY
        ? whole
        : keeping.keeps(name, "requested")
          ? own
          : earliest([own, whole]);
    exported[name] = {
      retired: category.retired,
      holds: category.holds,
      purposes,
      processedFor: category.processedFor,
      sources,
      retention: retention === null ? null : formatRetention(retention),
      held: theirs.length > 0,
      keptUntil: live.length === 0 ? null : instant(until),
      restrictedUntil: instant(kept.length === 0 ? null : Math.max(...kept)),
      laws: underLaws(laws, (law) => law.category(category)),
    };
  }
  const held = new Set(keys.map(({ category }) => category));
  const decisions = categories.decisions.filter((decision) =>
    decision.categories.some((category) => held.has(category)),
  );
  return {
    laws: underLaws(laws, ({ rights, withheld }) => ({
      rights: rights({ categories, decisions }),
      withheld,
    })),
    categories: exported,
    automatedDecisions: decisions.map((decision) => decisionUnderLaws(laws, decision)),
  };
};
