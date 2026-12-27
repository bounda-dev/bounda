import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  type DeclaredErasureExemption,
  ERASURE_EXEMPTIONS,
  type ErasureExemption,
  SPECIFIC_PURPOSES,
  type SpecificPurpose,
} from "../../modules/personal-data.ts";
import {
  CRIMINAL_DATA_KINDS,
  type PersonalDataKind,
  SPECIAL_CATEGORY_KINDS,
  type SpecialCategoryKind,
} from "../../modules/personal-data-kind.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { CategoryUnder, ReadCategoryArgs } from "./law.ts";

// What a law shaped as the GDPR reads of a category, in its own words: each `null` for what it
// declares none of, as the default one.
export interface DeclaredValues<
  Basis extends string = string,
  Condition extends string = string,
  Authority extends string = string,
> {
  readonly basis: Basis | null;
  // Its condition of article 9(2), where it holds special categories of data.
  readonly special: { readonly condition: Condition } | null;
  // Its authority of article 10, where it holds data on criminal convictions and offences.
  readonly criminal: { readonly authority: Authority } | null;
  // The exemption from erasure it claims itself.
  readonly erasureExemption: DeclaredErasureExemption | null;
}

export type Declared = CategoryUnder<DeclaredValues>;

export interface HeldAmongFunction {
  <Kind extends PersonalDataKind>(
    holds: readonly PersonalDataKind[] | null,
    kinds: readonly Kind[],
  ): readonly Kind[];
}

export const heldAmong: HeldAmongFunction = <Kind extends PersonalDataKind>(
  holds: readonly PersonalDataKind[] | null,
  kinds: readonly Kind[],
) => (holds ?? []).filter((kind): kind is Kind => kinds.includes(kind as Kind));

export interface SpecialKindsOfFunction {
  (
    category: Pick<Declared, "holds">,
  ): readonly [SpecialCategoryKind, ...SpecialCategoryKind[]] | null;
}

// Those of what it holds that article 9(1) lists, `null` for none.
export const specialKindsOf: SpecialKindsOfFunction = ({ holds }) => {
  const [first, ...rest] = heldAmong(holds, SPECIAL_CATEGORY_KINDS);
  return first === undefined ? null : [first, ...rest];
};

interface GroundArgs<Word extends string> {
  // What the category gives as its `special` or its `criminal`.
  readonly given: unknown;
  readonly holds: readonly PersonalDataKind[];
  readonly at: string;
  // The words the law has for it.
  readonly words: readonly Word[];
}

const specialOf = <Condition extends string>({
  given,
  holds,
  at,
  words,
}: GroundArgs<Condition>): { readonly condition: Condition } | null => {
  const held = heldAmong(holds, SPECIAL_CATEGORY_KINDS);
  if (held.length === 0) {
    if (given === undefined) return null;
    throw new ConfigurationError(
      `${at} gives special, while its holds names no special category of data (article 9): leave special out, or add to holds what it contains, at least one of ${describeNames(SPECIAL_CATEGORY_KINDS)}`,
    );
  }
  const condition = isRecord(given) ? given.condition : undefined;
  if (!words.includes(condition as Condition)) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(held)}, special categories of data (article 9), and must name in special: { condition } the condition of article 9(2) it processes them on, one of ${describeNames(words)}`,
    );
  }
  return { condition: condition as Condition };
};

const criminalOf = <Authority extends string>({
  given,
  holds,
  at,
  words,
}: GroundArgs<Authority>): { readonly authority: Authority } | null => {
  const held = heldAmong(holds, CRIMINAL_DATA_KINDS);
  if (held.length === 0) {
    if (given === undefined) return null;
    throw new ConfigurationError(
      `${at} gives criminal, while its holds names no ${describeNames(CRIMINAL_DATA_KINDS)} (article 10): leave criminal out, or add them to holds`,
    );
  }
  const authority = isRecord(given) ? given.authority : undefined;
  if (!words.includes(authority as Authority)) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(held)} and must name in criminal: { authority } the authority of article 10 it processes them under, one of ${describeNames(words)}`,
    );
  }
  return { authority: authority as Authority };
};

// The purposes of archiving, research and statistics.
export const ARCHIVAL: readonly SpecificPurpose[] = SPECIFIC_PURPOSES.filter(
  (purpose) => purpose !== "direct-marketing" && purpose !== "inferring-characteristics",
);

export const DECLARED_EXEMPTIONS: readonly DeclaredErasureExemption[] = [
  "public-health",
  "archiving-research-or-statistics",
];

export interface ServesFunction {
  (processedFor: readonly SpecificPurpose[], purposes: readonly SpecificPurpose[]): boolean;
}

export const serves: ServesFunction = (processedFor, purposes) =>
  processedFor.some((purpose) => purposes.includes(purpose));

interface ExemptionArgs {
  readonly basis: string;
  readonly special: DeclaredValues["special"];
  readonly processedFor: readonly SpecificPurpose[];
  readonly declared: unknown;
  readonly at: string;
}

