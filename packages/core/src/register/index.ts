import type { PortsConfig } from "../config/types.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { MarksPersonalData, ViewMarksPersonalData } from "../modules/personal.ts";
import type { Registry } from "../modules/registry.ts";

/**
 * Where a project registers its registry type, the type of its `ports` configuration and
 * that of `createTestApp`'s `ports`. The generator writes `.bounda/register.d.ts`, which
 * augments this interface with the three:
 *
 * ```ts
 * declare module "@bounda-dev/core/register" {
 *   interface Register {
 *     readonly registry: typeof registry;
 *     readonly ports: PortsConfig;
 *     readonly testPorts: TestPorts;
 *   }
 * }
 * ```
 *
 * After that `BoundaApp`, `boot()` and the integrations are typed for the project without a type
 * argument, and `defineConfig` and `createTestApp` check their `ports` against the
 * project's ports. It also registers `personalCategories`, the names of the categories
 * `bounda.personal-data.ts` declares, `never` without it, which `personal({ category })` and
 * `forget(person, { categories })` take, `retiredPersonalCategories`, those it retired, which
 * `forget` takes too, `forgettingReadModels`, the read models one of whose projections is
 * handed `PersonalDataForgotten`, as the generator read the values of their `on`, which
 * `AppDeclaresPersonalData` goes by, and `laws`, the privacy laws `bounda.personal-data.ts` names,
 * which decide what an implementation's `recipient` takes as its `kind` and its `safeguard`.
 * A host adapter may register `env`, the type of the environment implementations receive in
 * `create`: `@bounda-dev/cloudflare` registers `Cloudflare.Env`.
 */
export interface Register {}

/**
 * The registry type of the current project: the one registered through {@link Register}, or the
 * untyped `Registry` when none is.
 */
export type AppRegistry = Register extends { readonly registry: infer R extends Registry }
  ? R
  : Registry;

/**
 * The categories of personal data the current project declares in `bounda.personal-data.ts`, as
 * registered through {@link Register}: none without that file, and any name when no project is
 * registered.
 */
export type AppPersonalCategory = Register extends {
  readonly personalCategories: infer C extends string;
}
  ? C
  : string;

/**
 * The privacy laws the current project is under, in the order `bounda.personal-data.ts` names them
 * in `laws`, as registered through {@link Register}: the GDPR alone without that file, or when no
 * project is registered.
 */
export type AppLaws = Register extends { readonly laws: infer Laws extends readonly PrivacyLaw[] }
  ? Laws
  : ["gdpr"];

/**
 * The categories of personal data the current project retired in `bounda.personal-data.ts`, as
 * registered through {@link Register}: none without that file, or when no project is registered.
 */
export type AppRetiredPersonalCategory = Register extends {
  readonly retiredPersonalCategories: infer C extends string;
}
  ? C
  : never;

type ValuesOf<Entries> = Entries extends unknown ? Entries[keyof Entries] : never;

type AggregateOf<R extends Registry> = ValuesOf<R["aggregates"]>;

type EventModulesOf<Aggregate> = Aggregate extends { readonly events: infer Events }
  ? ValuesOf<Events>
  : never;

type EntryModulesOf<Aggregate, Key extends "commands" | "processes"> = Aggregate extends {
  readonly [K in Key]: infer Entries;
}
  ? ValuesOf<Entries> extends infer Entry
    ? Entry extends { readonly module: infer Module }
      ? Module
      : never
    : never
  : never;

type ViewOf<ReadModel> = ReadModel extends { readonly view: infer View } ? View : never;

// What a projection of bounda's events is handed: what its `on` names, which an `on` typed as any
// string may, or else the event its file names.
type HandedForgetting<Key, Module> = Module extends { readonly on: infer On }
  ? "PersonalDataForgotten" extends (On extends readonly (infer Each)[] ? Each : On)
    ? true
    : false
  : Key extends "personalDataForgotten"
    ? true
    : false;

type ProjectsForgetting<ReadModel> = ReadModel extends {
  readonly projections: { readonly bounda: infer Bounda };
}
  ? true extends { [Key in keyof Bounda]: HandedForgetting<Key, Bounda[Key]> }[keyof Bounda]
    ? true
    : false
  : false;

