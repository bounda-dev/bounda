import type { Storage } from "../../adapter/adapter.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type { ClaimKey } from "../../adapter/storage/inbox-ledger.ts";
import type { PersonalKeyStore } from "../../adapter/storage/personal-key-store.ts";
import {
  afterRename,
  type DeclaredRecipient,
  declaredAfter,
  disclosureKey,
  type ForgottenRecipient,
  forgottenKey,
  mergedDeclaration,
  type ReceivedCategories,
  type RecipientAddress,
  type RecipientStore,
  recipientKey,
  renames,
  type StoredDisclosure,
} from "../../adapter/storage/recipient-store.ts";
import type { PendingRecipientDeclaration } from "../../adapter/storage/tenant-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { TenantKeys } from "../personal-data/tenant-keys.ts";
import { runtimeText } from "../shared/runtime-text.ts";

export interface WriteDeclarationFunction {
  (
    transaction: {
      readonly recipients: Pick<RecipientStore, "rename" | "declare">;
      readonly personalKeys: Pick<PersonalKeyStore, "recordCategories">;
    },
    pending: Omit<PendingRecipientDeclaration, "id">,
  ): Promise<readonly DeclaredRecipient[]>;
}

// Resolves to every implementation declared, as `declare` does.
export const writeDeclaration: WriteDeclarationFunction = async (
  { recipients, personalKeys },
  pending,
) => {
  await personalKeys.recordCategories(pendingCategories([pending]));
  for (const rename of pending.renames) await recipients.rename(rename);
  return recipients.declare(pending.ports, pending.position, pending.at);
};

export interface PendingCategoriesFunction {
  (pending: readonly Pick<PendingRecipientDeclaration, "ports">[]): readonly string[];
}

// Every category the declarations name: a port is presumed told of its categories, so writing a
// declaration records them, and one not written yet names them in the store's catalogue all the
// same.
export const pendingCategories: PendingCategoriesFunction = (pending) => [
  ...new Set(pending.flatMap(({ ports }) => ports.flatMap(({ categories }) => categories))),
];

// Where the declarations a frozen tenant's starts could not write wait, read alike by every
// instance: the tenant key record, or this instance alone for an app that keeps none.
export interface PendingRecipients {
  // Those held, oldest first, as read last.
  held(): readonly PendingRecipientDeclaration[];
  refresh(): Promise<void>;
  // Rejects with `TenantForgottenError` once the tenant is forgotten.
  add(declaration: PendingRecipientDeclaration): Promise<void>;
  remove(ids: readonly string[]): Promise<void>;
}

export interface LocalPendingRecipientsFunction {
  (): PendingRecipients;
}

export const localPendingRecipients: LocalPendingRecipientsFunction = () => {
  let held: readonly PendingRecipientDeclaration[] = [];
  return {
    held: () => held,
    refresh: async () => undefined,
    add: async (declaration) => {
      held = [...held, declaration];
    },
    remove: async (ids) => {
      held = held.filter(({ id }) => !ids.includes(id));
    },
  };
};

export interface RecordedPendingRecipientsFunction {
  (
    keys: Pick<
      TenantKeys,
      "pendingRecipients" | "refresh" | "addPendingRecipients" | "removePendingRecipients"
    >,
  ): PendingRecipients;
}

// Those the tenant key record holds, which every instance reads, and which a frozen tenant may
// still write.
export const recordedPendingRecipients: RecordedPendingRecipientsFunction = (keys) => ({
  held: () => keys.pendingRecipients(),
  refresh: async () => {
    await keys.refresh();
  },
  add: (declaration) => keys.addPendingRecipients(declaration),
  remove: (ids) => keys.removePendingRecipients(ids),
});

export interface PendingRecipientsToReadFunction {
  (recorded: PendingRecipients): PendingRecipients;
}

// What an app that only reads goes by: those of the record, and its own start's, kept by no other.
export const pendingRecipientsToRead: PendingRecipientsToReadFunction = (recorded) => {
  const own = localPendingRecipients();
  return {
    held: () => [...recorded.held(), ...own.held()],
    refresh: () => recorded.refresh(),
    add: (declaration) => own.add(declaration),
    remove: (ids) => own.remove(ids),
  };
};

