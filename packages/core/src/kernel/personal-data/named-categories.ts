import { codePointOrder } from "../../adapter/sql/order.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { isRecord } from "../shared/merge-fields.ts";

export interface CategoriesNamedByFunction {
  (payload: unknown): readonly string[];
}

const namesIn = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];

const namesInEach = (value: unknown, fields: readonly string[]): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((entry) =>
        isRecord(entry) ? fields.flatMap((field) => namesIn(entry[field])) : [],
      )
    : [];

const nameInEach = (value: unknown, field: string): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const name = isRecord(entry) ? entry[field] : undefined;
        return typeof name === "string" ? [name] : [];
      })
    : [];

const sorted = (names: readonly string[]): readonly string[] =>
  [...new Set(names)].sort(codePointOrder);

export const categoriesNamedBy: CategoriesNamedByFunction = (payload) =>
  isRecord(payload)
    ? sorted([
        ...namesIn(payload.categories),
        ...namesIn(payload.retained),
        ...namesIn(payload.expired),
        ...namesInEach(payload.restrictions, ["categories"]),
        ...namesInEach(payload.recipients, ["categories", "retained"]),
        ...nameInEach(payload.lifts, "category"),
      ])
    : [];

export interface CategoriesOfEntryFunction {
  (entry: ForgetLedgerEntry): readonly string[];
}

export const categoriesOfEntry: CategoriesOfEntryFunction = (entry) =>
  sorted([
    ...(entry.categories ?? []),
    ...categoriesNamedBy(entry.restriction?.payload),
    ...(entry.disclosure === undefined ? [] : [entry.disclosure.category]),
  ]);
