import {
  errorFields,
  type FailedTenantKey,
  type RefusedStaleTenantKey,
  type RemovedTenantKeyCopy,
  type StaleTenantKey,
  type TenantKeysInspection,
  type UnreachedTenant,
} from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";

export interface TenantKeyLines {
  readonly out: readonly string[];
  readonly err: readonly string[];
}

const messageOf = (error: unknown, errorText: ErrorText): string => {
  const { errorName, errorMessage } = errorFields({ error, errorText });
  return errorMessage ?? errorName;
};

const storeOf = ({ namedBy, former }: Pick<StaleTenantKey, "namedBy" | "former">): string =>
  `the tenant key store ${namedBy}'s configuration names${former ? " among its former ones" : ""}`;

const lostOf = ({ versions, files }: StaleTenantKey["lost"]): string =>
  [
    ...(versions.length === 0 ? [] : [`versions ${versions.join(", ")}`]),
    ...(files.length === 0 ? [] : [`file keys ${files.join(", ")}`]),
  ].join(" and ");

export interface FormatStaleFunction {
  (stale: StaleTenantKey): string;
}

export const formatStale: FormatStaleFunction = (stale) => {
  const { tenant, named, lost, retired } = stale;
  const copy = `${tenant}: a copy of its key in ${storeOf(stale)}`;
  const remove = `remove it with bounda tenant-key remove-stale ${tenant}`;
  switch (named) {
    case "forgotten":
      return `${copy}, though it is forgotten: ${remove}`;
    case "anew":
      return `${copy}, holding its forgetting, while the store its own configuration names holds a live record of it, made anew since: forget it with bounda forget-tenant ${tenant} if it is not meant to live again, after which the copy goes, or remove the copy with bounda tenant-key remove-stale ${tenant} --despite-forgetting`;
    case "holds":
      return retired.versions.length + retired.files.length === 0
        ? `${copy}; the store its own configuration names holds the same key: ${remove}`
        : `${copy}; the store its own configuration names holds the same key, and retired ${lostOf(retired)}, which the copy holds too: ${remove}`;
    case "differs":
      return `${copy}, holding ${lostOf(lost)}, which the store its own configuration names neither holds nor retired`;
    case "lacks":
      return `${copy}, the only one: the store its own configuration names holds no record of it: move it there with bounda tenant-key remove-stale ${tenant}, or start ${tenant}'s app, which moves it, once its configuration names a tenant key store`;
  }
};

const unreachedLines = (unreached: readonly UnreachedTenant[], errorText: ErrorText) =>
  unreached.map(
    ({ tenant, error }) =>
      `error: the stores ${tenant}'s configuration names could not be listed: ${messageOf(error, errorText)}`,
  );

const failedLines = (failed: readonly FailedTenantKey[], errorText: ErrorText) =>
  failed.map(
    ({ tenant, error }) =>
      `error: ${tenant}'s key could not be read: ${messageOf(error, errorText)}`,
  );

const refusedLines = (refused: readonly RefusedStaleTenantKey[], errorText: ErrorText) =>
  refused.map(
    ({ tenant, error, moved, ...at }) =>
      `error: ${tenant}'s copy in ${storeOf(at)} was ${moved ? "moved into the store its own configuration names but " : ""}not removed: ${messageOf(error, errorText)}`,
  );

export interface FormatTenantKeysStatusFunction {
  (inspection: TenantKeysInspection, errorText: ErrorText): TenantKeyLines;
}

