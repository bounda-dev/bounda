import {
  DEFAULT_PERSONAL_CATEGORY,
  type KeyedPerson,
} from "../../adapter/storage/personal-key-store.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import { type StoredCommand, upcastCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { commandAsHeld } from "./command-shapes.ts";
import type { OpenedPayload } from "./commands.ts";
import { isSealed, seal } from "./crypto.ts";
import { fieldCategory, personNamedBy } from "./marks.ts";
import { undeclaredIn } from "./older-shapes.ts";
import type { ChosenKey } from "./resealing.ts";

export interface PlanCommandRewriteArgs {
  readonly of: CommandOf;
  readonly stored: StoredCommand;
  // As stored, sealed.
  readonly payload: unknown;
  readonly opened: OpenedPayload;
}

interface Sealing {
  readonly field: string;
  readonly person: string;
  readonly category: string;
}

/**
 * A stored command's payload to write in the shape its command takes now, at `schemaVersion`,
 * with what its marks name there sealed.
 */
export interface CommandRewrite {
  // Whom the current shape names, or else the first person a value is sealed for.
  readonly person: string;
  // Everyone a value is sealed for, `person` included.
  readonly persons: readonly string[];
  readonly schemaVersion: number;
  readonly sealing: readonly Sealing[];
  readonly current: Readonly<Record<string, unknown>>;
}

/**
 * Why a command stays as stored: its upcasts throw, or the values of several persons feed a field
 * of its current shape, which no one person's key may seal.
 */
export type LeftCommand =
  | { readonly left: "throws"; readonly error: unknown }
  | { readonly left: "shared"; readonly fields: readonly string[] };

/**
 * `unsealable` when a value to seal names no person; `null` when nothing is left in the clear that
 * its marks name now.
 */
export type CommandRewritePlan = CommandRewrite | LeftCommand | "unsealable" | null;

export interface PlanCommandRewriteFunction {
  (args: PlanCommandRewriteArgs): CommandRewritePlan;
}

const textOf = (value: unknown): string => JSON.stringify([value]);

// The envelopes the upcasts pass along as they are, run over the payload as stored, where the
// opened payload gives that field the value the envelope holds: kept unopened.
const passedAlong = (
  { of, stored, payload }: PlanCommandRewriteArgs,
  opened: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  if (!isRecord(payload)) return {};
  let passed: unknown;
  try {
    passed = upcastCommand({ of, stored, payload });
  } catch {
    return {};
  }
  if (!isRecord(passed)) return {};
  return Object.fromEntries(
    Object.entries(passed).filter(([field, value]) => {
      if (!isSealed(value)) return false;
      const from = Object.keys(payload).find((key) => textOf(payload[key]) === textOf(value));
      return from !== undefined && textOf(opened[from]) === textOf(current[field]);
    }),
  );
};

/**
 * For a scheduled command or its letter stored in an older shape than its marked command's: the
 * payload, opened, brought to the current shape, where every value the marks name is sealed, and
 * every value made from a sealed one where no schema declares a field, in the default category: what
 * the command's code writes now. Each is sealed for the person whose envelope fed it, a sealed value never changing person, and
 * otherwise for the one the current shape names. An envelope the upcasts pass along as it is stays
 * unopened. `null` for a payload a key no longer opens: the forgetting that removed it removes the
 * command too.
 */
export const planCommandRewrite: PlanCommandRewriteFunction = (args) => {
  const { of, stored, opened } = args;
  const marks = of.command.personal;
  if (marks === null || opened.forgotten || !isRecord(opened.payload)) return null;
  let current: unknown;
  try {
    current = upcastCommand({ of, stored, payload: opened.payload });
  } catch (error) {
    return { left: "throws", error };
  }
  if (!isRecord(current)) return null;
  const kept = passedAlong(args, opened.payload, current);
  const { envelopes, shared } = commandAsHeld({
    of,
    stored,
    payload: opened.payload,
    envelopes: opened.envelopes,
  });
  if (shared.length > 0) return { left: "shared", fields: shared };
  const named = marks.person === null ? stored.aggregateId : personNamedBy(current[marks.person]);
  const undeclared = undeclaredIn(of.command.schema, current);
  const sealing: Sealing[] = [];
  for (const [field, value] of Object.entries(current)) {
    if (value === undefined || field in kept) continue;
    const marked = marks.fields.includes(field);
    const fed = envelopes[field];
    if (!marked && (fed === undefined || !undeclared.includes(field))) continue;
    const person = fed?.person ?? named;
    if (person === null) return "unsealable";
    const category = marked ? fieldCategory(marks, field) : DEFAULT_PERSONAL_CATEGORY;
    sealing.push({ field, person, category });
  }
  const [first] = sealing;
  if (first === undefined) return null;
  const persons = [...new Set(sealing.map(({ person }) => person))];
  return {
    person: named ?? first.person,
    persons: named === null ? persons : [...new Set([named, ...persons])],
    schemaVersion: of.command.schemaVersion,
    sealing,
    current: { ...current, ...kept },
  };
};

export interface RewrittenCommand {
  readonly payload: Readonly<Record<string, unknown>>;
  // Whom its sealed values name, with the key each is sealed under.
  readonly sealedFor: readonly KeyedPerson[];
  // Whether a value was sealed under a key no store keeps, its person forgotten since.
  readonly discarded: boolean;
}

export interface RewriteCommandFunction {
  (
    rewrite: CommandRewrite,
    choose: (person: string, category: string) => Promise<ChosenKey>,
  ): Promise<RewrittenCommand>;
}

/**
 * The payload a rewrite writes, each value sealed under the key `choose` gives its person and
 * category, chosen once for each.
 */
export const rewriteCommand: RewriteCommandFunction = async ({ sealing, current }, choose) => {
  const chosen = new Map<string, Promise<ChosenKey>>();
  const keyOf = (person: string, category: string): Promise<ChosenKey> => {
    const id = JSON.stringify([person, category]);
    const known = chosen.get(id);
    if (known !== undefined) return known;
    const key = choose(person, category);
    chosen.set(id, key);
    return key;
  };
  const payload: Record<string, unknown> = { ...current };
  let discarded = false;
  for (const { field, person, category } of sealing) {
    const { key, discarded: thrownAway } = await keyOf(person, category);
    discarded ||= thrownAway;
    payload[field] = await seal({ key, person, category, value: current[field] });
  }
  const sealedFor = new Map<string, KeyedPerson>();
  for (const value of Object.values(payload)) {
    if (!isSealed(value)) continue;
    const { person, key } = value.$personal;
    sealedFor.set(JSON.stringify([person, key]), { person, fingerprint: key });
  }
  return { payload, sealedFor: [...sealedFor.values()], discarded };
};
