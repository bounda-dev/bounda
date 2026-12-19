import type { Adapter, ReadModelStorage } from "../../adapter/adapter.ts";
import { isAdapter } from "../../adapter/adapter.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import { lineageOf } from "../../modules/lineage.ts";
import { projectedTypes } from "../../modules/projection.ts";
import type { QueryModule } from "../../modules/query.ts";
import type { ReadModelEntry, Registry } from "../../modules/registry.ts";
import { type FieldsRecord, fieldBuilder } from "../../modules/view.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { categoryNamesOf } from "../personal-data/categories.ts";
import { checkIsNot } from "../personal-data/kinds.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { type SealedLayout, sealedLayoutOf } from "./sealed-rows.ts";

export interface ProjectionRuntime {
  readonly key: string;
  readonly aggregate: string;
  readonly on: readonly string[];
  readonly project: (args: Record<string, unknown>) => unknown;
}

/**
 * The fields of a read model marked `.person()` and `.personal()`, and its primary key, which
 * tells its rows apart in an export.
 */
export interface ReadModelPersonalData {
  readonly person: string;
  readonly personal: readonly string[];
  readonly primaryKey: string;
}

export interface ReadModelRuntime {
  readonly name: string;
  readonly fields: FieldsRecord;
  /**
   * How its rows are stored: `storage` holds them sealed, on `layout.stored`.
   */
  readonly layout: SealedLayout;
  /**
   * `null` for a read model without a field marked `.person()`.
   */
  readonly personalData: ReadModelPersonalData | null;
  readonly storage: ReadModelStorage;
  /**
   * Keyed by qualified event type, `order.OrderPlaced`.
   */
  readonly projectionsByEvent: Readonly<Record<string, readonly ProjectionRuntime[]>>;
  readonly queries: Readonly<Record<string, QueryModule>>;
}

export interface ReadModelsRuntime {
  readonly byName: Readonly<Record<string, ReadModelRuntime>>;
  close(): Promise<void>;
}

const groupByEvent = (
  projections: ReadModelEntry["projections"],
  aggregates: Registry["aggregates"],
): Record<string, readonly ProjectionRuntime[]> => {
  const grouped: Record<string, ProjectionRuntime[]> = {};
  for (const [aggregate, modules] of Object.entries(projections)) {
    const lineage = lineageOf(aggregates, aggregate);
    for (const [key, module] of Object.entries(modules)) {
      const runtime: ProjectionRuntime = {
        key: `${aggregate}.${key}`,
        aggregate,
        on: projectedTypes(key, module, lineage),
        project: module.project as ProjectionRuntime["project"],
      };
      for (const type of runtime.on) {
        const qualified = qualifiedEventType(aggregate, type);
        grouped[qualified] = [...(grouped[qualified] ?? []), runtime];
      }
    }
  }
  return grouped;
};

export interface AdapterForReadModelArgs {
  readonly name: string;
  readonly config: ResolvedConfig;
}

export interface AdapterForReadModelFunction {
  (args: AdapterForReadModelArgs): Adapter;
}

/**
 * The adapter a read model lives on: its own entry under `readModels`, or `storage`.
 */
export const adapterForReadModel: AdapterForReadModelFunction = ({ name, config }) => {
  const definition = config.readModels[name] ?? config.storage;
  if (!isAdapter(definition)) {
    throw new ConfigurationError(
      `Read model "${name}" is configured with "${definition.name}", which is a definition without factories. Import the adapter package's factory.`,
    );
  }
  return definition;
};

export interface CompileProjectionsArgs {
  readonly name: string;
  readonly entry: ReadModelEntry;
  // Whose lineage tells the event a projection named after a former name is handed.
  readonly aggregates: Registry["aggregates"];
}

export interface CompileProjectionsFunction {
  (args: CompileProjectionsArgs): Pick<ReadModelRuntime, "name" | "projectionsByEvent">;
}

export const compileProjections: CompileProjectionsFunction = ({ name, entry, aggregates }) => ({
  name,
  projectionsByEvent: groupByEvent(entry.projections, aggregates),
});

