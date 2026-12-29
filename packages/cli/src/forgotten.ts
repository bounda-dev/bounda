import {
  BOUNDA_AGGREGATE,
  type ForgetAgainEntry,
  type GlobalStream,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_FORGOTTEN_REASONS,
  type PersonalDataForgottenReason,
  RUNTIME_SCHEMA_VERSION,
  SchemaAheadError,
} from "@bounda-dev/core";
import {
  endedMovesOf,
  type ForgetLedgerEntry,
  forgottenReasonOf,
  keyOriginsOf,
} from "@bounda-dev/core/adapter";
import { InvalidArgumentError } from "commander";
import { checkKnownLine, isOutcome } from "./ledger-entries.ts";

const PAGE = 1_000;
const POSITION = /^\d+$/;
// A date, and a time after it if any, as ISO 8601 writes them; `Date.parse` alone takes "-3".
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]|$)/;

/**
 * Where `--since` starts: after a position of the global stream, or at a time.
 */
export interface Since {
  readonly kind: "position" | "date";
  /**
   * The position, or the time in milliseconds.
   */
  readonly value: number;
}

export interface ParseSinceFunction {
  (value: string): Since;
}

export const parseSince: ParseSinceFunction = (value) => {
  const text = value.trim();
  if (POSITION.test(text)) return { kind: "position", value: Number(text) };
  const at = Date.parse(text);
  if (!DATE.test(text) || Number.isNaN(at)) {
    throw new InvalidArgumentError(
      "expected a position of the stream, a whole number, or a date such as 2026-11-01",
    );
  }
  return { kind: "date", value: at };
};

/**
 * One forgetting, as a line of what `bounda forgotten` prints and `bounda forget --from` reads:
 * the entry a forget ledger keeps.
 */
export type ForgottenLine = ForgetLedgerEntry;

const fieldOf = (payload: unknown, name: string): unknown =>
  typeof payload === "object" && payload !== null ? Reflect.get(payload, name) : undefined;

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isReason = (value: unknown): value is PersonalDataForgottenReason =>
  PERSONAL_DATA_FORGOTTEN_REASONS.includes(value as PersonalDataForgottenReason);

// What the forgetting asked for: `null` for the person as a whole, as one that does not say it
// forgot only some categories did, else the categories named, those retained included.
const askedOf = (payload: unknown): readonly string[] | null => {
  if (fieldOf(payload, "whole") !== false) return null;
  const forgotten = fieldOf(payload, "categories");
  const retained = fieldOf(payload, "retained");
  return [...(isTextList(forgotten) ? forgotten : []), ...(isTextList(retained) ? retained : [])];
};

export interface ReadForgottenArgs {
  readonly events: GlobalStream;
  readonly since: Since;
}

export interface ReadForgottenFunction {
  (args: ReadForgottenArgs): Promise<readonly ForgottenLine[]>;
}

/**
 * Reads the stream from `since` on and keeps the `PersonalDataForgotten` of the persons' streams.
 * A date is compared with each event's time, so the whole stream is read for it.
 */
export const readForgotten: ReadForgottenFunction = async ({ events, since }) => {
  const lines: ForgottenLine[] = [];
  for (let after = since.kind === "position" ? since.value : 0; ; ) {
    const page = await events.read({ after, limit: PAGE });
    for (const event of page) {
      if (event.aggregateType !== BOUNDA_AGGREGATE) continue;
      if (event.type !== PERSONAL_DATA_FORGOTTEN_EVENT) continue;
      if (since.kind === "date" && Date.parse(event.timestamp) < since.value) continue;
      if (event.metadata.schemaVersion > RUNTIME_SCHEMA_VERSION) {
        throw new SchemaAheadError({
          eventId: event.id,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          type: event.type,
          position: event.position,
          schemaVersion: event.metadata.schemaVersion,
          known: RUNTIME_SCHEMA_VERSION,
        });
      }
      const reason = fieldOf(event.payload, "reason");
      const fingerprints = fieldOf(event.payload, "fingerprints");
      const outcome = {
        forgotten: fieldOf(event.payload, "categories"),
        retained: fieldOf(event.payload, "retained"),
      };
      lines.push({
        personId: event.aggregateId,
        eventId: event.id,
        forgottenAt: event.timestamp,
        categories: askedOf(event.payload),
        reason: forgottenReasonOf(reason),
        ...(isTextList(fingerprints) ? { fingerprints } : {}),
        ...(event.metadata.actor === undefined ? {} : { actor: event.metadata.actor }),
        ...(isOutcome(outcome) ? { outcome } : {}),
      });
    }
    const last = page.at(-1);
    if (last === undefined || page.length < PAGE) return lines;
    after = last.position;
  }
};