// The inbox ledger's handler under which each declaration is claimed, by its id, as it is written.
export const RECIPIENT_DECLARATION_HANDLER = "bounda:recipient-declaration";

// How long the instance that claimed a declaration owns it, as a crash leaves it.
export const DECLARATION_LEASE_MS = 30_000;

// What a claim whose declaration could not be written records as its error.
export const DECLARATION_FAILED = "the declaration of recipients could not be written";

// How long a writer that must wait for another's declaration waits between looks.
export const DECLARATION_RETRY_MS = 250;

const claimOf = ({ id }: PendingRecipientDeclaration): ClaimKey => ({
  handler: RECIPIENT_DECLARATION_HANDLER,
  eventId: id,
});

export interface UnwrittenFunction {
  (
    inboxLedger: Pick<Storage["inboxLedger"], "get">,
    held: readonly PendingRecipientDeclaration[],
  ): Promise<readonly PendingRecipientDeclaration[]>;
}

// Those of `held` the database holds not yet: one written may wait a moment to leave the record.
export const unwritten: UnwrittenFunction = async (inboxLedger, held) => {
  const left: PendingRecipientDeclaration[] = [];
  for (const declaration of held) {
    if ((await inboxLedger.get(claimOf(declaration)))?.status !== "succeeded") {
      left.push(declaration);
    }
  }
  return left;
};

// Writes `declaration` in one transaction with its claim's completion, so of every instance that
// writes it one does, once; resolves to whether another holds its claim, written then by none.
const heldElsewhere = async (
  storage: Pick<Storage, "transact" | "inboxLedger">,
  declaration: PendingRecipientDeclaration,
  clock: Clock,
): Promise<boolean> => {
  const key = claimOf(declaration);
  const claimId = await storage.inboxLedger.tryClaim({
    ...key,
    now: clock.now(),
    leaseMs: DECLARATION_LEASE_MS,
  });
  // A claim that succeeded is never handed out again.
  if (claimId === null) return (await storage.inboxLedger.get(key))?.status !== "succeeded";
  try {
    await storage.transact(async (transaction) => {
      await writeDeclaration(transaction, declaration);
      await transaction.inboxLedger.complete({ ...key, claimId });
    });
  } catch (error) {
    // Handed out again at once, rather than once its lease ends.
    await storage.inboxLedger
      .fail({ ...key, claimId, error: DECLARATION_FAILED })
      .catch(() => undefined);
    throw error;
  }
  return false;
};

export interface WritePendingRecipientsArgs {
  readonly storage: Pick<Storage, "transact" | "inboxLedger">;
  readonly pending: PendingRecipients;
  readonly clock: Clock;
  // Whether to wait for a declaration another instance is writing, as a start must before it
  // writes its own, rather than leave it to the next pass.
  readonly wait: boolean;
}

export interface WritePendingRecipientsFunction {
  (args: WritePendingRecipientsArgs): Promise<boolean>;
}

// Writes the declarations `pending` holds to the database, oldest first, each once whatever other
// instance writes it too, and removes them from `pending`; resolves to whether none is left. One
// another instance is writing stops it there, so none is written before an older one: it waits
// for it when `wait`, and resolves `false` otherwise. Rejects as a write of the storage does, as
// a frozen tenant's does.
export const writePendingRecipients: WritePendingRecipientsFunction = async ({
  storage,
  pending,
  clock,
  wait,
}) => {
  for (;;) {
    const [declaration] = pending.held();
    if (declaration === undefined) return true;
    if (await heldElsewhere(storage, declaration, clock)) {
      if (!wait) return false;
      await new Promise<void>((resume) => {
        clock.after(DECLARATION_RETRY_MS, resume);
      });
      await pending.refresh();
    } else {
      await pending.remove([declaration.id]);
    }
  }
};

interface RenamedByFunction {
  (
    pending: readonly Pick<PendingRecipientDeclaration, "renames">[],
  ): <Address extends RecipientAddress>(address: Address) => Address;
}