export const formatTenantKeysStatus: FormatTenantKeysStatusFunction = (
  { stores, underPreviousMaster, stale, failed, unreached },
  errorText,
) => {
  const unread = new Set([...failed, ...unreached].map(({ tenant }) => tenant)).size;
  // A copy holding no key of a forgotten tenant, a forgetting's own record, opens nothing.
  const forgottenCopies = stale.filter(
    ({ named, lost }) =>
      named === "forgotten" && (lost.versions.length > 0 || lost.files.length > 0),
  ).length;
  const only = new Set(stale.filter(({ named }) => named === "lacks").map(({ tenant }) => tenant));
  const anew = new Set(stale.filter(({ named }) => named === "anew").map(({ tenant }) => tenant));
  return {
    out: [
      `${stores} tenant key store(s) read`,
      underPreviousMaster.length === 0
        ? "no tenant's key read is under a previous master key"
        : `${underPreviousMaster.length} tenant(s) with a key under a previous master key: ${underPreviousMaster.join(", ")}; rewrap them with bounda tenant-key rewrap-master`,
      ...stale.map(formatStale),
    ],
    err: [
      ...unreachedLines(unreached, errorText),
      ...failedLines(failed, errorText),
      ...(unread === 0
        ? []
        : [
            `${unread} tenant(s) not read: what their stores hold is unknown, so keep the previous master keys`,
          ]),
      ...(forgottenCopies === 0
        ? []
        : [
            `error: ${forgottenCopies} copy(ies) of forgotten tenants' keys left: remove them with bounda tenant-key remove-stale`,
          ]),
      ...(only.size === 0
        ? []
        : [
            `error: ${only.size} tenant(s) whose record only a store their configuration does not name holds: move them with bounda tenant-key remove-stale, or start their apps, once their configurations name a tenant key store`,
          ]),
      ...(anew.size === 0
        ? []
        : [
            `error: ${anew.size} tenant(s) forgotten and made anew since, their forgetting in a store their configuration does not name: forget each not meant to live again, or remove its copy with bounda tenant-key remove-stale --despite-forgetting`,
          ]),
    ],
  };
};

export interface KeyCopiesLeft {
  readonly refused: readonly RefusedStaleTenantKey[];
  readonly unreached: readonly UnreachedTenant[];
}

export interface FormatKeyCopiesLeftFunction {
  (left: KeyCopiesLeft, errorText: ErrorText): readonly string[];
}

export const formatKeyCopiesLeft: FormatKeyCopiesLeftFunction = (
  { refused, unreached },
  errorText,
) => [...unreachedLines(unreached, errorText), ...refusedLines(refused, errorText)];

export interface FormatRemovedCopyFunction {
  (copy: Pick<RemovedTenantKeyCopy, "tenant" | "namedBy" | "former" | "moved">): string;
}

export const formatRemovedCopy: FormatRemovedCopyFunction = ({ tenant, moved, ...at }) =>
  moved
    ? `moved ${tenant}'s only record from ${storeOf(at)} into the store its own configuration names, and removed it there`
    : `removed ${tenant}'s copy in ${storeOf(at)}`;

export interface TenantKeysStatusJson {
  readonly stores: number;
  readonly underPreviousMaster: readonly string[];
  readonly stale: readonly StaleTenantKey[];
  readonly failed: readonly TenantErrorJson[];
  readonly unreached: readonly TenantErrorJson[];
}

export interface TenantErrorJson {
  readonly tenant: string;
  readonly errorName: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface TenantKeysStatusJsonFunction {
  (inspection: TenantKeysInspection, errorText: ErrorText): TenantKeysStatusJson;
}

const errorJson =
  (errorText: ErrorText) =>
  ({ tenant, error }: FailedTenantKey): TenantErrorJson => {
    const { errorName, errorCode, errorMessage } = errorFields({ error, errorText });
    return { tenant, errorName, errorCode: errorCode ?? null, errorMessage: errorMessage ?? null };
  };

// What `status --json` prints: the inspection, each error as the logger names it.
export const tenantKeysStatusJson: TenantKeysStatusJsonFunction = (
  { stores, underPreviousMaster, stale, failed, unreached },
  errorText,
) => ({
  stores,
  underPreviousMaster,
  stale,
  failed: failed.map(errorJson(errorText)),
  unreached: unreached.map(errorJson(errorText)),
});
