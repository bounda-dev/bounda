import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { TenantForgetting } from "../../adapter/storage/tenant-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  CategoryAheadError,
  ConfigurationError,
  RestoreUnreconciledError,
  type TenantForgottenError,
  TenantFrozenError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { RetireTenantKeysAccess } from "../../modules/audit.ts";
import type { RotateTenantKeyOptions, TenantKeyVersions } from "../app.ts";
import { keepingOf } from "../personal-data/accepted-declaration.ts";
import type { ChangeReport } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { FileEncryptions } from "../personal-data/file-encryption.ts";
import type {
  ForgetTenantOptions,
  TenantForgottenResult,
} from "../personal-data/forgotten-tenant.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import type { PersonalDataReseal } from "../personal-data/reseal.ts";
import type { KeyRotation } from "../personal-data/rotation.ts";
import { UNWRAPPED_KEY_TTL_MS } from "../personal-data/wrapped-keys.ts";
import type { PendingRecipients } from "../recipients/pending.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import {
  createTenantFreezer,
  type FencedStores,
  type FenceWatch,
  type FreezeKeeper,
  type TenantFrozenResult,
} from "../tenant-fences.ts";
import type { ForgettingRecord } from "./forgetting-record.ts";
import type { ForgettingSettlement } from "./forgetting-settlement.ts";
import type { KeyCopies } from "./key-copies.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { PendingWriters } from "./recipient-declarations.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";

