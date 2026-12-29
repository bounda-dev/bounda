import {
  type AppliedAgain,
  PERSONAL_DATA_FORGOTTEN_REASONS,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  RESTRICTION_GROUNDS,
} from "@bounda-dev/core";
import {
  endedMovesOf,
  type ForgetLedgerAppliedAgain,
  type ForgetLedgerEntry,
  keyOriginsOf,
  type LedgerDisclosure,
  type LedgerOutcome,
  type LedgerRedaction,
  type LedgerRestriction,
  ledgerDisclosureOf,
  ledgerEntryAheadOf,
} from "@bounda-dev/core/adapter";

/**
 * A line `bounda forget-ledger stranded` printed: the tenant whose entry it is, and the entry.
 */
export interface LedgerLine {
  readonly line: number;
  readonly tenant: string;
  readonly entry: ForgetLedgerEntry;
}

export interface ParseLedgerEntriesFunction {
  (text: string): readonly LedgerLine[];
}

export interface FormatLedgerLineFunction {
  (tenant: string, entry: ForgetLedgerEntry): string;
}

/**
 * The line `bounda forget-ledger stranded` prints for a tenant's entry: the entry, as JSON, with
 * the tenant whose it is, which `bounda forget-ledger apply` checks against the one it serves.
 */
export const formatLedgerLine: FormatLedgerLineFunction = (tenant, entry) =>
  JSON.stringify({ tenant, ...entry });

const fieldOf = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

const isNames = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isName);

const isCategories = (value: unknown): value is readonly string[] | null =>
  value === null || isNames(value);

const isTime = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

const isGround = (value: unknown): boolean =>
  RESTRICTION_GROUNDS.includes(value as (typeof RESTRICTION_GROUNDS)[number]);

const isRestrictions = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (each) =>
      isGround(fieldOf(each, "ground")) &&
      isCategories(fieldOf(each, "categories")) &&
      isTime(fieldOf(each, "since")),
  );

// Named by the change that made it, `""` for a row made before rows kept it.
const isLiftedRow = (value: unknown): boolean => {
  const category = fieldOf(value, "category");
  return (
    typeof fieldOf(value, "by") === "string" &&
    isGround(fieldOf(value, "ground")) &&
    (category === null || isName(category))
  );
};

// The lists each kind of change names, and what each holds. An entry written before changes named
// them lacks them, which the app reads as it reads such an entry of its ledger.
const NAMED: Readonly<
  Record<LedgerRestriction["type"], Readonly<Record<string, (each: unknown) => boolean>>>
> = {
  [PROCESSING_RESTRICTED_EVENT]: { callsOff: isName },
  [PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT]: { lifts: isLiftedRow, replaces: isName },
  [PROCESSING_RESTRICTION_LIFTED_EVENT]: { lifts: isLiftedRow },
};

const namesWell = (type: LedgerRestriction["type"], payload: unknown): boolean =>
  Object.entries(NAMED[type]).every(([name, is]) => {
    const value = fieldOf(payload, name);
    return value === undefined || (Array.isArray(value) && value.every(is));
  });

// What restrictAgain reads of each kind of change, the person it names being the entry's.
const isRestriction = (value: unknown, personId: string): value is LedgerRestriction => {
  const type = fieldOf(value, "type");
  const payload = fieldOf(value, "payload");
  if (fieldOf(payload, "personId") !== personId) return false;
  const categories = isCategories(fieldOf(payload, "categories"));
  if (type === PROCESSING_RESTRICTED_EVENT) {
    return (
      isGround(fieldOf(payload, "ground")) &&
      categories &&
      isRestrictions(fieldOf(payload, "restrictions")) &&
      namesWell(type, payload)
    );
  }
  const grounds = fieldOf(payload, "grounds");
  const named = Array.isArray(grounds) && grounds.length > 0 && grounds.every(isGround);
  if (type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
    return named && categories && isTime(fieldOf(payload, "liftsAt")) && namesWell(type, payload);
  }
  return (
    type === PROCESSING_RESTRICTION_LIFTED_EVENT &&
    named &&
    categories &&
    isRestrictions(fieldOf(payload, "restrictions")) &&
    namesWell(type, payload)
  );
};

const isVersion = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) > 0;

const isSchemaVersion = (value: unknown): boolean => value === undefined || isVersion(value);

// The fields named in the current shape, beside those named as stored.
const isCurrentNaming = (value: unknown): boolean =>
  value === undefined ||
  (isVersion(fieldOf(value, "schemaVersion")) && isNames(fieldOf(value, "fields")));

