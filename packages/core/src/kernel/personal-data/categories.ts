import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { describeNames } from "../../config/ports.ts";
import { parseRetention, type Retention } from "../../contracts/duration.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { CategoryField } from "../../modules/per-law.ts";
import {
  type AutomatedDecision,
  type PersonalCategoryName,
  type PersonalDataModule,
  type PersonalDataSource,
  type RetiredPersonalCategoryName,
  SPECIFIC_PURPOSES,
  type SpecificPurpose,
} from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { Registry } from "../../modules/registry.ts";
import { heldAmong } from "../laws/declaration.ts";
import { lawsOf } from "../laws/declared.ts";
import { type GivenEachLawArgs, givenEachLaw } from "../laws/each-law.ts";
import type { Law } from "../laws/law.ts";
import {
  contradiction,
  objectable,
  pendsObjection,
  type Survival,
  survives,
  unkept,
} from "../laws/together.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { DeclaredField } from "./field-categories.ts";
import { holdsOf } from "./kinds.ts";
import { categoriesOfEntry } from "./named-categories.ts";
import { mixed } from "./undisclosed.ts";

/**
 * A category as the store names it: one the app declares, or one it retired.
 */
export type StoredCategoryName = PersonalCategoryName | RetiredPersonalCategoryName;

/**
 * A category as `bounda.personal-data.ts` declares it: its retention, `null` when nothing forgets
 * it for inactivity, as the default category without `runtime.personalData.retention`, and what
 * each law the app is under reads of it.
 */
export interface DeclaredPersonalCategory {
  readonly name: string;
  readonly retention: Retention | null;
  /**
   * None for the default category, which declares none.
   */
  readonly purposes: readonly string[];
  readonly sources: readonly PersonalDataSource[];
  /**
   * The kinds of data it contains; `null` for the default category, which declares none, so nobody
   * said.
   */
  readonly holds: readonly PersonalDataKind[] | null;
  /**
   * None for a category that declares none, as the default one.
   */
  readonly processedFor: readonly SpecificPurpose[];
  /**
   * What each law reads of it where a law has a say, by the law's name, as that law's own
   * `readCategory` gave it: only the law knows what it holds.
   */
  readonly under: Readonly<Record<string, unknown>>;
  /**
   * The laws, by name, it claims an `erasureExemption` under.
   */
  readonly claiming: readonly string[];
  /**
   * Whether `bounda.personal-data.ts` retired it: no field is marked in it any more, and what was
   * marked in it before stays under its retention and exemptions.
   */
  readonly retired: boolean;
}

/**
 * A category as the runtime uses it: what it declares, and what the laws the app is under say of
 * it together.
 */
export interface PersonalCategory extends DeclaredPersonalCategory {
  readonly survives: Survival;
  /**
   * Whether an objection some law gives the person reaches it.
   */
  readonly objectable: boolean;
  /**
   * Whether it can be held while an objection is weighed: one some law weighs it for, or the
   * default category, which may be held whatever it declares.
   */
  readonly pendsObjection: boolean;
}

/**
 * An automated decision `bounda.personal-data.ts` declares, by its name.
 */
export interface DeclaredDecision extends Omit<AutomatedDecision<string>, "ground"> {
  readonly name: string;
  /**
   * Its ground, or what it is about, as each law reads it, by the law's name, as that law's own
   * `readDecision` gave it.
   */
  readonly under: Readonly<Record<string, unknown>>;
}

/**
 * Every category of the app, the default one first, then those `bounda.personal-data.ts` declares
 * in the order it declares them.
 */
