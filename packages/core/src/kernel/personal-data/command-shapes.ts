import type { CommandUpcastContext } from "../../modules/upcast.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import { type StoredCommand, upcastCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { EnvelopedField, Envelopes } from "./event-store.ts";
import type { PersonalMarks } from "./marks.ts";
import { fedBy, type OlderShape, olderShapeThrough } from "./older-shapes.ts";

export interface CommandAsHeldArgs {
  // The command the stored one runs as now; `undefined` for one this code does not declare.
  readonly of: CommandOf | undefined;
  readonly stored: StoredCommand;
  // As `openCommandPayload` opened it, with the envelopes it held.
  readonly payload: unknown;
  readonly envelopes: Envelopes;
}

// What of a stored command's payload holds personal data, judged in the shape the command takes
// now: its marks over that shape, and the fields its envelopes feed there.
export interface CommandAsHeld {
  // In the current shape, or as stored when the upcasts cannot bring it there.
  readonly payload: unknown;
  // By the field of `payload` each envelope's value feeds.
  readonly envelopes: Envelopes;
  readonly marks: PersonalMarks | null;
}

export interface CommandAsHeldFunction {
  (args: CommandAsHeldArgs): CommandAsHeld;
}

// Where the upcasts cannot tell, every field in the clear is taken as personal, in the category the
// marks give it or the default one: more than the current shape would hold, never fewer.
const everyField = (
  marks: PersonalMarks | null,
  payload: unknown,
  envelopes: Envelopes,
): PersonalMarks => ({
  person: marks?.person ?? null,
  fields: [
    ...new Set([
      ...(marks?.fields ?? []),
      ...(isRecord(payload) ? Object.keys(payload).filter((field) => !(field in envelopes)) : []),
    ]),
  ],
  categories: marks?.categories ?? {},
});

// The fields of the current shape each envelope's value feeds, every field where the upcasts cannot
// tell; a field fed by the stored one of its own name keeps that one's envelope.
const envelopesFed = (
  shape: OlderShape,
  payload: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  envelopes: Envelopes,
): Envelopes => {
  const feeds = Object.entries(envelopes).map(([field, enveloped]) => ({
    field,
    enveloped,
    fed: fedBy({ shape, payload, at: 0, field }) ?? Object.keys(current),
  }));
  const fed: Record<string, EnvelopedField> = {};
  for (const { field, enveloped, fed: into } of feeds) {
    if (into.includes(field)) fed[field] = enveloped;
  }
  for (const { enveloped, fed: into } of feeds) {
    for (const field of into) fed[field] ??= enveloped;
  }
  return fed;
};

/**
 * A stored command's payload as what reads personal data judges it: brought to the shape its
 * command takes now, read with the current marks, each envelope it held standing for the fields
 * its value feeds there. As stored for a command this code does not declare; as stored, every field
 * taken as personal, when its upcasts throw or newer code wrote it.
 */
export const commandAsHeld: CommandAsHeldFunction = ({ of, stored, payload, envelopes }) => {
  if (of === undefined) return { payload, envelopes, marks: null };
  const { upcasts, schemaVersion: known, personal: marks } = of.command;
  const { type, aggregateId, timestamp, schemaVersion } = stored;
  if (schemaVersion === known) return { payload, envelopes, marks };
  if (schemaVersion < known) {
    let current: unknown;
    try {
      current = upcastCommand({ of, stored, payload });
    } catch {
      return { payload, envelopes, marks: everyField(marks, payload, envelopes) };
    }
    if (!isRecord(payload) || !isRecord(current)) return { payload: current, envelopes: {}, marks };
    const shape = olderShapeThrough<CommandUpcastContext>(upcasts.slice(schemaVersion - 1), {
      type,
      aggregateId,
      timestamp,
    });
    return { payload: current, envelopes: envelopesFed(shape, payload, current, envelopes), marks };
  }
  return { payload, envelopes, marks: everyField(marks, payload, envelopes) };
};
