import type {
  AcceptedDeclaration,
  AcceptedDeclarationStore,
} from "../adapter/storage/accepted-declaration-store.ts";
import { createStoreEntries, type WithEntries } from "./entries.ts";

// The one entry's key, as the SQL stores keep their one row.
export const ACCEPTED_DECLARATION_SCOPE: "app" = "app";

export interface MemoryAcceptedDeclarationStore
  extends WithEntries<AcceptedDeclarationStore, typeof ACCEPTED_DECLARATION_SCOPE> {
  rows(): readonly Readonly<Record<string, unknown>>[];
}

export interface CreateMemoryAcceptedDeclarationStoreFunction {
  (): MemoryAcceptedDeclarationStore;
}

export const createMemoryAcceptedDeclarationStore: CreateMemoryAcceptedDeclarationStoreFunction =
  () => {
    const held = new Map<string, AcceptedDeclaration>();
    return {
      store: {
        get: async () => held.get(ACCEPTED_DECLARATION_SCOPE) ?? null,
        put: async (declaration) => {
          held.set(ACCEPTED_DECLARATION_SCOPE, declaration);
        },
      },
      entries: createStoreEntries(held, (scope) => scope),
      rows: () =>
        [...held].map(([scope, declaration]) => ({
          scope,
          declaration: JSON.stringify(declaration),
        })),
    };
  };