const renamedBy: RenamedByFunction = (pending) => (address) =>
  pending.reduce(
    (renamed, { renames: made }) =>
      made.reduce((held, rename) => afterRename(rename, held), renamed),
    address,
  );

const byAddress = (a: RecipientAddress, b: RecipientAddress): number =>
  codePointOrder(a.port, b.port) || codePointOrder(a.implementation, b.implementation);

export interface DeclarationKeyFunction {
  (declared: Pick<DeclaredRecipient, "port" | "implementation">): string;
}

// What tells one declaration from another: a port declared with no implementation goes by its own.
export const declarationKey: DeclarationKeyFunction = ({ port, implementation }) =>
  implementation === null ? port : recipientKey({ port, implementation });

const COUNT_PAGE = 1_000;

export interface DeclaredAfterOneFunction {
  (
    stored: readonly DeclaredRecipient[],
    pending: Omit<PendingRecipientDeclaration, "id">,
  ): DeclaredRecipient[];
}

// What a store that holds `stored` declares once `pending` is written.
export const declaredAfterOne: DeclaredAfterOneFunction = (stored, pending) => {
  const recipients = new Map(stored.map((recipient) => [declarationKey(recipient), recipient]));
  for (const rename of pending.renames) {
    for (const [key, former] of [...recipients]) {
      if (!renames(rename, former)) continue;
      const moved = afterRename(rename, former);
      const held = recipients.get(declarationKey(moved));
      const merged = held === undefined ? moved : mergedDeclaration(former, held);
      if (merged === null) continue;
      recipients.delete(key);
      recipients.set(declarationKey(moved), merged);
    }
  }
  const held = [...recipients.values()];
  for (const declared of pending.ports) {
    const row = declaredAfter({ held, declared, position: pending.position, at: pending.at });
    if (row !== null) recipients.set(declarationKey(row), row);
  }
  return [...recipients.values()].sort(
    (a, b) =>
      codePointOrder(a.port, b.port) ||
      codePointOrder(a.implementation ?? "", b.implementation ?? ""),
  );
};

const declaredOnceWritten = (
  stored: readonly DeclaredRecipient[],
  pending: readonly PendingRecipientDeclaration[],
): readonly DeclaredRecipient[] => pending.reduce(declaredAfterOne, stored);

export interface HeldRecipients {
  readonly declared: readonly DeclaredRecipient[];
  // What the store holds disclosures or counts of forgotten persons under.
  readonly holding: readonly RecipientAddress[];
  readonly recorded: readonly string[];
}

export interface DeclarationChanges {
  readonly recipients: readonly string[];
  readonly categories: readonly string[];
}

export interface DeclarationChangesFunction {
  (held: HeldRecipients, pending: Omit<PendingRecipientDeclaration, "id">): DeclarationChanges;
}

// Whether `after`, what writing a declaration leaves of `before`, is still `before`: a row kept
// keeps when it was declared, and its categories only grow.
const sameDeclaration = (
  after: DeclaredRecipient,
  before: DeclaredRecipient | undefined,
): boolean =>
  before !== undefined &&
  after.presumedThrough === before.presumedThrough &&
  after.caughtUpThrough === before.caughtUpThrough &&
  after.categories.every((category) => before.categories.includes(category));

// What writing `pending` would change in a store that holds `held`: the recipients, by port and
// implementation, whose declaration it would add, change or move, or whose disclosures and counts
// a rename would move, and the categories it would record. Nothing at all for one a start wrote
// already.
export const declarationChanges: DeclarationChangesFunction = (held, pending) => {
  const before = new Map(held.declared.map((recipient) => [declarationKey(recipient), recipient]));
  const after = new Map(
    declaredAfterOne(held.declared, pending).map((recipient) => [
      declarationKey(recipient),
      recipient,
    ]),
  );
  const recipients = new Set([
    ...[...after]
      .filter(([key, recipient]) => !sameDeclaration(recipient, before.get(key)))
      .map(([key]) => key),
    ...[...before.keys()].filter((key) => !after.has(key)),
    ...held.holding
      .filter((address) => pending.renames.some((rename) => renames(rename, address)))
      .map(recipientKey),
  ]);
  return {
    recipients: [...recipients].sort(codePointOrder),
    categories: pendingCategories([pending])
      .filter((category) => !held.recorded.includes(category))
      .sort(codePointOrder),
  };
};