export interface PersonalDataOfArgs {
  readonly name: string;
  readonly entry: ReadModelEntry;
  readonly aggregates: Registry["aggregates"];
  readonly fields: FieldsRecord;
}

export interface PersonalDataOfFunction {
  (args: PersonalDataOfArgs): ReadModelPersonalData | null;
}

const FORGOTTEN = qualifiedEventType(BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT);

// Whether a projection of the read model is handed bounda's `PersonalDataForgotten`, whatever its
// file is named, as `.bounda/types.ts` decides it too.
const projectsForgetting = (entry: ReadModelEntry, aggregates: Registry["aggregates"]): boolean =>
  groupByEvent(entry.projections, aggregates)[FORGOTTEN] !== undefined;

/**
 * Throws `ConfigurationError` for the marks `.bounda/types.ts` also fails to compile on;
 * `checkReadModelPersons` refuses what the events a read model projects decide.
 */
export const personalDataOf: PersonalDataOfFunction = ({ name, entry, aggregates, fields }) => {
  const marked = (mark: string) =>
    Object.entries(fields)
      .filter(([, field]) => field.mark === mark)
      .map(([key]) => key);
  const persons = marked("person");
  const personal = marked("personal");
  if (persons.length > 1) {
    throw new ConfigurationError(
      `Read model "${name}" marks more than one field with .person(): ${persons.join(", ")}`,
    );
  }
  const [person] = persons;
  if (personal.length > 0 && person === undefined) {
    throw new ConfigurationError(
      `Read model "${name}" has fields marked .personal() and none marked .person(), the id of the person they belong to`,
    );
  }
  for (const field of personal) {
    checkIsNot({ named: fields[field]?.isNot, at: `Read model "${name}", field "${field}"` });
  }
  const clear = personal.filter((field) => fields[field]?.clear === true);
  if (clear.length > 0 && !projectsForgetting(entry, aggregates)) {
    throw new ConfigurationError(
      `Read model "${name}" keeps fields marked .personal({ clear: true }) (${clear.join(", ")}), so it needs a projection of ${PERSONAL_DATA_FORGOTTEN_EVENT}, such as projections/bounda/personal-data-forgotten.ts`,
    );
  }
  if (person === undefined) return null;
  // Every adapter refuses a read model without exactly one.
  const primaryKey = Object.keys(fields).find((key) => fields[key]?.isPrimaryKey) as string;
  return { person, personal, primaryKey };
};

export interface CheckReadModelPersonsArgs {
  readonly registry: Registry;
  readonly aggregates: AggregatesRuntime;
}

export interface CheckReadModelPersonsFunction {
  (args: CheckReadModelPersonsArgs): void;
}

// The rules `.bounda/types.ts` also fails to compile on that the events a read model projects
// decide. One that projects events with personal fields says whose each row is, or that it keeps
// nothing derived from them, so a redaction can tell which of its rows to hide; one that says whose
// with nothing marked `.personal()` keeps what it derives in the clear, so it projects
// `PersonalDataForgotten` to remove it.
export const checkReadModelPersons: CheckReadModelPersonsFunction = ({ registry, aggregates }) => {
  for (const [name, entry] of Object.entries(registry.readModels)) {
    const marks = Object.values(entry.view.fields({ f: fieldBuilder })).map(({ mark }) => mark);
    if (entry.view.holdsPersonalData === false) {
      if (marks.some((mark) => mark === "personal" || mark === "person")) {
        throw new ConfigurationError(
          `Read model "${name}" exports holdsPersonalData = false, so it marks no field with .personal() or .person()`,
        );
      }
      continue;
    }
    const person = marks.includes("person");
    if (person && marks.includes("personal")) continue;
    // By the events its projections are handed: a file may be named after a former name, or
    // export `on`.
    const personal = new Set(
      Object.entries(entry.projections).flatMap(([aggregate, projections]) => {
        const lineage = lineageOf(registry.aggregates, aggregate);
        return Object.entries(projections).flatMap(([key, module]) =>
          projectedTypes(key, module, lineage)
            .flatMap((type) => aggregates.byName[aggregate]?.eventsByType[type] ?? [])
            .filter((event) => (event.personal?.fields.length ?? 0) > 0)
            .map((event) => `${aggregate}.${event.key}`),
        );
      }),
    );
    if (personal.size === 0) continue;
    if (!person) {
      throw new ConfigurationError(
        `Read model "${name}" projects events with personal fields (${[...personal].join(", ")}), so it needs a field marked .person(), the id of the person each row is about, or export const holdsPersonalData = false from its view.ts when it keeps nothing derived from that data`,
      );
    }
    if (!projectsForgetting(entry, registry.aggregates)) {
      throw new ConfigurationError(
        `Read model "${name}" projects personal data (${[...personal].join(", ")}), so it needs fields marked .personal() or a projection of ${PERSONAL_DATA_FORGOTTEN_EVENT}, such as projections/bounda/personal-data-forgotten.ts`,
      );
    }
  }
};

