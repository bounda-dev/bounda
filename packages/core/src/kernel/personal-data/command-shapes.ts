import type { CommandUpcastContext } from "../../modules/upcast.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import { type StoredCommand, upcastCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { EnvelopedField, Envelopes } from "./event-store.ts";
import type { PersonalMarks } from "./marks.ts";
import { fedBy, type OlderShape, olderShapeThrough } from "./older-shapes.ts";

export interface OlderCommandShapeOfArgs {
  readonly of: CommandOf;
  readonly stored: StoredCommand;
}

export interface OlderCommandShapeOfFunction {
  (args: OlderCommandShapeOfArgs): OlderShape | null;
}

// The upcasts of a command stored in an older shape than its command's; `null` for any other.
export const olderCommandShapeOf: OlderCommandShapeOfFunction = ({ of, stored }) => {
  const { type, aggregateId, timestamp, schemaVersion } = stored;
  if (schemaVersion >= of.command.schemaVersion) return null;
  return olderShapeThrough<CommandUpcastContext>(of.command.upcasts.slice(schemaVersion - 1), {
    type,
    aggregateId,
    timestamp,
  });
};

export interface CommandAsHeldArgs {
  // The command the stored one runs as now; `undefined` for one this code does not declare.
  readonly of: CommandOf | undefined;
  readonly stored: StoredCommand;
  // As `openCommandPayload` opened it, with the envelopes it held.
  readonly payload: unknown;
  readonly envelopes: Envelopes;
  // The person a read judges the payload for: a field the values of several persons feed stands
  // for them, with their envelope.
  readonly person?: string;
}

// What of a stored command's payload holds personal data, judged in the shape the command takes
// now: its marks over that shape, and the fields its envelopes feed there.
export interface CommandAsHeld {
  // In the current shape, or as stored when the upcasts cannot bring it there.
  readonly payload: unknown;
  // By the field of `payload` each envelope's value feeds.
  readonly envelopes: Envelopes;
  // The fields of `payload` the values of more than one person feed.
  readonly shared: readonly string[];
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
// tell. A field several feed stands for the person judged, with their envelope, if one is theirs;
// otherwise for the stored one of its own name, or else the first.
const envelopesFed = (
  shape: OlderShape,
  payload: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  envelopes: Envelopes,
  person: string | undefined,
): { readonly envelopes: Envelopes; readonly shared: readonly string[] } => {
  const feeding = new Map<
    string,
    { readonly from: string; readonly enveloped: EnvelopedField }[]
  >();
  for (const [from, enveloped] of Object.entries(envelopes)) {
    for (const field of fedBy({ shape, payload, at: 0, field: from }) ?? Object.keys(current)) {
      feeding.set(field, [...(feeding.get(field) ?? []), { from, enveloped }]);
    }
  }
  const fed: Record<string, EnvelopedField> = {};
  const shared: string[] = [];
  for (const [field, feeds] of feeding) {
    const theirs = feeds.filter(({ enveloped }) => enveloped.person === person);
    const among = theirs.length > 0 ? theirs : feeds;
    const chosen = among.find(({ from }) => from === field) ?? among[0];
    if (chosen !== undefined) fed[field] = chosen.enveloped;
    if (new Set(feeds.map(({ enveloped }) => enveloped.person)).size > 1) shared.push(field);
  }
  return { envelopes: fed, shared };
};

/**
 * A stored command's payload as what reads personal data judges it: brought to the shape its
 * command takes now, read with the current marks, each envelope it held standing for the fields
 * its value feeds there. As stored for a command this code does not declare; as stored, every field
 * taken as personal, when its upcasts throw or newer code wrote it.
 */
export const commandAsHeld: CommandAsHeldFunction = ({
  of,
  stored,
  payload,
  envelopes,
  person,
}) => {
  if (of === undefined) return { payload, envelopes, shared: [], marks: null };
  const { schemaVersion: known, personal: marks } = of.command;
  const shape = olderCommandShapeOf({ of, stored });
  if (stored.schemaVersion === known) return { payload, envelopes, shared: [], marks };
  if (shape !== null) {
    let current: unknown;
    try {
      current = upcastCommand({ of, stored, payload });
    } catch {
      return { payload, envelopes, shared: [], marks: everyField(marks, payload, envelopes) };
    }
    if (!isRecord(payload) || !isRecord(current)) {
      return { payload: current, envelopes: {}, shared: [], marks };
    }
    return { payload: current, ...envelopesFed(shape, payload, current, envelopes, person), marks };
  }
  return { payload, envelopes, shared: [], marks: everyField(marks, payload, envelopes) };
};