export interface PersonalCategories {
  /**
   * The laws the tenant is under, which say what outlives a forgetting and what each export and the
   * record tell of a category, in the order the app declares them.
   */
  readonly laws: readonly Law[];
  /**
   * Every law the app declares: what is declared is read and checked under all of them, whichever
   * the tenant is under, since a value may be given per law.
   */
  readonly declaredLaws: readonly Law[];
  readonly all: readonly PersonalCategory[];
  /**
   * The declared ones alone, retired ones included, whose retention a sweep of their keys applies.
   */
  readonly declared: readonly PersonalCategory[];
  /**
   * The category of fields marked without one, whose retention forgets the person as a whole.
   */
  readonly default: PersonalCategory;
  of(name: string): PersonalCategory | undefined;
  /**
   * Whether keys of the category were given by newer code: the app neither declares nor retires
   * it, and the store had recorded none of it when the app started. Forgetting them as a category
   * the app stopped declaring would forget what that code keeps.
   */
  ahead(name: string): boolean;
  /**
   * The automated decisions `bounda.personal-data.ts` declares, in its order.
   */
  readonly decisions: readonly DeclaredDecision[];
  /**
   * The fields the code marks personal, by id, as `declaredFields` gives them.
   */
  readonly fields: ReadonlyMap<string, DeclaredField>;
}

export interface BuildPersonalCategoriesArgs {
  readonly module: PersonalDataModule | undefined;
  /**
   * `runtime.personalData.retention`, the default category's.
   */
  readonly retention: Retention | null;
  /**
   * The laws the tenant is under, as `ResolvedConfig` names them; every one `module` declares
   * without them.
   */
  readonly laws?: readonly PrivacyLaw[];
  /**
   * The categories the store recorded when the app started, each of which the app must declare or
   * retire; without them, none is ahead.
   */
  readonly recorded?: readonly string[];
  /**
   * The fields the code marks personal, as `declaredFields` gives them; none without.
   */
  readonly fields?: ReadonlyMap<string, DeclaredField>;
}