// A redaction names an event, but for the withdrawal of a refused one, which names none under the
// id of the intention it withdraws followed by `:refused`.
const isRedaction = (value: unknown, eventId: string): value is LedgerRedaction => {
  const events = fieldOf(value, "events");
  return (
    Array.isArray(events) &&
    (events.length > 0 || eventId.endsWith(":refused")) &&
    events.every(
      (event) =>
        ["id", "aggregateType", "aggregateId", "type"].every((name) =>
          isName(fieldOf(event, name)),
        ) &&
        isNames(fieldOf(event, "fields")) &&
        isSchemaVersion(fieldOf(event, "schemaVersion")) &&
        isCurrentNaming(fieldOf(event, "current")),
    )
  );
};

// As the ledger keeps it, its laws as kept; `null` for anything else, an entry without its laws
// included.
const disclosureOf = (value: unknown): LedgerDisclosure | null => {
  const named = ["port", "implementation", "recipient", "country", "category"].every((name) =>
    isName(fieldOf(value, name)),
  );
  return named ? ledgerDisclosureOf(value) : null;
};

const isReached = (value: unknown): boolean =>
  ["position", "generation"].every((name) => Number.isSafeInteger(fieldOf(value, name)));

const isAppliedAgain = (value: unknown): value is ForgetLedgerAppliedAgain => {
  const committed = fieldOf(value, "committed");
  return (
    isName(fieldOf(value, "eventId")) &&
    isTime(fieldOf(value, "forgottenAt")) &&
    (committed === undefined || committed === true)
  );
};

export interface IsOutcomeFunction {
  (value: unknown): value is LedgerOutcome;
}

export const isOutcome: IsOutcomeFunction = (value): value is LedgerOutcome =>
  isNames(fieldOf(value, "forgotten")) && isNames(fieldOf(value, "retained"));

export interface CheckKnownLineFunction {
  (parsed: unknown, number: number): void;
}

// A line only newer code reads whole is refused, never read as another kind: as a forgetting, it
// would forget the person as a whole. The tenant a line names is the command's, not the entry's.
export const checkKnownLine: CheckKnownLineFunction = (parsed, number) => {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  const { tenant: _, ...entry } = parsed as Readonly<Record<string, unknown>>;
  const ahead = ledgerEntryAheadOf(entry);
  if (ahead === null) return;
  const holds =
    ahead.type === null
      ? `${JSON.stringify(ahead.field)}, a field`
      : `"restriction.type" ${JSON.stringify(ahead.type)}, a change of restrictions`;
  throw new Error(
    `line ${number} holds ${holds} this version of Bounda does not know: newer code wrote it, and only that code applies it`,
  );
};

