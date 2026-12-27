import type { CommandUpcastContext } from "../../modules/upcast.ts";
import type { CommandOf } from "../aggregate/runtime.ts";
import { type StoredCommand, upcastCommand } from "../command/stored-commands.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { type EnvelopedField, type Envelopes, everSealedIn } from "./event-store.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import { type MovedValue, movedAmong } from "./moved-values.ts";
import { fedFrom, type OlderShape, olderShapeThrough } from "./older-shapes.ts";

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
  // By the field of `payload`, every stored field whose envelope feeds it.
  readonly feeding: ReadonlyMap<string, readonly string[]>;
  readonly marks: PersonalMarks | null;
  // Whether `payload` could not be brought to the current shape: any of its fields may be, under
  // another name, one the command marks.
  readonly unshaped: boolean;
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
  envelopes: Envelopes,
  person: string | undefined,
): Pick<CommandAsHeld, "envelopes" | "shared" | "feeding"> => {
  const feeding = fedFrom({ shape, payload, fields: Object.keys(envelopes) });
  const fed: Record<string, EnvelopedField> = {};
  const shared: string[] = [];
  for (const [field, stored] of feeding) {
    const feeds = stored.map((from) => ({ from, enveloped: envelopes[from] as EnvelopedField }));
    const theirs = feeds.filter(({ enveloped }) => enveloped.person === person);
    const among = theirs.length > 0 ? theirs : feeds;
    const chosen = among.find(({ from }) => from === field) ?? among[0];
    if (chosen !== undefined) fed[field] = chosen.enveloped;
    if (new Set(feeds.map(({ enveloped }) => enveloped.person)).size > 1) shared.push(field);
  }
  return { envelopes: fed, shared, feeding };
};

const feedingNone: ReadonlyMap<string, readonly string[]> = new Map();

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
  const asStored = { payload, envelopes, shared: [], feeding: feedingNone, unshaped: false };
  if (of === undefined) return { ...asStored, marks: null };
  const { schemaVersion: known, personal: marks } = of.command;
  const shape = olderCommandShapeOf({ of, stored });
  if (stored.schemaVersion === known) return { ...asStored, marks };
  if (shape !== null) {
    let current: unknown;
    try {
      current = upcastCommand({ of, stored, payload });
    } catch {
      return { ...asStored, marks: everyField(marks, payload, envelopes), unshaped: true };
    }
    if (!isRecord(payload) || !isRecord(current)) {
      return { ...asStored, payload: current, envelopes: {}, marks };
    }
    return {
      payload: current,
      ...envelopesFed(shape, payload, envelopes, person),
      marks,
      unshaped: false,
    };
  }
  return { ...asStored, marks: everyField(marks, payload, envelopes), unshaped: true };
};

export interface CommandCategoriesOfArgs {
  readonly of: CommandOf | undefined;
  // The envelopes the stored payload held, by the stored field.
  readonly envelopes: Envelopes;
  readonly held: CommandAsHeld;
}

export interface CommandCategoriesOfFunction {
  (args: CommandCategoriesOfArgs): (field: string) => readonly string[];
}

/**
 * Every category a field of a stored command, as `held` has it, counts in: those the values that
 * feed it were sealed in, and the one the command marks it in today, or each it marks a field in
 * while nothing tells which of them this one is.
 */
export const commandCategoriesOf: CommandCategoriesOfFunction = ({ of, envelopes, held }) => {
  const marks = of?.command.personal ?? null;
  const marked = (field: string): readonly string[] => {
    if (marks === null) return [];
    if (held.unshaped) return marks.fields.map((one) => fieldCategory(marks, one));
    return marks.fields.includes(field) ? [fieldCategory(marks, field)] : [];
  };
  return (field) => {
    const own = held.envelopes[field];
    const feeding = (held.feeding.get(field) ?? []).flatMap((from) => envelopes[from] ?? []);
    return [
      ...new Set([
        ...(own === undefined ? [] : everSealedIn(own)),
        ...feeding.flatMap(everSealedIn),
        ...marked(field),
      ]),
    ];
  };
};

export interface MovedInCommandFunction {
  (args: Omit<CommandAsHeldArgs, "person">): readonly MovedValue[];
}

// What a stored command about to run holds of fields that moved, in the shape its handler reads.
export const movedInCommand: MovedInCommandFunction = (args) => {
  if (Object.keys(args.envelopes).length === 0) return [];
  const held = commandAsHeld(args);
  return movedAmong(held.payload, commandCategoriesOf({ ...args, held }));
};