const declaredExemptionOf = ({
  basis,
  special,
  processedFor,
  declared,
  at,
}: ExemptionArgs): DeclaredErasureExemption | null => {
  if (declared === undefined) return null;
  if (!DECLARED_EXEMPTIONS.includes(declared as DeclaredErasureExemption)) {
    throw new ConfigurationError(
      `${at} must name as its erasureExemption one of ${describeNames(DECLARED_EXEMPTIONS)}`,
    );
  }
  if (basis === "consent") {
    throw new ConfigurationError(
      `${at} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`,
    );
  }
  if (
    declared === "public-health" &&
    special?.condition !== "health-or-social-care" &&
    special?.condition !== "public-health"
  ) {
    throw new ConfigurationError(
      `${at} claims public-health (article 17(3)(c)), which needs special categories of data on health-or-social-care or public-health`,
    );
  }
  if (declared === "archiving-research-or-statistics" && !serves(processedFor, ARCHIVAL)) {
    throw new ConfigurationError(
      `${at} claims archiving-research-or-statistics (article 17(3)(d)), which needs one of ${describeNames(ARCHIVAL)} in processedFor`,
    );
  }
  return declared as DeclaredErasureExemption;
};

export interface ErasureExemptionsOfFunction {
  (
    category: Pick<DeclaredValues, "basis" | "special" | "criminal" | "erasureExemption">,
  ): readonly ErasureExemption[];
}

/**
 * What article 17(3) spares from erasure, in its order, as the declaration shows it: its basis
 * (b), its condition of article 9(2), or its authority of article 10, where it states the necessity
 * itself (c, e), and what it claims (c, d). Nothing on consent, whose withdrawal leaves no basis to keep it on (article
 * 17(1)(b)), nor of the default category, which declares none.
 */
export const erasureExemptionsOf: ErasureExemptionsOfFunction = ({
  basis,
  special,
  criminal,
  erasureExemption,
}) => {
  if (basis === "consent") return [];
  const held = new Set<ErasureExemption>();
  if (basis === "legal-obligation" || basis === "public-task") held.add(basis);
  if (special?.condition === "public-health" || erasureExemption === "public-health") {
    held.add("public-health");
  }
  if (erasureExemption === "archiving-research-or-statistics") held.add(erasureExemption);
  if (special?.condition === "legal-claims" || criminal?.authority === "legal-claims") {
    held.add("legal-claims");
  }
  return ERASURE_EXEMPTIONS.filter((exemption) => held.has(exemption));
};

export interface Vocabulary<
  Basis extends string,
  Condition extends string,
  Authority extends string,
> {
  readonly bases: readonly Basis[];
  readonly conditions: readonly Condition[];
  readonly authorities: readonly Authority[];
  // The article that says what archiving, research and statistics may be processed for.
  readonly research: string;
}

export interface ReadCategoryOfFunction {
  <Basis extends string, Condition extends string, Authority extends string>(
    vocabulary: Vocabulary<Basis, Condition, Authority>,
  ): (args: ReadCategoryArgs) => DeclaredValues<Basis, Condition, Authority>;
}

// How a law shaped as the GDPR reads a category, each word held to its own vocabulary.
export const readCategoryOf: ReadCategoryOfFunction =
  ({ bases, conditions, authorities, research }) =>
  ({ written, holds, processedFor, at }) => {
    const basis = bases.find((word) => word === written.basis);
    if (basis === undefined) {
      throw new ConfigurationError(`${at} must name its basis, one of ${describeNames(bases)}`);
    }
    const special = specialOf({ given: written.special, holds, at, words: conditions });
    const criminal = criminalOf({ given: written.criminal, holds, at, words: authorities });
    if (
      special?.condition === "archiving-research-or-statistics" &&
      !serves(processedFor, ARCHIVAL)
    ) {
      throw new ConfigurationError(
        `${at} holds special categories of data on archiving-research-or-statistics and must name the purpose of article ${research} it serves in processedFor, one of ${describeNames(ARCHIVAL)}`,
      );
    }
    const erasureExemption = declaredExemptionOf({
      basis,
      special,
      processedFor,
      declared: written.erasureExemption,
      at,
    });
    const exemptions = erasureExemptionsOf({ basis, special, criminal, erasureExemption });
    if (exemptions.length > 0 && special?.condition === "explicit-consent") {
      throw new ConfigurationError(
        `${at} is kept past a forgetting (${exemptions.join(", ")}), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
      );
    }
    if (exemptions.length > 0 && processedFor.includes("direct-marketing")) {
      throw new ConfigurationError(
        `${at} is kept past a forgetting (${exemptions.join(", ")}), and cannot be processed for direct-marketing, which an objection stops at once (article 21(3))`,
      );
    }
    return { basis, special, criminal, erasureExemption };
  };
