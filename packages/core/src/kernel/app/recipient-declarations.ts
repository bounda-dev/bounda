import type { Storage } from "../../adapter/adapter.ts";
import { type DeclaredRecipient, recipientKey } from "../../adapter/storage/recipient-store.ts";
import type { PendingRecipientDeclaration } from "../../adapter/storage/tenant-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { TenantForgottenError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import {
  currentAddress,
  declaredPorts,
  type RecipientsRuntime,
  recipientRenames,
} from "../recipients/build.ts";
import { checkCatchUpsNamed } from "../recipients/notices.ts";
import {
  type PendingRecipients,
  refuseUnheldDeclaration,
  writeDeclaration,
  writePendingRecipients,
} from "../recipients/pending.ts";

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

export interface DeclareRecipientsArgs {
  readonly recipients: RecipientsRuntime;
  readonly written: Pick<GuardedStorage, "eventStore" | "recipients" | "transact">;
  // The database as the adapter opened it.
  readonly opened: Storage;
  readonly hierarchy: KeyHierarchy | null;
  readonly pendingDeclarations: PendingRecipients;
  readonly pendingWriters: Pick<PendingWriters, "writePending">;
  readonly recordedCategories: readonly string[];
  readonly frozenAtStart: boolean;
  readonly tenant: string;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface DeclareRecipientsFunction {
  (args: DeclareRecipientsArgs): Promise<readonly DeclaredRecipient[]>;
}

export const declareRecipients: DeclareRecipientsFunction = async ({
  recipients,
  written,
  opened: adapted,
  hierarchy,
  pendingDeclarations,
  pendingWriters: { writePending },
  recordedCategories,
  frozenAtStart,
  tenant: tenantId,
  ids,
  clock,
  logger,
}) => {
  // What was disclosed under a former name is its successor's, presumption included.
  const declaration: Omit<PendingRecipientDeclaration, "id"> = {
    renames: recipientRenames(recipients),
    ports: declaredPorts(recipients),
    position: await written.eventStore.lastPosition(),
    at: clock.now().toISOString(),
  };
  // A frozen tenant's wait in the record, read as written by every instance until the thaw
  // writes them; one forgotten meanwhile has no recipient to declare any more. Those left by
  // earlier starts are written before this one's, so none overwrites a later declaration.
  // A port behind that this code no longer names would never catch up: refused before this
  // start's declaration is written or waits anywhere, so the code before it still starts.
  let declaredRecipients: readonly DeclaredRecipient[];
  if (frozenAtStart) {
    checkCatchUpsNamed({ declared: await written.recipients.declared(), recipients });
    // With no tenant key record, the declaration would wait in this instance alone, which no
    // other instance or later start reads: one that changes what the database holds waits for
    // the thaw instead.
    if (hierarchy === null) {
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
    if ((await adapted.fence.read()).state === "open") await writePending(adapted, true);
    declaredRecipients = await written.recipients.declared();
  } else {
    await writePending(adapted, true);
    // In the transaction that writes the declaration, which a refusal rolls back.
    declaredRecipients = await written.transact(async (transaction) => {
      checkCatchUpsNamed({ declared: await transaction.recipients.declared(), recipients });
      return writeDeclaration(transaction, declaration);
    });
  }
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
};