/**
 * Whether a registry declares personal data: it marks a field `personal()` or `person()`, of an
 * event's or a command's payload, of a process's state, or of a read model, or `Forgets`: a read
 * model projects bounda's `PersonalDataForgotten`. By default the registry's types say that, by a
 * projection's file name or by an `on` that names it, where an `on` typed as any string counts,
 * since its values are out of their reach; `AppDeclaresPersonalData` passes what `bounda generate`
 * read of them, as the start decides.
 */
export type RegistryDeclaresPersonalData<
  R extends Registry,
  Forgets extends boolean = ProjectsForgetting<ValuesOf<R["readModels"]>>,
> = true extends
  | MarksPersonalData<EventModulesOf<AggregateOf<R>>>
  | MarksPersonalData<EntryModulesOf<AggregateOf<R>, "commands">>
  | MarksPersonalData<EntryModulesOf<AggregateOf<R>, "processes">>
  | ViewMarksPersonalData<ViewOf<ValuesOf<R["readModels"]>>>
  | Forgets
  ? true
  : false;

// Whether a read model of the current project projects `PersonalDataForgotten`, as the
// generator registered it; as the registry's types say when nothing registered it.
type AppForgets<R extends Registry> = Register extends {
  readonly forgettingReadModels: infer Names extends string;
}
  ? [Names] extends [never]
    ? false
    : true
  : ProjectsForgetting<ValuesOf<R["readModels"]>>;

/**
 * Whether the current project, as registered through {@link Register}, declares personal data, as
 * `RegistryDeclaresPersonalData` says of the read models registered as `forgettingReadModels`, or
 * a category in `bounda.personal-data.ts`. `false` when no project is registered.
 */
export type AppDeclaresPersonalData = Register extends {
  readonly registry: infer R extends Registry;
}
  ? true extends
      | RegistryDeclaresPersonalData<R, AppForgets<R>>
      | ([AppPersonalCategory | AppRetiredPersonalCategory] extends [never] ? false : true)
    ? true
    : false
  : false;

/**
 * The type of the `ports` section of the current project's configuration: the one
 * registered through {@link Register}, or the untyped `PortsConfig` when none is.
 */
export type AppPortsConfig = Register extends {
  readonly ports: infer C extends PortsConfig;
}
  ? C
  : PortsConfig;

/**
 * What a test app hands each port, by aggregate or read model and port: an implementation's file
 * name, built as the app would build it, or any other value, which the handlers receive as it is.
 */
export type TestPortsChoice = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/**
 * What `createTestApp` takes as `ports`, by aggregate or read model and port: an implementation's file
 * name or a double of the port. The one registered through {@link Register}, or untyped values
 * when none is.
 */
export type AppTestPorts = Register extends {
  readonly testPorts: infer C extends TestPortsChoice;
}
  ? C
  : TestPortsChoice;

/**
 * The environment an implementation's `create` receives: the one registered through
 * {@link Register}, or string variables by name, as `process.env` holds them, when none is.
 */
export type AppEnv = Register extends { readonly env: infer E }
  ? E
  : Readonly<Record<string, string | undefined>>;

interface OptionalEnv {
  /**
   * The host's environment, which every port implementation's `create` receives. Defaults
   * to an empty object.
   */
  readonly env?: AppEnv;
}

interface RequiredEnv {
  /**
   * The host's environment, which every port implementation's `create` receives.
   */
  readonly env: AppEnv;
}

type ModulesOf<C> =
  C extends Readonly<Record<string, Readonly<Record<string, infer M>>>> ? M : never;

type BuildsWithCreate<R extends Registry> = [
  Extract<
    | ModulesOf<NonNullable<R["aggregates"][keyof R["aggregates"]]["ports"]>>
    | ModulesOf<NonNullable<R["readModels"][keyof R["readModels"]]["ports"]>>,
    { readonly create: unknown }
  >,
] extends [never]
  ? false
  : true;

/**
 * The `env` option of `createApp` and `createTestApp`: required when a host registers an
 * environment an empty object does not satisfy, such as `Cloudflare.Env`, and some implementation
 * of the registry exports `create`, which would receive it; optional otherwise, an empty object by
 * default.
 */
export type EnvSection<R extends Registry = Registry> =
  Record<never, never> extends AppEnv
    ? OptionalEnv
    : BuildsWithCreate<R> extends true
      ? RequiredEnv
      : OptionalEnv;