export interface BuildPersonalCategoriesFunction {
  (args: BuildPersonalCategoriesArgs): PersonalCategories;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isSource = (source: unknown): source is PersonalDataSource =>
  source === "data-subject" ||
  source === "derived" ||
  (isRecord(source) &&
    (source.kind === "third-party" || source.kind === "public") &&
    isText(source.name));

const listOf = <Item>(value: unknown, is: (item: unknown) => item is Item): Item[] | null =>
  Array.isArray(value) && value.length > 0 && value.every(is) ? [...value] : null;

const processedForOf = (processedFor: unknown, at: string): SpecificPurpose[] => {
  if (processedFor === undefined) return [];
  const purposes = listOf(processedFor, (purpose): purpose is SpecificPurpose =>
    SPECIFIC_PURPOSES.includes(purpose as SpecificPurpose),
  );
  if (purposes === null) {
    throw new ConfigurationError(
      `${at} must name in processedFor at least one of ${describeNames(SPECIFIC_PURPOSES)}`,
    );
  }
  return purposes;
};

const namesOf = (laws: readonly Law[]): string => laws.map(({ name }) => name).join(" and ");

// What declares it as a law's own message names it: under which law, where the app is under more
// than one.
const underLaw = (at: string, law: Law, laws: readonly Law[]): string =>
  laws.length === 1 ? at : `${at}, under ${law.name},`;

interface AskedOfArgs {
  readonly field: CategoryField;
  readonly laws: readonly Law[];
  readonly holds: readonly PersonalDataKind[];
}

// The laws that ask a category for the field, by what it holds, and what is said of one that does
// not, as `AskedFault` says it in the types; `undefined` where every law that has the field does.
// Where none asks for its `special`, each law tells what is wrong with one given.
const askedOf = ({ field, laws, holds }: AskedOfArgs): GivenEachLawArgs["asked"] => {
  const having = laws.filter((law) => law.fields.includes(field));
  const onSpecial = (law: Law): boolean => heldAmong(holds, law.specialKinds).length > 0;
  if (field === "basis") {
    const asking = having.filter((law) => !(law.conditionForBasis && onSpecial(law)));
    return asking.length === having.length
      ? undefined
      : { laws: asking, unasked: "reads the condition in special in its place" };
  }
  if (field === "special") {
    const asking = having.filter(onSpecial);
    return asking.length === 0 || asking.length === having.length
      ? undefined
      : { laws: asking, unasked: "asks for none of what it holds" };
  }
  return undefined;
};

const declaredIn = (
  module: PersonalDataModule | undefined,
  laws: readonly Law[],
): DeclaredPersonalCategory[] => {
  if (module === undefined) return [];
  const { categories } = module;
  if (typeof categories !== "object" || categories === null || Array.isArray(categories)) {
    throw new ConfigurationError("bounda.personal-data.ts must export categories as an object");
  }
  return Object.entries(categories).map(([name, category]) => {
    const at = `bounda.personal-data.ts: category "${name}"`;
    if (name === DEFAULT_PERSONAL_CATEGORY) {
      throw new ConfigurationError(
        `${at} is the category of fields marked without one, and cannot be declared`,
      );
    }
    if (!NAME.test(name)) {
      throw new ConfigurationError(
        `${at} must start with a letter and hold only letters, digits, "-" and "_"`,
      );
    }
    let retention: Retention;
    try {
      retention = parseRetention(category?.retention);
    } catch {
      throw new ConfigurationError(
        `${at} must give its retention as a duration, such as "30d", milliseconds, or whole months or years, such as "6y"`,
      );
    }
    if (retention.months === 0 && retention.ms <= 0) {
      throw new ConfigurationError(`${at} must keep its data for more than no time`);
    }
    const purposes = listOf(category.purposes, isText);
    if (purposes === null) {
      throw new ConfigurationError(
        `${at} must name its purposes, at least one, each in words for the person`,
      );
    }
    const sources = listOf(category.sources, isSource);
    if (sources === null) {
      throw new ConfigurationError(
        `${at} must name its sources, at least one: "data-subject", "derived", or { kind: "third-party" or "public", name }`,
      );
    }
    const holds = holdsOf({ named: category.holds, at });
    const processedFor = processedForOf(category.processedFor, at);
    const { retired } = category;
    if (retired !== undefined && retired !== true) {
      throw new ConfigurationError(`${at} must give retired as true, or leave it out`);
    }
    const given = (field: CategoryField) => {
      if (category[field] !== undefined && !laws.some((law) => law.fields.includes(field))) {
        throw new ConfigurationError(
          `${at} gives its ${field}, which no law the app is under has: leave ${field} out`,
        );
      }
      const asked = askedOf({ field, laws, holds });
      if (category[field] !== undefined && asked?.laws.length === 0) {
        throw new ConfigurationError(
          `${at} gives its ${field}, which no law the app is under reads beside the condition in special: leave ${field} out`,
        );
      }
      return givenEachLaw({
        given: category[field],
        field,
        laws,
        at,
        ...(asked === undefined ? {} : { asked }),
      });
    };
    const [basis, special, criminal, erasureExemption] = [
      given("basis"),
      given("special"),
      given("criminal"),
      given("erasureExemption"),
    ];
    const declared = {
      name,
      retention,
      purposes,
      sources,
      holds,
      processedFor,
      retired: retired === true,
      claiming: laws.filter((law) => erasureExemption(law) !== undefined).map(({ name }) => name),
      under: Object.fromEntries(
        laws.map((law) => [
          law.name,
          law.readCategory({
            written: {
              basis: basis(law),
              special: special(law),
              criminal: criminal(law),
              erasureExemption: erasureExemption(law),
            },
            holds,
            processedFor,
            at: underLaw(at, law, laws),
          }),
        ]),
      ),
    };
    const mixing = declared.retired ? null : mixed(laws, holds);
    if (mixing !== null)
      throw new ConfigurationError(`${underLaw(at, mixing.law, laws)} ${mixing.why}`);
    const contradicted = contradiction(laws, declared);
    if (contradicted !== null) throw new ConfigurationError(`${at} ${contradicted}`);
    const erased = unkept(laws, declared);
    if (erased !== null) {
      const names = namesOf(erased.erasing);
      throw new ConfigurationError(
        `${at} claims an erasureExemption under ${namesOf(erased.claiming)}, while ${names} ${erased.erasing.length === 1 ? "does" : "do"} not keep it, so a forgetting erases it: declare what keeps it under ${names}, or leave erasureExemption out`,
      );
    }
    return declared;
  });
};

// As `NoGround` says it in the types.
const NO_GROUND = "asks none of a decision on no special categories of data";

const decisionsIn = (
  module: PersonalDataModule | undefined,
  laws: readonly Law[],
  known: ReadonlyMap<string, PersonalCategory>,
): DeclaredDecision[] => {
  if (module === undefined) return [];
  const { automatedDecisions } = module;
  if (
    typeof automatedDecisions !== "object" ||
    automatedDecisions === null ||
    Array.isArray(automatedDecisions)
  ) {
    throw new ConfigurationError(
      "bounda.personal-data.ts must export automatedDecisions as an object, {} when the app decides nothing about a person by automated means alone",
    );
  }
  return Object.entries(automatedDecisions).map(([name, decision]) => {
    const at = `bounda.personal-data.ts: automated decision "${name}"`;
    const [first, ...rest] =
      listOf(decision?.categories, (category): category is string =>
        known.has(category as string),
      ) ?? [];
    if (first === undefined) {
      throw new ConfigurationError(
        `${at} must name the categories it decides on, at least one, each declared or "default"`,
      );
    }
    const retired = [first, ...rest].find((category) => known.get(category)?.retired === true);
    if (retired !== undefined) {
      throw new ConfigurationError(
        `${at} decides on "${retired}", which bounda.personal-data.ts retired: no decision is made on a retired category`,
      );
    }
    for (const field of ["logic", "significance", "consequences"] as const) {
      if (!isText(decision[field])) {
        throw new ConfigurationError(`${at} must give its ${field} in words for the person`);
      }
    }
    if (typeof decision.profiling !== "boolean") {
      throw new ConfigurationError(`${at} must say whether it profiles the person`);
    }
    const { measures } = decision;
    if (measures !== undefined && !isText(measures)) {
      throw new ConfigurationError(`${at} must give its measures in words for the person`);
    }
    const categories: [string, ...string[]] = [first, ...rest];
    const decided = [...known.values()].filter((category) => categories.includes(category.name));
    // Under one law, or where none asks for it, each law tells what is wrong with a ground given.
    const having = laws.filter((law) => law.fields.includes("ground"));
    if (decision.ground !== undefined && having.length === 0) {
      throw new ConfigurationError(
        `${at} gives its ground, which no law the app is under has: leave ground out`,
      );
    }
    if (decision.about !== undefined && !laws.some((law) => law.fields.includes("about"))) {
      throw new ConfigurationError(
        `${at} gives its about, which no law the app is under has: leave about out`,
      );
    }
    const about = givenEachLaw({ given: decision.about, field: "about", laws, at });
    const asking = having.filter((law) => law.takesGround(decided));
    const ground = givenEachLaw({
      given: decision.ground,
      field: "ground",
      laws,
      at,
      ...(laws.length === 1 || asking.length === 0 || asking.length === having.length
        ? {}
        : { asked: { laws: asking, unasked: NO_GROUND } }),
    });
    return {
      name,
      categories,
      logic: decision.logic,
      significance: decision.significance,
      consequences: decision.consequences,
      profiling: decision.profiling,
      ...(measures === undefined ? {} : { measures }),
      under: Object.fromEntries(
        laws.map((law) => [
          law.name,
          law.readDecision({
            ground: ground(law),
            about: about(law),
            measures,
            categories: decided,
            at: underLaw(at, law, laws),
          }),
        ]),
      ),
    };
  });
};

/**
 * Throws `ConfigurationError` for a declaration the types would have refused, for a project that
 * skipped the type check.
 */
export const buildPersonalCategories: BuildPersonalCategoriesFunction = ({
  module,
  retention,
  laws: names,
  recorded,
  fields = new Map(),
}) => {
  const declaredLaws = lawsOf(module);
  const laws =
    names === undefined ? declaredLaws : declaredLaws.filter(({ name }) => names.includes(name));
  const underLaws = (category: DeclaredPersonalCategory): PersonalCategory => ({
    ...category,
    survives: survives(laws, category),
    objectable: objectable(laws, category),
    pendsObjection: pendsObjection(laws, category),
  });
  const declared = declaredIn(module, declaredLaws).map(underLaws);
  const fallback: PersonalCategory = {
    ...underLaws({
      name: DEFAULT_PERSONAL_CATEGORY,
      retention,
      purposes: [],
      sources: [],
      holds: null,
      processedFor: [],
      retired: false,
      claiming: [],
      under: Object.fromEntries(declaredLaws.map((law) => [law.name, law.undeclared])),
    }),
    pendsObjection: true,
  };
  const all = [fallback, ...declared];
  const byName = new Map(all.map((category) => [category.name, category]));
  const atStart = recorded === undefined ? undefined : new Set(recorded);
  return {
    laws,
    declaredLaws,
    all,
    declared,
    default: fallback,
    of: (name) => byName.get(name),
    ahead: (name) => atStart !== undefined && !byName.has(name) && !atStart.has(name),
    decisions: decisionsIn(module, declaredLaws, byName),
    fields,
  };
};

export interface CategoryTestFunction {
  (category: DeclaredPersonalCategory): boolean;
}

export const isDefaultCategory: CategoryTestFunction = (category) =>
  category.name === DEFAULT_PERSONAL_CATEGORY;

export interface CheckCategoryArgs {
  readonly categories: PersonalCategories;
  readonly category: string;
  /**
   * Where the mark is, for the message: `event customer.CustomerRegistered, field "email"`.
   */
  readonly at: string;
}

export interface CheckCategoryFunction {
  (args: CheckCategoryArgs): void;
}

export const checkCategory: CheckCategoryFunction = ({ categories, category, at }) => {
  const declared = categories.of(category);
  if (declared === undefined) {
    throw new ConfigurationError(
      `${at} is marked personal in the category "${category}", which bounda.personal-data.ts does not declare`,
    );
  }
  if (declared.retired) {
    throw new ConfigurationError(
      `${at} is marked personal in the category "${category}", which bounda.personal-data.ts retired: mark it in a category in use`,
    );
  }
};

/**
 * What checking the names of categories needs of the app's.
 */
export type CategoryNames = Pick<PersonalCategories, "of">;

export interface CheckCategoryNamesArgs {
  readonly categories: CategoryNames;
  readonly asked: unknown;
  /**
   * The call that names them, as its message says it.
   */
  readonly operation: string;
}

export interface CheckCategoryNamesFunction {
  (args: CheckCategoryNamesArgs): readonly string[];
}

/**
 * The categories a call names, each once. Throws `ValidationError` for none, or for a category the
 * app does not have.
 */
export const checkCategoryNames: CheckCategoryNamesFunction = ({
  categories,
  asked,
  operation,
}) => {
  if (!Array.isArray(asked) || asked.length === 0) {
    throw new ValidationError(`${operation} needs at least one category when it names them`, [
      { path: ["categories"], message: "Expected a non-empty array of categories" },
    ]);
  }
  const unknown = asked.filter(
    (category) => typeof category !== "string" || categories.of(category) === undefined,
  );
  if (unknown.length > 0) {
    throw new ValidationError(
      `${operation} names categories the app does not have: ${unknown.map((category) => JSON.stringify(category)).join(", ")}`,
      [
        {
          path: ["categories"],
          message: 'Expected categories bounda.personal-data.ts declares, or "default"',
        },
      ],
    );
  }
  return [...new Set(asked as string[])];
};

export interface FormatRetentionFunction {
  (retention: Retention): string;
}

const UNITS: readonly (readonly [string, number])[] = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
];