const buildReadModel = async (
  name: string,
  entry: ReadModelEntry,
  aggregates: Registry["aggregates"],
  config: ResolvedConfig,
  logger: Logger,
  categories: readonly string[],
): Promise<ReadModelRuntime> => {
  const fields = entry.view.fields({ f: fieldBuilder });
  const personalData = personalDataOf({ name, entry, aggregates, fields });
  const layout = sealedLayoutOf({ readModel: name, fields, categories });
  const projections = compileProjections({ name, entry, aggregates });
  const storage = await adapterForReadModel({ name, config }).createReadModel<
    Record<string, unknown>
  >({
    name,
    fields: layout.stored,
    logger,
  });
  return { ...projections, fields, layout, personalData, storage, queries: entry.queries };
};

export interface BuildReadModelsArgs {
  readonly registry: Registry;
  readonly config: ResolvedConfig;
  readonly logger: Logger;
}

export interface BuildReadModelsFunction {
  (args: BuildReadModelsArgs): Promise<ReadModelsRuntime>;
}

/**
 * Opens every read model, or none: when one fails, those already open are closed again.
 */
export const buildReadModels: BuildReadModelsFunction = async ({ registry, config, logger }) => {
  const settled = await Promise.allSettled(
    Object.entries(registry.readModels).map(
      async ([name, entry]) =>
        [
          name,
          await buildReadModel(
            name,
            entry,
            registry.aggregates,
            config,
            logger,
            categoryNamesOf(registry),
          ),
        ] as const,
    ),
  );
  const entries = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed !== undefined) {
    await Promise.all(
      entries.map(([, readModel]) => readModel.storage.close().catch(() => undefined)),
    );
    throw failed.reason;
  }
  const byName = Object.fromEntries(entries);
  return {
    byName,
    close: async () => {
      await Promise.all(Object.values(byName).map((readModel) => readModel.storage.close()));
    },
  };
};

export interface ReadModelsMarkPersonalFunction {
  (registry: Pick<Registry, "readModels">): boolean;
}

export interface ReadModelsProjectForgettingFunction {
  (registry: Pick<Registry, "aggregates" | "readModels">): boolean;
}

/**
 * Whether any read model of the registry marks a field `.personal()`, which then needs keys.
 */
export const readModelsMarkPersonal: ReadModelsMarkPersonalFunction = (registry) =>
  Object.values(registry.readModels).some((entry) =>
    Object.values(entry.view.fields({ f: fieldBuilder })).some(({ mark }) => mark === "personal"),
  );

// Whether any read model of the registry marks a field `.personal()` or `.person()`.
export const readModelsMarkPersonalData: ReadModelsMarkPersonalFunction = (registry) =>
  Object.values(registry.readModels).some((entry) =>
    Object.values(entry.view.fields({ f: fieldBuilder })).some(
      ({ mark }) => mark === "personal" || mark === "person",
    ),
  );

// Whether any read model projects bounda's `PersonalDataForgotten`, removing what it keeps of a
// person: what a restore would bring back without a forget ledger, whatever it marks.
export const readModelsProjectForgetting: ReadModelsProjectForgettingFunction = (registry) =>
  Object.values(registry.readModels).some((entry) =>
    projectsForgetting(entry, registry.aggregates),
  );
