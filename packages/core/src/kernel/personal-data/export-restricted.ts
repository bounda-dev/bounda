import type { StoredEvent } from "../../contracts/event.ts";
import { copiesOfKept } from "./event-store.ts";
import type { ExportedCategories, ExportedRestricted } from "./export.ts";

export interface WithCopiesOfKeptFunction {
  (args: {
    readonly event: StoredEvent;
    readonly of: ExportedCategories;
    readonly restricted: ExportedRestricted;
  }): ExportedRestricted;
}

// What is restricted by the category of its field, and what is so by the one it was copied from.
export const withCopiesOfKept: WithCopiesOfKeptFunction = ({ event, of, restricted }) => [
  ...new Set([...restricted, ...copiesOfKept(event).filter((field) => field in of)]),
];
