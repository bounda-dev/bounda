import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import { type StoredCommand, upcastCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { commandAsHeld, olderCommandShapeOf } from "./command-shapes.ts";
import type { OpenedPayload } from "./commands.ts";
import { categoriesSealedIn, categoryOf, isSealed, type SealedValue, seal } from "./crypto.ts";
import { declaredIn, prunedIn } from "./declared.ts";
import { fieldCategory, personNamedBy } from "./marks.ts";
import { copiedFrom, namesInTheClear, namesThrough } from "./older-shapes.ts";
import { commandPlaces } from "./places.ts";
import {
  type ChosenKey,
  type FieldToSeal,
  holding,
  type OpenSealedFunction,
  resealElsewhere,
} from "./resealing.ts";
import type { FieldPlaces } from "./sealed-place.ts";

export interface PlanCommandRewriteArgs {
  readonly of: CommandOf;
  readonly stored: StoredCommand;
  // As stored, sealed.
  readonly payload: unknown;
  readonly opened: OpenedPayload;
}

export interface CommandFieldToSeal extends FieldToSeal {
  readonly person: string;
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
  readonly sealing: readonly CommandFieldToSeal[];
  readonly current: Readonly<Record<string, unknown>>;
  // The envelopes of `current` stored under another name, by the field that holds each now.
  readonly renamed: Readonly<
    Record<string, { readonly sealed: SealedValue; readonly from: string }>
  >;
  readonly places: FieldPlaces;
  // The fingerprints of the keys the values that move leave, but for one a field outside what the
  // marks name is made of, as one in the clear: a forgetting of its category still reaches that one.
  readonly leaving: ReadonlySet<string>;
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
// opened payload gives that field the value the envelope holds.
const passedAlong = (
  { of, stored, payload }: PlanCommandRewriteArgs,
  opened: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, CommandRewrite["renamed"][string]> => {
  if (!isRecord(payload)) return new Map();
  let passed: unknown;
  try {
    passed = upcastCommand({ of, stored, payload });
  } catch {
    return new Map();
  }
  if (!isRecord(passed)) return new Map();
  return new Map(
    Object.entries(passed).flatMap(([field, sealed]) => {
      if (!isSealed(sealed)) return [];
      const from = holding(payload, sealed);
      return from !== undefined && textOf(opened[from]) === textOf(current[field])
        ? [[field, { sealed, from }] as const]
        : [];
    }),
  );
};

/**
 * For a scheduled command or its letter stored in an older shape than its marked command's: the
 * payload, opened, brought to the current shape, with what its schema declares alone and every value
 * the marks name sealed: what the command's code writes now. Each is sealed for the person whose
 * envelope fed it, a sealed value never changing person, and otherwise for the one the current shape
 * names. An envelope the upcasts pass along as it is stays under the key it has, unless the marks
 * have its field in another category, whose key it moves to. `null` for a payload a key no longer opens: the
 * forgetting that removed it removes the command too.
 */
export const planCommandRewrite: PlanCommandRewriteFunction = (args) => {
  const { of, stored, opened } = args;
  const read = opened.payload;
  const marks = of.command.personal;
  if (marks === null || opened.forgotten || !isRecord(read)) return null;
  let current: unknown;
  try {
    current = declaredIn(of.command.schema, upcastCommand({ of, stored, payload: read }));
  } catch (error) {
    return { left: "throws", error };
  }
  if (!isRecord(current)) return null;
  const passed = passedAlong(args, read, current);
  const { envelopes, shared, feeding } = commandAsHeld({
    of,
    stored,
    payload: read,
    envelopes: opened.envelopes,
  });
  const unwritable = shared.filter((field) => current[field] !== undefined);
  if (unwritable.length > 0) return { left: "shared", fields: unwritable };
  const named = marks.person === null ? stored.aggregateId : personNamedBy(current[marks.person]);
  const sealedAs = (field: string): readonly SealedValue[] => {
    const value = isRecord(args.payload) ? args.payload[field] : undefined;
    return isSealed(value) ? [value] : [];
  };
  const older = olderCommandShapeOf({ of, stored });
  // The names a value that gives another marked field too went by up to this one.
  const splitOf = (field: string, from: readonly string[]): Pick<FieldToSeal, "split"> => {
    const [first] = from;
    const splits =
      first !== undefined &&
      from.length === 1 &&
      marks.fields.some((other) => other !== field && feeding.get(other)?.includes(first));
    const names =
      splits && older !== null
        ? namesThrough({ shape: older, payload: read, stored: first, field })
        : null;
    return names === null ? {} : { split: { names, written: stored.timestamp } };
  };
  const kept: Record<string, CommandRewrite["renamed"][string]> = {};
  const sealing: CommandFieldToSeal[] = [];
  for (const [field, value] of Object.entries(current)) {
    if (value === undefined) continue;
    const marked = marks.fields.includes(field);
    const category = fieldCategory(marks, field);
    const along = passed.get(field);
    // One that gives another marked field too may be there for that one alone.
    const split = along === undefined || !marked ? {} : splitOf(field, [along.from]);
    if (
      along !== undefined &&
      (!marked || (categoryOf(along.sealed) === category && split.split === undefined))
    ) {
      kept[field] = along;
      continue;
    }
    if (!marked) continue;
    const fed = along?.sealed.$personal ?? envelopes[field];
    const person = fed?.person ?? named;
    if (person === null) return "unsealable";
    const from =
      along === undefined ? copiedFrom(value, feeding.get(field) ?? [], read) : [along.from];
    const made = from.flatMap(sealedAs);
    sealing.push({
      field,
      person,
      category,
      from: [...new Set(made.map(({ $personal }) => $personal.key))],
      sealedIn: made.flatMap(categoriesSealedIn),
      ...(from.length === 0 ? {} : { stored: from }),
      ...splitOf(field, from),
      ...(made.length > 0 || older === null
        ? {}
        : { namedAs: () => namesInTheClear({ shape: older, held: read, current, field }) }),
    });
  }
  const [first] = sealing;
  if (first === undefined) return null;
  const beside = new Set(
    Object.keys(current)
      .filter((field) => !marks.fields.includes(field))
      .flatMap((field) => feeding.get(field) ?? [])
      .flatMap(sealedAs)
      .map(({ $personal }) => $personal.key),
  );
  const persons = [...new Set(sealing.map(({ person }) => person))];
  return {
    person: named ?? first.person,
    persons: named === null ? persons : [...new Set([named, ...persons])],
    schemaVersion: of.command.schemaVersion,
    sealing,
    current: {
      ...prunedIn(of.command.schema, current),
      ...Object.fromEntries(Object.entries(kept).map(([field, { sealed }]) => [field, sealed])),
    },
    renamed: Object.fromEntries(Object.entries(kept).filter(([field, { from }]) => field !== from)),
    places: commandPlaces(stored),
    // Those of what it held and no longer does, moved or left out, too: nothing there is theirs.
    leaving: new Set(
      Object.keys(args.payload as object)
        .flatMap(sealedAs)
        .map(({ $personal }) => $personal.key)
        .filter((key) => !beside.has(key)),
    ),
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
    choose: (sealing: CommandFieldToSeal) => Promise<ChosenKey>,
    open: OpenSealedFunction,
  ): Promise<RewrittenCommand>;
}

/**
 * The payload a rewrite writes, each value sealed under the key `choose` gives it.
 */
export const rewriteCommand: RewriteCommandFunction = async (
  { sealing, current, renamed, places },
  choose,
  open,
) => {
  const payload: Record<string, unknown> = { ...current };
  let discarded = false;
  for (const one of sealing) {
    const { field, person, category, sealedIn } = one;
    const { key, discarded: thrownAway } = await choose(one);
    discarded ||= thrownAway;
    payload[field] = await seal({
      key,
      place: places(field).place,
      person,
      category,
      sealedIn,
      value: current[field],
    });
  }
  for (const [field, { sealed, from }] of Object.entries(renamed)) {
    payload[field] = await resealElsewhere({
      sealed,
      from: places(from),
      to: places(field).place,
      open,
    });
  }
  const sealedFor = new Map<string, KeyedPerson>();
  for (const value of Object.values(payload)) {
    if (!isSealed(value)) continue;
    const { person, key } = value.$personal;
    sealedFor.set(JSON.stringify([person, key]), { person, fingerprint: key });
  }
  return { payload, sealedFor: [...sealedFor.values()], discarded };
};
