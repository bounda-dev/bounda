import type { AcceptedDeclarationStore } from "../../adapter/storage/accepted-declaration-store.ts";
import type { KeptAsMuchFunction } from "../read-model/sealing-keys.ts";
import { keepsAsMuch, waitsIn } from "./accepted-declaration.ts";
import type { PersonalCategories } from "./categories.ts";

// What a copy of a field on its way to another category goes by, as the database accepted it now.
export interface FieldMovesTold {
  keptAsMuch(): Promise<KeptAsMuchFunction>;
  // Whether what the field of that id holds in the category waits there for the operator.
  waits(id: string, category: string): Promise<boolean>;
}

export interface FieldMovesToldArgs {
  readonly acceptedDeclaration: Pick<AcceptedDeclarationStore, "get">;
  // As the code declares them.
  readonly categories: PersonalCategories;
}

export interface FieldMovesToldFunction {
  (args: FieldMovesToldArgs): FieldMovesTold;
}

export const fieldMovesTold: FieldMovesToldFunction = ({ acceptedDeclaration, categories }) => ({
  keptAsMuch: async () => {
    const declaration = await acceptedDeclaration.get();
    return (from, into) => keepsAsMuch({ declaration, categories, from, into });
  },
  waits: async (id, category) => waitsIn(await acceptedDeclaration.get(), id, category),
});