// What fails names the line and at most a field's name, never what the entry holds.
const lineOf = (line: string, number: number): LedgerLine => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`line ${number} is not JSON`);
  }
  checkKnownLine(parsed, number);
  const personId = fieldOf(parsed, "personId");
  const eventId = fieldOf(parsed, "eventId");
  const forgottenAt = fieldOf(parsed, "forgottenAt");
  const reason = fieldOf(parsed, "reason");
  const categories = fieldOf(parsed, "categories");
  const fingerprints = fieldOf(parsed, "fingerprints");
  const actor = fieldOf(parsed, "actor");
  const committed = fieldOf(parsed, "committed");
  const reached = fieldOf(parsed, "reached");
  const appliedAgain = fieldOf(parsed, "appliedAgain");
  const named = fieldOf(parsed, "endedMoves");
  const endedMoves = endedMovesOf(named);
  const told = fieldOf(parsed, "origins");
  const origins = keyOriginsOf(told);
  const waitsForLift = fieldOf(parsed, "waitsForLift");
  const outcome = fieldOf(parsed, "outcome");
  if (
    !isName(personId) ||
    !isName(eventId) ||
    !isTime(forgottenAt) ||
    !PERSONAL_DATA_FORGOTTEN_REASONS.includes(reason as ForgetLedgerEntry["reason"]) ||
    !isCategories(categories) ||
    (fingerprints !== undefined && !isNames(fingerprints)) ||
    (actor !== undefined && !isName(actor)) ||
    (committed !== undefined && committed !== false) ||
    (reached !== undefined && !isReached(reached)) ||
    (appliedAgain !== undefined && !isAppliedAgain(appliedAgain)) ||
    (named !== undefined && endedMoves === null) ||
    (told !== undefined && origins === null) ||
    (waitsForLift !== undefined && waitsForLift !== true) ||
    (outcome !== undefined && !isOutcome(outcome))
  ) {
    throw new Error(
      `line ${number} is not a forget ledger's entry: it needs "personId", "eventId", "forgottenAt" as a time, "reason" and "categories", with "fingerprints" only as a list of strings, "actor" only as a string, "committed" only as false, "reached" only as a position and a generation, "appliedAgain" only as an "eventId" and a "forgottenAt", with "committed" only as true, "endedMoves" only as a list of moves, each with "acceptedAt" as a time, a "category" and "records" as a list of ids, "origins" only as a list, each with a "category", a "field" and "from" as a list of strings and nulls, "waitsForLift" only as true, and "outcome" only as "forgotten" and "retained", lists of strings`,
    );
  }
  const kinds = ["restriction", "redaction", "disclosure"].filter(
    (name) => fieldOf(parsed, name) !== undefined,
  );
  const restriction = fieldOf(parsed, "restriction");
  const redaction = fieldOf(parsed, "redaction");
  const given = fieldOf(parsed, "disclosure");
  const disclosure = given === undefined ? undefined : disclosureOf(given);
  if (
    kinds.length > 1 ||
    (restriction !== undefined && !isRestriction(restriction, personId)) ||
    (redaction !== undefined && !isRedaction(redaction, eventId)) ||
    disclosure === null
  ) {
    throw new Error(
      `line ${number} records at most one of a "restriction", a "redaction" and a "disclosure", each as a forget ledger keeps it`,
    );
  }
  const tenant = fieldOf(parsed, "tenant");
  if (!isName(tenant)) {
    throw new Error(
      `line ${number} names no "tenant": apply what bounda forget-ledger stranded printed, which names whose entry each line is`,
    );
  }
  const entry: ForgetLedgerEntry = {
    personId,
    eventId,
    forgottenAt,
    reason: reason as ForgetLedgerEntry["reason"],
    categories,
    ...(fingerprints === undefined ? {} : { fingerprints }),
    ...(restriction === undefined ? {} : { restriction }),
    ...(actor === undefined ? {} : { actor }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(disclosure === undefined ? {} : { disclosure }),
    ...(committed === undefined ? {} : { committed: false as const }),
    ...(reached === undefined
      ? {}
      : { reached: reached as NonNullable<ForgetLedgerEntry["reached"]> }),
    ...(appliedAgain === undefined
      ? {}
      : {
          appliedAgain: {
            eventId: appliedAgain.eventId,
            forgottenAt: appliedAgain.forgottenAt,
            ...(appliedAgain.committed === true ? { committed: true } : {}),
          },
        }),
    ...(endedMoves === null ? {} : { endedMoves }),
    ...(origins === null ? {} : { origins }),
    ...(waitsForLift === undefined ? {} : { waitsForLift: true as const }),
    ...(outcome === undefined
      ? {}
      : { outcome: { forgotten: outcome.forgotten, retained: outcome.retained } }),
  };
  return { line: number, tenant, entry };
};

/**
 * The lines `bounda forget-ledger apply --from` reads, one entry a line, as JSON: each as
 * `bounda forget-ledger stranded` prints it, the entry a forget ledger keeps with the tenant whose
 * it is. Blank lines are skipped; throws an `Error` naming the first line that is not one.
 */
export const parseLedgerEntries: ParseLedgerEntriesFunction = (text) =>
  text
    .split(/\r?\n/)
    .map((line, index) => [line.trim(), index + 1] as const)
    .filter(([line]) => line !== "")
    .map(([line, number]) => lineOf(line, number));

export interface FormatAppliedFunction {
  (applied: AppliedAgain): string;
}

const OUTCOMES: Readonly<Record<AppliedAgain["outcome"], string>> = {
  applied: "applied again",
  held: "held already",
  reconciled: "left to the reconciliation, which reads it in the ledger",
  inapplicable: "refused, nothing of it applies to the database as it stands",
};

/**
 * One line per entry: what it was, of whom, and what applying it again did.
 */
export const formatApplied: FormatAppliedFunction = ({ kind, eventId, personId, outcome }) =>
  `${OUTCOMES[outcome]}: the ${kind} ${eventId} of ${personId}`;

export interface FormatAppliedCountFunction {
  (applied: readonly AppliedAgain[], listed: number): string;
}

/**
 * What applying a list again did, counted by outcome.
 */
export const formatAppliedCount: FormatAppliedCountFunction = (applied, listed) => {
  const count = (outcome: AppliedAgain["outcome"]): number =>
    applied.filter((each) => each.outcome === outcome).length;
  return `applied again ${count("applied")} of ${listed} listed; ${count("held")} held already, ${count("reconciled")} left to the reconciliation, ${count("inapplicable")} refused as applying nothing`;
};
