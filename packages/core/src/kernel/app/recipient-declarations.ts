import type { Storage } from "../../adapter/adapter.ts";
import { type DeclaredRecipient, recipientKey } from "../../adapter/storage/recipient-store.ts";
import type { PendingRecipientDeclaration } from "../../adapter/storage/tenant-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { TenantForgottenError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import {
  currentAddress,
  portsWithLost,
  type RecipientsRuntime,
  recipientRenames,
} from "../recipients/build.ts";
import { checkCatchUpsNamed } from "../recipients/notices.ts";
import {
  declaredAfterOne,
  type PendingRecipients,
  refuseUnheldDeclaration,
  writeDeclaration,
  writePendingRecipients,
} from "../recipients/pending.ts";
import type { KnownRecipient, RecipientLedger } from "../recipients/recipient-ledger.ts";

export interface CreatePendingWritersArgs {
  readonly pendingDeclarations: PendingRecipients;
  // The database as the adapter opened it.
  readonly opened: Storage;
  readonly clock: Clock;
  readonly logger: Logger;
}

// Writes the declarations of recipients the starts on a frozen tenant could not.
export interface PendingWriters {
  writePending(storage: Storage, wait: boolean): Promise<boolean>;
  settlePending(): Promise<void>;
}

export interface CreatePendingWritersFunction {
  (args: CreatePendingWritersArgs): PendingWriters;
}

export const createPendingWriters: CreatePendingWritersFunction = ({
  pendingDeclarations,
  opened: adapted,
  clock,
  logger,
}) => {
  // Writes what the record holds, `wait`ing for one another instance writes, as `storage` writes.
  const writePending = (storage: Storage, wait: boolean): Promise<boolean> =>
    writePendingRecipients({ storage, pending: pendingDeclarations, clock, wait });
  // On every pass of a tenant not frozen, whichever instance's start left them; one another
  // instance writes is left to the next.
  const settlePending = async (): Promise<void> => {
    try {
      await writePending(adapted, false);
    } catch (error) {
      logger.error("the declarations of recipients the freeze held could not be written yet", {
        error,
      });
    }
  };
  return { writePending, settlePending };
};