/**
 * A retention as configuration writes it, in the largest unit that divides it.
 */
export const formatRetention: FormatRetentionFunction = ({ months, ms }) => {
  if (months > 0) return months % 12 === 0 ? `${months / 12}y` : `${months}mo`;
  for (const [unit, size] of UNITS) {
    if (ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
};

interface Marked {
  readonly personal: { readonly categories: Readonly<Record<string, string>> } | null;
}

export interface CheckMarkedCategoriesArgs {
  readonly categories: PersonalCategories;
  readonly aggregates: {
    readonly byName: Readonly<
      Record<
        string,
        {
          readonly eventsByType: Readonly<Record<string, Marked>>;
          readonly commands: Readonly<Record<string, Marked>>;
        }
      >
    >;
  };
  readonly processes: { readonly all: readonly ({ readonly name: string } & Marked)[] };
  readonly readModels: Readonly<
    Record<
      string,
      { readonly fields: Readonly<Record<string, { readonly category: string | null }>> }
    >
  >;
}

export interface CheckMarkedCategoriesFunction {
  (args: CheckMarkedCategoriesArgs): void;
}

/**
 * Throws `ConfigurationError` for a field marked personal in a category the app does not declare,
 * or retired, which the types refuse, for a project that skipped the type check.
 */
export const checkMarkedCategories: CheckMarkedCategoriesFunction = ({
  categories,
  aggregates,
  processes,
  readModels,
}) => {
  const check = (marked: Marked, at: string): void => {
    for (const [field, category] of Object.entries(marked.personal?.categories ?? {})) {
      checkCategory({ categories, category, at: `${at}, field "${field}"` });
    }
  };
  // Each aggregate once, under the first name it is held by, its current one.
  const seen = new Set<object>();
  for (const [name, aggregate] of Object.entries(aggregates.byName)) {
    if (seen.has(aggregate)) continue;
    seen.add(aggregate);
    for (const [type, event] of Object.entries(aggregate.eventsByType)) {
      check(event, `Event ${name}.${type}`);
    }
    for (const [type, command] of Object.entries(aggregate.commands)) {
      check(command, `Command ${name}.${type}`);
    }
  }
  for (const process of processes.all) check(process, `State of process ${process.name}`);
  for (const [name, readModel] of Object.entries(readModels)) {
    for (const [field, { category }] of Object.entries(readModel.fields)) {
      if (category === null) continue;
      checkCategory({ categories, category, at: `Read model ${name}, field "${field}"` });
    }
  }
};

export interface CategoryNamesOfFunction {
  (registry: Pick<Registry, "personalData">): readonly string[];
}

// Read from the registry as it is, before `buildPersonalCategories` checks it.
export const categoryNamesOf: CategoryNamesOfFunction = (registry) => [
  DEFAULT_PERSONAL_CATEGORY,
  ...Object.keys(registry.personalData?.categories ?? {}),
];

export interface CheckRecordedCategoriesArgs {
  readonly categories: CategoryNames;
  /**
   * What the store's catalogue of categories held when read.
   */
  readonly recorded: readonly string[];
  // What the forget ledgers' entries the database has yet to read name.
  readonly unread?: readonly string[];
}

export interface CheckRecordedCategoriesFunction {
  (args: CheckRecordedCategoriesArgs): void;
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

/**
 * Throws `ConfigurationError` naming every category the store recorded, by a key or by a write that
 * names it, or that a forget ledger's entry the database has yet to read names, that the app
 * neither declares nor retires: this code cannot tell one it dropped, whose keys forgetting it at
 * once would destroy past their retention and exemptions, and whose name stored restrictions and
 * forgettings still hold, from one newer code declares, which keeps them.
 */
export const checkRecordedCategories: CheckRecordedCategoriesFunction = ({
  categories,
  recorded,
  unread = [],
}) => {
  const unknown = recorded.filter((name) => categories.of(name) === undefined);
  const unknownUnread = unread.filter(
    (name) => categories.of(name) === undefined && !unknown.includes(name),
  );
  if (unknown.length === 0 && unknownUnread.length === 0) return;
  const named = [
    ...(unknown.length === 0 ? [] : [`categories the store has recorded: ${quoted(unknown)}`]),
    ...(unknownUnread.length === 0
      ? []
      : [
          `categories the forget ledger names in entries the database has yet to read: ${quoted(unknownUnread)}`,
        ]),
  ].join(", and ");
  throw new ConfigurationError(
    `bounda.personal-data.ts neither declares nor retires ${named}. Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions`,
  );
};

export interface CheckAppliedCategoriesArgs {
  readonly categories: CategoryNames;
  readonly entries: readonly ForgetLedgerEntry[];
}

export interface CheckAppliedCategoriesFunction {
  (args: CheckAppliedCategoriesArgs): void;
}

// Before any entry applied by hand is: applying one records what it names, which the next start
// would refuse.
export const checkAppliedCategories: CheckAppliedCategoriesFunction = ({ categories, entries }) => {
  const unknown = [...new Set(entries.flatMap(categoriesOfEntry))].filter(
    (name) => categories.of(name) === undefined,
  );
  if (unknown.length === 0) return;
  throw new ValidationError(
    `applyAgain names categories the app does not have: ${quoted(unknown)}. Applying an entry records what it names, which the next start of this code would refuse: deploy code that declares them, or declare each again, its whole declaration with retired: true, first`,
    [{ path: ["entries"], message: "Expected categories the app declares or retires" }],
  );
};
