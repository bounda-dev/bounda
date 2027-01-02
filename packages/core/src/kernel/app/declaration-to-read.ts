import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import {
  type CreateDeclarationAcceptanceArgs,
  createDeclarationAcceptance,
  type DeclarationAcceptance,
} from "../personal-data/accepted-declaration.ts";

export interface DeclarationToRead {
  // The declaration the database would hold once an app started on it.
  readonly acceptedDeclaration: Storage["acceptedDeclaration"];
  readonly changes: DeclarationAcceptance["changes"];
}

export interface CreateDeclarationToReadArgs
  extends Omit<CreateDeclarationAcceptanceArgs, "storage" | "walkAll" | "endedTold"> {
  readonly storage: Storage;
  readonly logger: Logger;
}

export interface CreateDeclarationToReadFunction {
  (args: CreateDeclarationToReadArgs): () => Promise<DeclarationToRead>;
}

// What the code's declaration changes of what the database accepted, for an app that only reads. An
// app accepts by itself, as it starts, all that destroys nothing, and what is left is what waits for
// an operator: the same is done here on a copy of the declaration kept in memory, taken anew each
// time, and thrown away.
export const createDeclarationToRead: CreateDeclarationToReadFunction = ({
  storage,
  ledger,
  logger,
  ...args
}) => {
  return async () => {
    let held = await storage.acceptedDeclaration.get();
    const acceptedDeclaration = {
      get: async () => held,
      put: async (declaration: AcceptedDeclaration) => {
        held = declaration;
      },
    };
    const acceptance = createDeclarationAcceptance({
      ...args,
      storage: {
        fence: storage.fence,
        acceptedDeclaration,
        transact: (work) => work({ ...storage, acceptedDeclaration } as StorageTransaction),
      },
      ledger:
        ledger === null
          ? null
          : { readMark: (name) => ledger.readMark(name), raiseMark: async () => undefined },
      walkAll: async () => undefined,
      logger: silentLogger,
    });
    await acceptance
      .current()
      .catch((error: unknown) =>
        logger.error(
          "what the database would accept of the personal data declaration could not be told: the changes listed are those against what it accepted",
          { error },
        ),
      );
    return { acceptedDeclaration, changes: acceptance.changes };
  };
};
