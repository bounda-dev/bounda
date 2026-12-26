import type { AppLawStatements } from "../../modules/law-statements.ts";
import { statedUnder } from "./law.ts";
import { type SaidOfStoreArgs, saidOfStore } from "./store-safeguard.ts";

export interface StoreStatementsFunction {
  (args: SaidOfStoreArgs): AppLawStatements<"store">;
}

// What each law says of where a store keeps data, given the safeguard the store gives that law.
export const storeStatements: StoreStatementsFunction = (args) => {
  const placed = saidOfStore(args, (_, store) => store);
  return statedUnder<"store">(args.laws, (law) => law.store(args.storage, placed[law.name]));
};