const entryOf = (line: string, number: number): ForgetAgainEntry => {
  if (!line.startsWith("{")) return { personId: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`line ${number} is neither a person's id nor JSON`);
  }
  checkKnownLine(parsed, number);
  // Forgotten as a forgetting, a change of restrictions would forget the person.
  if (
    ["restriction", "redaction", "disclosure"].some((name) => fieldOf(parsed, name) !== undefined)
  ) {
    throw new Error(
      `line ${number} records a change of restrictions, a redaction or a disclosure, not a forgetting: apply it with bounda forget-ledger apply`,
    );
  }
  // Its id and time are those of an application, not of the forgetting it applied.
  if (fieldOf(parsed, "appliedAgain") !== undefined) {
    throw new Error(
      `line ${number} records a forgetting applied again by hand, not the forgetting: apply it with bounda forget-ledger apply`,
    );
  }
  const personId = fieldOf(parsed, "personId");
  const eventId = fieldOf(parsed, "eventId");
  const forgottenAt = fieldOf(parsed, "forgottenAt");
  const reason = fieldOf(parsed, "reason");
  const fingerprints = fieldOf(parsed, "fingerprints");
  const categories = fieldOf(parsed, "categories");
  const actor = fieldOf(parsed, "actor");
  const outcome = fieldOf(parsed, "outcome");
  const named = fieldOf(parsed, "endedMoves");
  const endedMoves = endedMovesOf(named);
  const told = fieldOf(parsed, "origins");
  const origins = keyOriginsOf(told);
  if (
    typeof personId !== "string" ||
    (eventId !== undefined && typeof eventId !== "string") ||
    (forgottenAt !== undefined && typeof forgottenAt !== "string") ||
    (reason !== undefined && !isReason(reason)) ||
    (fingerprints !== undefined && !isTextList(fingerprints)) ||
    (categories !== undefined && categories !== null && !isTextList(categories)) ||
    (actor !== undefined && typeof actor !== "string") ||
    (named !== undefined && endedMoves === null) ||
    (told !== undefined && origins === null) ||
    (outcome !== undefined && !isOutcome(outcome))
  ) {
    throw new Error(
      `line ${number} needs a "personId" string; "eventId" and "forgottenAt" only as strings, "reason" only as "requested", "objection" or "retention", "fingerprints" only as a list of strings, "categories" only as null or a list of names, "actor" only as a string, "endedMoves" only as a list of moves, each with "acceptedAt" as a time, a "category" and "records" as a list of ids, "origins" only as a list, each with a "category", a "field" and "from" as a list of strings and nulls, and "outcome" only as "forgotten" and "retained", lists of strings`,
    );
  }
  return {
    personId,
    ...(eventId === undefined ? {} : { eventId }),
    ...(forgottenAt === undefined ? {} : { forgottenAt }),
    ...(reason === undefined ? {} : { reason }),
    ...(fingerprints === undefined ? {} : { fingerprints }),
    ...(categories === undefined ? {} : { categories }),
    ...(actor === undefined ? {} : { actor }),
    ...(endedMoves === null ? {} : { endedMoves }),
    ...(origins === null ? {} : { origins }),
    ...(outcome === undefined
      ? {}
      : { outcome: { forgotten: outcome.forgotten, retained: outcome.retained } }),
  };
};

export interface ParseForgetListFunction {
  (text: string): readonly ForgetAgainEntry[];
}

/**
 * Each line is what `bounda forgotten` prints, or a bare person's id; blank lines are skipped.
 */
export const parseForgetList: ParseForgetListFunction = (text) =>
  text
    .split(/\r?\n/)
    .map((line, index) => [line.trim(), index + 1] as const)
    .filter(([line]) => line !== "")
    .map(([line, number]) => entryOf(line, number));