export interface CreateRecipientDeclarationsArgs {
  readonly recipients: RecipientsRuntime;
  readonly categories: Pick<PersonalCategories, "of">;
  readonly written: Pick<GuardedStorage, "eventStore" | "recipients" | "transact">;
  // The database as the adapter opened it.
  readonly opened: Storage;
  readonly hierarchy: KeyHierarchy | null;
  readonly pendingDeclarations: PendingRecipients;
  readonly pendingWriters: Pick<PendingWriters, "writePending">;
  readonly recordedCategories: readonly string[];
  // What the forget ledger holds of the recipients declared; `null` without one.
  readonly ledger: RecipientLedger | null;
  readonly tenant: string;
  // Whether the app only reads: what it declares waits in this instance alone, and is never written.
  readonly readOnly?: boolean;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface RecipientDeclarations {
  // Declares the app's recipients, with those a restored copy lost, and resolves to every one the
  // database declares. While the ledger cannot be read to tell those lost it writes none, which it
  // leaves for `current`, and resolves to what it would declare had none been lost.
  declare(args: { readonly frozen: boolean }): Promise<readonly DeclaredRecipient[]>;
  // Told that the database was restored under the app: declares them again, or leaves it for
  // `current` when it cannot.
  restored(): Promise<void>;
  // Declares them now if they are not yet, or not again in a database restored under the app, and
  // rejects when it cannot: whom a forgetting tells goes by them.
  current(): Promise<void>;
  // On every pass of a tenant not frozen: writes in the ledger what the database declares, until it
  // took it, and declares first what `current` would.
  settle(): Promise<void>;
}

export interface CreateRecipientDeclarationsFunction {
  (args: CreateRecipientDeclarationsArgs): RecipientDeclarations;
}

export const createRecipientDeclarations: CreateRecipientDeclarationsFunction = ({
  recipients,
  categories,
  written,
  opened: adapted,
  hierarchy,
  pendingDeclarations,
  pendingWriters: { writePending },
  recordedCategories,
  ledger,
  tenant: tenantId,
  readOnly = false,
  ids,
  clock,
  logger,
}) => {
  let settled = ledger === null;
  // Whether it was logged that the ledger takes nothing.
  let refused = false;
  const write = async (declared: () => Promise<readonly DeclaredRecipient[]>): Promise<void> => {
    if (settled) return;
    try {
      await ledger?.record(await declared());
      refused = false;
      settled = true;
    } catch (error) {
      if (!refused) {
        logger.error("the forget ledger did not take the recipients the database declares yet", {
          error,
        });
      }
      refused = true;
    }
  };
  // What was disclosed under a former name is its successor's, presumption included.
  const renames = recipientRenames(recipients);
  const declarationWith = (
    known: readonly KnownRecipient[],
    declared: readonly DeclaredRecipient[],
    position: number,
  ): Omit<PendingRecipientDeclaration, "id"> => {
    const { ports, left } = portsWithLost({
      recipients,
      known,
      declared,
      categories,
    });
    if (left.length > 0) {
      logger.warn(
        "the forget ledger holds ports the restored database lost, and the app has none of them: their recipients, presumed to hold personal data, are told of nothing until it does",
        { ports: left },
      );
    }
    return { renames, ports, position, at: clock.now().toISOString() };
  };
  const declare = async (
    frozen: boolean,
    known: readonly KnownRecipient[],
    checkNamed: (declared: readonly DeclaredRecipient[]) => void = () => undefined,
  ): Promise<readonly DeclaredRecipient[]> => {
    // A frozen tenant's wait in the record, read as written by every instance until the thaw
    // writes them; one forgotten meanwhile has no recipient to declare any more. Those left by
    // earlier starts are written before this one's, so none overwrites a later declaration.
    if (frozen) {
      const declared = await written.recipients.declared();
      checkNamed(declared);
      const declaration = declarationWith(known, declared, await written.eventStore.lastPosition());
      // With no tenant key record, the declaration would wait in this instance alone, which no
      // other instance or later start reads: one that changes what the database holds waits for
      // the thaw instead.
      if (hierarchy === null && !readOnly) {
        await refuseUnheldDeclaration({
          tenant: tenantId,
          recipients: adapted.recipients,
          recorded: recordedCategories,
          declaration,
        });
      }
      await pendingDeclarations.add({ id: ids.next(), ...declaration }).catch((error: unknown) => {
        if (!(error instanceof TenantForgottenError)) throw error;
      });
      // A thaw that lowered the fence meanwhile writes no declaration added after it.
      if (!readOnly && (await adapted.fence.read()).state === "open") {
        await writePending(adapted, true);
      }
      settled = ledger === null;
      return written.recipients.declared();
    }
    await writePending(adapted, true);
    const position = await written.eventStore.lastPosition();
    // In the transaction that writes the declaration, which a refusal rolls back.
    const declaredRecipients = await written.transact(async (transaction) => {
      const declared = await transaction.recipients.declared();
      checkNamed(declared);
      return writeDeclaration(transaction, declarationWith(known, declared, position));
    });
    settled = ledger === null;
    await write(async () => declaredRecipients);
    return declaredRecipients;
  };
  // A port behind that this code no longer names would never catch up: a start is refused before
  // its declaration is written or waits anywhere, so the code before it still starts.
  const checkNamed = (declared: readonly DeclaredRecipient[]): void =>
    checkCatchUpsNamed({ declared, recipients });
  // Those declared only spare the ledger a read.
  const knownNow = async (): Promise<readonly KnownRecipient[]> =>
    ledger === null ? [] : ledger.known(await written.recipients.declared().catch(() => undefined));
  // How many times it was left to be declared, and through which of them it was.
  let left = 0;
  let declaredFor = 0;
  let declaring: Promise<void> | null = null;
  const declareAgain = async (): Promise<void> => {
    while (declaredFor < left) {
      const through = left;
      const { state } = await adapted.fence.read();
      if (state !== "forgotten") {
        await declare(state === "frozen", await knownNow());
      }
      declaredFor = through;
    }
  };
  // Asked again once one under way ends, which may have begun before the last was left.
  const current = async (): Promise<void> => {
    while (declaredFor < left) {
      declaring ??= declareAgain().finally(() => {
        declaring = null;
      });
      await declaring;
    }
  };
  const declareAtStart = async (frozen: boolean): Promise<readonly DeclaredRecipient[]> => {
    let known: readonly KnownRecipient[] = [];
    try {
      known = await knownNow();
    } catch (error) {
      logger.warn("the forget ledger could not be read for the recipients a restore lost yet", {
        error,
      });
      left += 1;
      // Written by none: which was the first is not known, nor told apart later. The reconciliation
      // refuses the start, unless the ledger is back by then, or the tenant is frozen.
      const declared = await written.recipients.declared();
      checkNamed(declared);
      return declaredAfterOne(
        declared,
        declarationWith([], declared, await written.eventStore.lastPosition()),
      );
    }
    return declare(frozen, known, checkNamed);
  };
  return {
    declare: async ({ frozen }) => {
      const declaredRecipients = await declareAtStart(frozen);
      for (const { persons, ...address } of await written.recipients.summary()) {
        const { port, implementation } = currentAddress(recipients)(address);
        if (recipients.byPort[port]?.implementations.has(implementation) !== true) {
          logger.warn(
            "a recipient holds personal data and the app has not the implementation it went through: what it is told of goes to dead letters",
            { recipient: recipientKey(address), persons },
          );
        }
      }
      return declaredRecipients;
    },
    restored: async () => {
      left += 1;
      await current().catch((error: unknown) => {
        logger.error("the recipients could not be declared again in the database restored yet", {
          error,
        });
      });
    },
    current,
    settle: async () => {
      // Which logs nothing: whatever forgets, or reconciles, rejects with it.
      await current().catch(() => undefined);
      await write(() => written.recipients.declared());
    },
  };
};
