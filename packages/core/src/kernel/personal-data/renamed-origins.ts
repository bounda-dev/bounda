import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { typeOfStored } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { holderOf } from "../aggregate/stored-types.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { RESTORE_GENERATION } from "../shared/restores.ts";
import { acceptedFieldOf } from "./accepted-declaration.ts";
import { isSealed } from "./crypto.ts";
import { COMMAND_FIELDS, type DeclaredField, eventOwner } from "./field-categories.ts";
import { fedBy, olderShapeOf } from "./older-shapes.ts";
import { personYetNamed } from "./resealing.ts";

export interface CreateRenamedOriginsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly batchSize: number;
}

export interface RenamedOriginsArgs {
  readonly eventStore: Pick<EventStore, "readAll" | "lastPosition">;
  readonly checkpointStore: Pick<CheckpointStore, "get">;
  readonly declaration: AcceptedDeclaration | null;
  readonly personId: string;
  readonly origins: readonly KeyOrigin[];
  // The fields the code marks, by their ids.
  readonly marked: ReadonlyMap<string, Pick<DeclaredField, "category">>;
  // The categories the forgetting covers, `null` for the person whole.
  readonly scope: readonly string[] | null;
  // The categories it kept, `null` where nothing tells them.
  readonly kept: readonly string[] | null;
}

export interface RenamedOriginsFunction {
  (args: RenamedOriginsArgs): Promise<readonly KeyOrigin[]>;
}

export interface CreateRenamedOriginsFunction {
  (args: CreateRenamedOriginsArgs): RenamedOriginsFunction;
}

// The origins of an entry of the ledger that name a value taken from the clear by a field this
// database does not have, named as the events' upcasts name that field now. As they are where the
// value may not be where the forgetting found it: its field is in another category now, which may be
// a move that waited in the entry's database, or another field that holds something of the person in
// the clear is in a category forgotten alone, which it may have entered since. The walk that seals what is in the
// clear knows nothing of a renamed field from before, and would end what that database keeps.
export const createRenamedOrigins: CreateRenamedOriginsFunction = ({
  aggregates,
  processes,
  batchSize,
}) => {
  // By the id a field had, those it has now. The upcasts tell it whomever an event is about, so the
  // store is read once for every entry.
  const names = new Map<string, Set<string>>();
  // By the id a marked field has now, whom it holds a value in the clear of.
  const holders = new Map<string, Set<string>>();
  let read = 0;
  let generation = 0;
  const add = (to: Map<string, Set<string>>, id: string, value: string): void => {
    to.set(id, (to.get(id) ?? new Set()).add(value));
  };
  // What the ids of the event's fields may have started with: a type merged into another had an
  // identity of its own.
  const ownersOf = (event: StoredEvent, owner: string): ReadonlySet<string> => {
    const aggregate = aggregates.byName[event.aggregateType];
    if (aggregate === undefined) return new Set([owner]);
    const type = typeOfStored({ aggregates, ...event });
    const names = [...aggregate.lineage].filter(([, of]) => of.type === type);
    return new Set([owner, ...names.map(([name]) => `event:${aggregate.identity}.${name}`)]);
  };
  const note = (event: StoredEvent, marked: RenamedOriginsArgs["marked"]): void => {
    const owner = eventOwner({ aggregates, processes }, event);
    const held = holderOf(event);
    if (owner === null || held === null) return;
    // What is sealed is for its key to tell, and the upcasts read it as a forgetting leaves it.
    const payload = Object.fromEntries(
      Object.entries(held).map(([field, value]) => [field, isSealed(value) ? null : value]),
    );
    const shape = olderShapeOf({ event, aggregates });
    // One the upcasts cannot read tells nothing: what another event tells of its fields stands.
    const shapes = shape === null ? [payload] : (shape.shapesOf(payload) ?? []);
    const owners = ownersOf(event, owner);
    const now = new Set<string>();
    for (const [at, of] of shapes.entries()) {
      for (const [field, value] of isRecord(of) ? Object.entries(of) : []) {
        if (value === null || value === undefined) continue;
        const fed = shape === null ? [field] : (fedBy({ shape, payload, at, field }) ?? []);
        for (const id of fed.map((name) => `${owner}:${name}`)) {
          for (const former of owners) add(names, `${former}:${field}`, id);
          if (marked.has(id)) now.add(id);
        }
      }
    }
    if (now.size === 0) return;
    const person = event.person ?? personYetNamed({ event, aggregates, processes });
    if (person !== null) for (const id of now) add(holders, id, person);
  };
  const readOn = async ({
    eventStore,
    checkpointStore,
    marked,
  }: Pick<RenamedOriginsArgs, "eventStore" | "checkpointStore" | "marked">): Promise<void> => {
    const last = await eventStore.lastPosition();
    // Restored under the running app.
    const current = await checkpointStore.get(RESTORE_GENERATION);
    if (last < read || current !== generation) {
      names.clear();
      holders.clear();
      read = 0;
      generation = current;
    }
    while (read < last) {
      const events = await eventStore.readAll({ afterPosition: read, limit: batchSize });
      for (const event of events) note(event, marked);
      read = events.at(-1)?.position ?? last;
    }
  };
  return async ({
    eventStore,
    checkpointStore,
    kept,
    declaration,
    personId,
    origins,
    marked,
    scope,
  }) => {
    const accepted = (id: string): boolean => acceptedFieldOf(declaration, id) !== undefined;
    const unknown = origins.filter(({ from, field }) => from.includes(null) && !accepted(field));
    if (unknown.length === 0 || Object.keys(declaration?.fields ?? {}).length === 0) return origins;
    await readOn({ eventStore, checkpointStore, marked });
    const renamed = new Map<KeyOrigin, readonly string[]>();
    for (const origin of unknown) {
      const fields = [...(names.get(origin.field) ?? [])].filter(accepted);
      // By where the code marks it: where it is accepted may be a guess among those of every field
      // that went at once.
      if (fields.some((id) => marked.get(id)?.category !== origin.category)) return origins;
      if (fields.length > 0) renamed.set(origin, fields);
      // Of an event's field, no event that can be read holds anything in the clear. A command's, which
      // no event tells of, may be in any category now, and is not to end if the forgetting kept it.
      else if (origin.field.startsWith(COMMAND_FIELDS) && kept?.includes(origin.category) !== false)
        return origins;
    }
    if (renamed.size === 0) return origins;
    const known = new Set([...renamed.values()].flat().concat(origins.map(({ field }) => field)));
    const entered = [...marked].some(
      ([id, { category }]) =>
        scope?.includes(category) === true && !known.has(id) && holders.get(id)?.has(personId),
    );
    if (entered) return origins;
    return origins.flatMap((origin) =>
      (renamed.get(origin) ?? [origin.field]).map((field) => ({ ...origin, field })),
    );
  };
};