export interface CreateTenantOperationsArgs {
  readonly tenant: string;
  readonly hierarchy: KeyHierarchy | null;
  readonly written: Pick<Storage, "personalKeys" | "acceptedDeclaration">;
  // The database as the adapter opened it, which the thaw writes the held declarations to.
  readonly opened: Storage;
  readonly categories: PersonalCategories;
  // Rejects while what the database accepted of the declaration may be out of date.
  readonly declarationCurrent: () => Promise<void>;
  readonly fileEncryptions: FileEncryptions;
  readonly forgettingRecord: Pick<ForgettingRecord, "claimant" | "own">;
  readonly tenantForgetting: Pick<ForgettingSettlement, "settle">;
  readonly lifecycle: Pick<Lifecycle, "enterForgotten">;
  readonly keyCopies: Pick<KeyCopies, "copiesRemoved">;
  readonly forgottenError: () => TenantForgottenError;
  readonly fencedStores: FencedStores;
  readonly freezeKeeper: FreezeKeeper;
  readonly fences: FenceWatch;
  readonly pendingDeclarations: PendingRecipients;
  readonly pendingWriters: Pick<PendingWriters, "writePending">;
  readonly ledger: ForgetLedger | null;
  readonly restoring: Pick<RestoreSettlement, "behind" | "look" | "settle" | "declareUndone">;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly reseal: PersonalDataReseal | undefined;
  readonly rotation: KeyRotation | undefined;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface TenantOperations {
  forget(
    name: string,
    options: ForgetTenantOptions,
    actor: string | undefined,
    changing: () => void,
    writes: (eventId: string | null) => void,
  ): Promise<TenantForgottenResult>;
  freeze(name: string): Promise<TenantFrozenResult>;
  unfreeze(name: string): Promise<void>;
  rotateKey(options?: RotateTenantKeyOptions): Promise<TenantKeyVersions>;
  retireKeys(
    report: ChangeReport<NonNullable<RetireTenantKeysAccess["detail"]>>,
  ): Promise<readonly string[]>;
  // Throws `ValidationError` unless `name` is the tenant the app serves.
  named(operation: string, name: string): void;
}

export interface CreateTenantOperationsFunction {
  (args: CreateTenantOperationsArgs): TenantOperations;
}

export const createTenantOperations: CreateTenantOperationsFunction = ({
  tenant: tenantId,
  hierarchy,
  written,
  opened: adapted,
  categories: personalCategories,
  declarationCurrent,
  fileEncryptions,
  forgettingRecord,
  tenantForgetting: { settle: settleForgotten },
  lifecycle: { enterForgotten },
  keyCopies: { copiesRemoved },
  forgottenError,
  fencedStores,
  freezeKeeper,
  fences,
  pendingDeclarations,
  pendingWriters: { writePending },
  ledger,
  restoring,
  reconciliation,
  reseal: keyedReseal,
  rotation: keyedRotation,
  ids,
  clock,
  logger,
}) => {
  const keysFor = (operation: string): NonNullable<typeof hierarchy> => {
    if (hierarchy === null) {
      throw new ConfigurationError(
        `${operation} needs keys: set runtime.personalData.keyWrapper and runtime.personalData.tenantKeys`,
      );
    }
    return hierarchy;
  };
  // `createRekeying` builds the reseal and the rotation whenever the app has keys.
  const rekeyingFor = (operation: string) => ({
    tenantKeys: keysFor(operation).tenantKeys,
    reseal: keyedReseal as PersonalDataReseal,
    rotation: keyedRotation as KeyRotation,
  });
  const forgetThisTenant = async (
    name: string,
    { despiteLegalObligations = false }: ForgetTenantOptions,
    actor: string | undefined,
    changing: () => void,
    writes: (eventId: string | null) => void,
  ): Promise<TenantForgottenResult> => {
    const keys = keysFor("forgetTenant");
    if (name !== tenantId) {
      throw runtimeText(
        new ValidationError(`forgetTenant names tenant ${name}, and the app serves another`, [
          { path: ["tenant"], message: "Expected the tenant the app serves" },
        ]),
      );
    }
    const earlier = keys.tenantKeys.forgotten();
    if (earlier === null) {
      const categories = await written.personalKeys.categories();
      // Newer code declares it, and may keep its keys whatever this call says.
      const ahead = categories.find((category) => personalCategories.ahead(category));
      if (ahead !== undefined) throw runtimeText(new CategoryAheadError(ahead));
      await declarationCurrent();
      const keeping = await keepingOf(written, personalCategories);
      const byLaw = categories.filter(keeping.survivesTenant);
      const held = byLaw.filter(
        (category) => personalCategories.of(category)?.survives.tenant === true,
      );
      if (held.length > 0 && !despiteLegalObligations) {
        throw runtimeText(
          new ValidationError(
            `Tenant ${tenantId}'s persons hold keys a legal obligation keeps (${held.join(", ")}): hand the data back first, then forget the tenant with despiteLegalObligations`,
            [{ path: ["despiteLegalObligations"], message: "Expected true to destroy them too" }],
          ),
        );
      }
      if (byLaw.length > 0 && !despiteLegalObligations) {
        throw runtimeText(
          new ValidationError(
            `Tenant ${tenantId}'s persons hold keys a legal obligation keeps under the personal data declaration its database accepted, though not under this code's (${byLaw.join(", ")}): accept the change first, as bounda personal-data changes --apply does, or forget the tenant with despiteLegalObligations`,
            [{ path: ["despiteLegalObligations"], message: "Expected true to destroy them too" }],
          ),
        );
      }
      await fileEncryptions.refuseClear();
    }
    changing();
    // Its record, which this call takes, or another instance once the claim runs out. A call that
    // finds the tenant forgotten by another first is recorded as one more call.
    const forgetNow = (): Promise<TenantForgetting> => {
      const now = clock.now();
      const eventId = ids.next();
      forgettingRecord.own(eventId);
      writes(eventId);
      return keys.tenantKeys.forget({
        at: now.toISOString(),
        eventId,
        unrecorded: {
          actor: actor ?? null,
          claimedBy: forgettingRecord.claimant,
          claimedUntil: new Date(now.getTime() + LEASE_MS).toISOString(),
        },
      });
    };
    const forgetting = earlier ?? (await forgetNow());
    await settleForgotten(forgetting, { actor, mayBeCopy: earlier !== null });
    if (earlier === null) {
      logger.warn("tenant forgotten", { tenant: tenantId, eventId: forgetting.eventId });
    }
    await enterForgotten(keys, { settled: true });
    return {
      tenant: tenantId,
      forgottenAt: forgetting.at,
      eventId: forgetting.eventId,
      keyCopies: await copiesRemoved(false),
    };
  };
  const freezer = createTenantFreezer({ ...fencedStores, clock });
  const named = (operation: string, name: string): void => {
    if (name === tenantId) return;
    throw runtimeText(
      new ValidationError(`${operation} names tenant ${name}, and the app serves another`, [
        { path: ["tenant"], message: "Expected the tenant the app serves" },
      ]),
    );
  };
  const freezeThisTenant = async (name: string): Promise<TenantFrozenResult> => {
    named("freezeTenant", name);
    // A copy restored under the app is settled while the tenant still takes what settles it.
    // A look leaves alone a ledger tried a moment ago.
    const looked = await restoring.look();
    // Frozen already, as by another instance, it takes nothing that settles one.
    const already = (await fencedStores.storage.fence.read()).state === "frozen";
    if ((looked || (restoring.behind() && !already)) && ledger !== null) await restoring.settle();
    const frozen = await freezer.freeze(async () => {
      const forgotten = (await reconciliation?.drain(clock.now())) ?? 0;
      if (forgotten > 0)
        logger.warn("committed before the freeze what the forget ledger held", { forgotten });
      const again = await restoring.declareUndone();
      // Frozen, no write forgets whom the copy brought back.
      if (typeof again !== "number") throw again.failed;
      if (!already && restoring.behind()) throw new RestoreUnreconciledError();
    });
    freezeKeeper.recorded(frozen.frozenAt);
    await fences.check({ now: true });
    logger.warn("tenant frozen: it takes no write until unfrozen", {
      tenant: tenantId,
      frozenAt: frozen.frozenAt,
    });
    return frozen;
  };
  const unfreezeThisTenant = async (name: string): Promise<void> => {
    named("unfreezeTenant", name);
    await freezer.unfreeze();
    freezeKeeper.recorded(null);
    await fences.check({ now: true });
    // The thaw writes what the starts the freeze held declared, before it resolves.
    await pendingDeclarations.refresh();
    await writePending(adapted, true);
  };
  const rotateTenantKey = async ({
    reseal: resealing = false,
  }: RotateTenantKeyOptions = {}): Promise<TenantKeyVersions> => {
    const { tenantKeys, reseal } = rekeyingFor("rotateTenantKey");
    // A rotation would rewrap the keys a reseal still replaces; another reseal waits for the
    // previous one to end altogether.
    if (resealing && (await reseal.active())) {
      throw runtimeText(
        new ValidationError(
          "A reseal of the tenant's personal data is under way: another one can start once it is complete",
          [{ path: ["reseal"], message: "Expected no reseal under way" }],
        ),
      );
    }
    if (await reseal.holdsSuperseded()) {
      throw runtimeText(
        new ValidationError(
          "A reseal keeps the persons' keys it replaced: the tenant's key rotates again once it destroys them",
          [{ path: [], message: "Expected no reseal keeping keys" }],
        ),
      );
    }
    // Begun before the rotation, so the worker never rewraps a key the reseal replaces.
    if (resealing) await reseal.begin();
    await tenantKeys.rotate();
    // Each file has a new key too, which the worker moves it under once it can.
    await fileEncryptions.refresh();
    if (resealing) await reseal.switchDatabaseKey();
    const versions = await tenantKeys.kids();
    logger.info(
      resealing
        ? "tenant key rotated; every key that seals personal data is replaced in the background"
        : "tenant key rotated",
      {
        tenant: tenantId,
        ...versions,
      },
    );
    return versions;
  };
  const retireTenantKeys = async (
    report: ChangeReport<NonNullable<RetireTenantKeysAccess["detail"]>>,
  ): Promise<readonly string[]> => {
    const { tenantKeys, reseal, rotation } = rekeyingFor("retireTenantKeys");
    const { previous, since } = await tenantKeys.kids();
    if (previous.length === 0) {
      report.changed({ versions: 0, files: 0 });
      return [];
    }
    if (await reseal.holdsSuperseded()) {
      throw runtimeText(
        new ValidationError(
          "A reseal keeps the persons' keys it replaced, wrapped under an older version of the tenant's key: wait for it to destroy them",
          [{ path: [], message: "Expected no reseal keeping keys" }],
        ),
      );
    }
    // An instance that read the tenant's record before the rotation wraps new keys under the
    // older version until it reads it again, which it does within the key cache's time.
    if (clock.now().getTime() - Date.parse(since) < 2 * UNWRAPPED_KEY_TTL_MS) {
      throw runtimeText(
        new ValidationError(
          `The version of the tenant's key in force was created at ${since}: older versions can be retired once every instance wraps under it, twice the key cache's time after`,
          [{ path: [], message: "Expected the version in force to be older" }],
        ),
      );
    }
    if (!(await rotation.settled())) {
      throw runtimeText(
        new ValidationError(
          "Keys are still wrapped under an older version of the tenant's key: wait for the rotation to finish",
          [{ path: [], message: "Expected no key under an older version" }],
        ),
      );
    }
    // Read again, so a forgetting or a freeze refuses the call before it changes anything.
    if ((await tenantKeys.refresh()) !== null) throw forgottenError();
    const frozenAt = tenantKeys.frozenAt();
    if (frozenAt !== null) throw new TenantFrozenError(tenantId, frozenAt);
    report.changing();
    const retired = await tenantKeys.retire();
    report.changed({ versions: retired.versions.length, files: retired.files });
    logger.info("older versions of the tenant key retired", {
      tenant: tenantId,
      retired: retired.versions,
    });
    return retired.versions;
  };
  return {
    forget: forgetThisTenant,
    freeze: freezeThisTenant,
    unfreeze: unfreezeThisTenant,
    rotateKey: rotateTenantKey,
    retireKeys: retireTenantKeys,
    named,
  };
};