export interface RefuseUnheldDeclarationArgs {
  readonly tenant: string;
  readonly recipients: Pick<RecipientStore, "declared" | "summary" | "forgottenCounts">;
  readonly recorded: readonly string[];
  readonly declaration: Omit<PendingRecipientDeclaration, "id">;
}

export interface RefuseUnheldDeclarationFunction {
  (args: RefuseUnheldDeclarationArgs): Promise<void>;
}

// Rejects with `ConfigurationError` a frozen start's declaration that changes what the store
// holds, for an app with no tenant key record to keep it in until the thaw.
export const refuseUnheldDeclaration: RefuseUnheldDeclarationFunction = async ({
  tenant,
  recipients,
  recorded,
  declaration,
}) => {
  const changes = declarationChanges(
    {
      declared: await recipients.declared(),
      holding: [...(await recipients.summary()), ...(await recipients.forgottenCounts())],
      recorded,
    },
    declaration,
  );
  if (changes.recipients.length === 0 && changes.categories.length === 0) return;
  const named = [
    ...(changes.recipients.length === 0 ? [] : [changes.recipients.join(", ")]),
    ...(changes.categories.length === 0 ? [] : [`categories ${changes.categories.join(", ")}`]),
  ].join("; ");
  throw runtimeText(
    new ConfigurationError(
      `Tenant ${tenant} is frozen, and this start declares recipients its database does not hold yet (${named}): with no runtime.personalData.tenantKeys, the declaration has nowhere every instance reads to wait for the thaw. Start this code once the tenant is unfrozen, or set runtime.personalData.keyWrapper and runtime.personalData.tenantKeys`,
    ),
  );
};

const disclosuresAfter = (
  stored: readonly StoredDisclosure[],
  rename: (disclosure: StoredDisclosure) => StoredDisclosure,
): StoredDisclosure[] => {
  const merged = new Map<string, StoredDisclosure>();
  for (const disclosure of stored) {
    const moved = rename(disclosure);
    const key = disclosureKey(moved);
    const held = merged.get(key);
    merged.set(
      key,
      held === undefined
        ? moved
        : {
            ...held,
            firstAt: (moved.firstAt < held.firstAt ? moved : held).firstAt,
            lastAt: (moved.lastAt > held.lastAt ? moved : held).lastAt,
          },
    );
  }
  return [...merged.values()].sort(
    (a, b) =>
      byAddress(a, b) ||
      codePointOrder(a.recipient, b.recipient) ||
      codePointOrder(a.category, b.category),
  );
};

const forgottenAfter = (
  stored: readonly ForgottenRecipient[],
  rename: (counted: ForgottenRecipient) => ForgottenRecipient,
): ForgottenRecipient[] => {
  const merged = new Map<string, ForgottenRecipient>();
  for (const counted of stored) {
    const moved = rename(counted);
    const key = forgottenKey(moved);
    const held = merged.get(key);
    merged.set(
      key,
      held === undefined ? moved : { ...held, persons: held.persons + moved.persons },
    );
  }
  return [...merged.values()];
};

export interface PendingRecipientsStoreFunction {
  (
    store: RecipientStore,
    pending: () => Promise<readonly PendingRecipientDeclaration[]>,
  ): RecipientStore;
}

