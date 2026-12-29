import { codePointOrder } from "../../adapter/sql/order.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import type { HeldPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import { acceptedFieldOf } from "./accepted-declaration.ts";

export interface MergedOriginsFunction {
  (origins: readonly KeyOrigin[]): readonly KeyOrigin[];
}

const byKey = (a: string | null, b: string | null): number => codePointOrder(a ?? "", b ?? "");

// Each field of each category once, with every key named for it.
export const mergedOrigins: MergedOriginsFunction = (origins) => {
  const merged = new Map<string, KeyOrigin>();
  for (const { category, field, from } of origins) {
    const id = JSON.stringify([category, field]);
    const all = new Set([...(merged.get(id)?.from ?? []), ...from]);
    merged.set(id, { category, field, from: [...all].sort(byKey) });
  }
  return [...merged.values()].sort(
    (a, b) => codePointOrder(a.category, b.category) || codePointOrder(a.field, b.field),
  );
};

export interface SameOriginsFunction {
  (a: readonly KeyOrigin[], b: readonly KeyOrigin[]): boolean;
}

export const sameOrigins: SameOriginsFunction = (a, b) =>
  JSON.stringify(mergedOrigins(a)) === JSON.stringify(mergedOrigins(b));

export interface OriginsUnderFunction {
  (keys: readonly Pick<HeldPersonalKey, "origins">[]): readonly KeyOrigin[];
}

// Where what the keys sealed was before, as an entry of the forgetting that takes them names it.
export const originsUnder: OriginsUnderFunction = (keys) =>
  mergedOrigins(keys.flatMap(({ origins = [] }) => origins));

export interface ClearByFunction {
  (declaration: AcceptedDeclaration | null, origins: readonly KeyOrigin[]): ReadonlySet<string>;
}

// The categories where the keys a forgetting names had what they took from the clear, of the fields
// this database accepted.
export const clearBy: ClearByFunction = (declaration, origins) =>
  new Set(
    origins.flatMap(({ category, field, from }) =>
      from.includes(null) && acceptedFieldOf(declaration, field) !== undefined ? [category] : [],
    ),
  );

export interface UntoldOriginsFunction {
  (
    keys: readonly Pick<HeldPersonalKey, "origins">[],
    told: readonly KeyOrigin[] | undefined,
  ): readonly KeyOrigin[];
}

// Those the keys name that an entry written before does not.
export const untoldOrigins: UntoldOriginsFunction = (keys, told = []) =>
  originsUnder(keys).filter(({ category, field, from }) => {
    const known = told.find((one) => one.category === category && one.field === field);
    return !from.every((key) => known?.from.includes(key));
  });
