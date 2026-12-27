import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import { walkedPast } from "./accepted-declaration.ts";
import { COMMAND_FIELDS } from "./field-categories.ts";
import { placesOf } from "./field-moves.ts";

export interface CategoriesSinceArgs {
  readonly declaration: AcceptedDeclaration | null;
  // The fields the code marks today, by id.
  readonly marked: ReadonlyMap<string, unknown>;
  // What the ids of the record's fields start with, `null` for a command the code removed: a field
  // of any command by the same name may be its.
  readonly owner: string | null;
  readonly written: string;
  // `Infinity` for a stored command, which has none.
  readonly position: number;
}

export interface CategoriesSinceFunction {
  (args: CategoriesSinceArgs): (field: string) => readonly string[];
}

// Every category the database had a field in since a value of it was written, the one it was
// written in included: a walk seals what a move takes elsewhere under the key of where it goes, so
// the value itself no longer tells. One a walk went past counts as written before that move,
// whatever the clocks of two instances say. One of a field written before the code marked it, as a
// rename leaves it, was any of those of the same record the code marks no more.
export const categoriesSince: CategoriesSinceFunction = ({
  declaration,
  marked,
  owner,
  written,
  position,
}) => {
  const fields = Object.entries(declaration?.fields ?? {});
  const since = (field: AcceptedField): readonly string[] => {
    const places = placesOf(field);
    const there = places.findLastIndex(
      (place) => place.acceptedAt < written && !walkedPast(place, position),
    );
    return places.slice(Math.max(there, 0)).flatMap(({ categories }) => categories);
  };
  const formerly = (id: string): readonly string[] =>
    fields.flatMap(([other, accepted]) =>
      other.startsWith(`${id.slice(0, id.lastIndexOf(":"))}:`) && !marked.has(other)
        ? since(accepted)
        : [],
    );
  const named = (id: string, field: string): boolean =>
    owner === null
      ? id.startsWith(COMMAND_FIELDS) && id.endsWith(`:${field}`)
      : id === `${owner}:${field}`;
  return (field) => [
    ...new Set(
      fields.flatMap(([id, accepted]) =>
        named(id, field)
          ? [
              ...since(accepted),
              ...(placesOf(accepted).some(({ renamed = "" }) => written <= renamed)
                ? formerly(id)
                : []),
            ]
          : [],
      ),
    ),
  ];
};