// `store` as it reads once the pending declarations are written, in order.
export const pendingRecipientsStore: PendingRecipientsStoreFunction = (store, pending) => {
  const reading = async <T>(
    read: () => Promise<T>,
    after: (stored: T, declarations: readonly PendingRecipientDeclaration[]) => T | Promise<T>,
  ): Promise<T> => after(await read(), await pending());
  // The persons of an implementation and of each one renamed to it.
  const personsOf: RecipientStore["personsOf"] = async (args) => {
    const declarations = await pending();
    if (declarations.every(({ renames: made }) => made.length === 0)) return store.personsOf(args);
    const rename = renamedBy(declarations);
    const { port, implementation, after, limit } = args;
    const key = recipientKey({ port, implementation });
    const sources = (await store.summary()).filter(
      (source) => recipientKey(rename(source)) === key,
    );
    const pages = await Promise.all(
      sources.map((source) =>
        store.personsOf({
          port: source.port,
          implementation: source.implementation,
          after,
          limit,
        }),
      ),
    );
    return [...new Set(pages.flat())].sort(codePointOrder).slice(0, limit);
  };
  const countOf = async (address: RecipientAddress): Promise<number> => {
    let persons = 0;
    for (let after: string | null = null; ; ) {
      const page = await personsOf({ ...address, after, limit: COUNT_PAGE });
      persons += page.length;
      if (page.length < COUNT_PAGE) return persons;
      after = page.at(-1) ?? null;
    }
  };
  return {
    ...store,
    declared: () => reading(() => store.declared(), declaredOnceWritten),
    disclosures: (person) =>
      reading(
        () => store.disclosures(person),
        (stored, declarations) => disclosuresAfter(stored, renamedBy(declarations)),
      ),
    disclosuresOfMany: (persons) =>
      reading(
        () => store.disclosuresOfMany(persons),
        (stored, declarations) =>
          new Map(
            [...stored].map(([person, held]) => [
              person,
              disclosuresAfter(held, renamedBy(declarations)),
            ]),
          ),
      ),
    forgottenCounts: () =>
      reading(
        () => store.forgottenCounts(),
        (stored, declarations) => forgottenAfter(stored, renamedBy(declarations)),
      ),
    received: () =>
      reading(
        () => store.received(),
        (stored, declarations) => {
          const rename = renamedBy(declarations);
          const merged = new Map<string, ReceivedCategories>();
          for (const row of stored) {
            const moved = rename(row);
            const key = recipientKey(moved);
            const held = merged.get(key)?.categories ?? [];
            merged.set(key, {
              ...moved,
              categories: [...new Set([...held, ...row.categories])].sort(codePointOrder),
            });
          }
          return [...merged.values()].sort(byAddress);
        },
      ),
    summary: () =>
      reading(
        () => store.summary(),
        async (stored, declarations) => {
          const rename = renamedBy(declarations);
          // Counted again only where a rename merges what it moved, whose persons may overlap.
          const merged = new Map<string, RecipientAddress>();
          for (const { port, implementation } of stored) {
            const held = { port, implementation };
            const moved = rename(held);
            if (recipientKey(moved) !== recipientKey(held)) merged.set(recipientKey(moved), moved);
          }
          const counted = await Promise.all(
            [...merged.values()].map(async (address) => ({
              ...address,
              persons: await countOf(address),
            })),
          );
          return [
            ...stored.filter(
              (row) =>
                recipientKey(rename(row)) === recipientKey(row) && !merged.has(recipientKey(row)),
            ),
            ...counted,
          ].sort(byAddress);
        },
      ),
    personsOf,
  };
};

export interface WithPendingDeclarationsFunction {
  <S extends Pick<Storage, "recipients" | "transact" | "inboxLedger">>(
    storage: S,
    held: () => readonly PendingRecipientDeclaration[],
  ): S;
}

// `storage`, its transactions' included, reading recipients as `pendingRecipientsStore` does with
// those of `held` not written yet, as each reads its inbox ledger.
export const withPendingDeclarations: WithPendingDeclarationsFunction = (storage, held) => {
  const pending = (inboxLedger: Pick<Storage["inboxLedger"], "get">) => () =>
    unwritten(inboxLedger, held());
  return {
    ...storage,
    recipients: pendingRecipientsStore(storage.recipients, pending(storage.inboxLedger)),
    transact: (work) =>
      storage.transact((transaction) =>
        work({
          ...transaction,
          recipients: pendingRecipientsStore(
            transaction.recipients,
            pending(transaction.inboxLedger),
          ),
        }),
      ),
  };
};
