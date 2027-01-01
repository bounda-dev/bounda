import type {
  LoadArgs,
  ReadAllArgs,
  ReadByPersonArgs,
  ReadOneArgs,
} from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";

export interface Unread {
  readonly error: unknown;
}

export interface UnreadOfFunction {
  (event: StoredEvent): Unread | undefined;
}

// The events handed out as stored because this code could not read them, each a copy of its own, so
// a mark never outlives the read that made it.
const unreadEvents = new WeakMap<StoredEvent, Unread>();

// An event `readReadable`, or a read `keepingUnread`, hands out as stored rather than rejecting, as
// an upcast threw on it or a value it holds sealed does not open there: whoever takes it fails on it
// the way it fails on anything else; anyone else passes by.
export const unreadOf: UnreadOfFunction = (event) => unreadEvents.get(event);

export interface MarkUnreadFunction {
  (event: StoredEvent, unread: Unread): StoredEvent;
}

// `event`, a copy of its own, marked as one `unread.error` kept from being read.
export const markUnread: MarkUnreadFunction = (event, unread) => {
  unreadEvents.set(event, unread);
  return event;
};

// Enumerable, so a store that spreads the arguments it passes down keeps it.
const KEEP_UNREAD: unique symbol = Symbol("bounda.keepUnread");

type EventReadArgs = LoadArgs | ReadOneArgs | ReadByPersonArgs | ReadAllArgs;

export interface KeepingUnreadFunction {
  <Args extends EventReadArgs>(args: Args): Args;
}

// A read whose reader fails on its own what could not be read, as `unreadOf` tells, rather than
// taking the read as refused: only `readReadable`, the loader of process instances, whose state
// fails the instance alone, and the backfill naming a letter's instance. Every other read rejects,
// so nothing else reads a payload in a shape not its own. Of a person's events, those newer code
// wrote come out so too, for what moves their values and leaves such an event to that code.
export const keepingUnread: KeepingUnreadFunction = (args) => ({ ...args, [KEEP_UNREAD]: true });

export interface KeepsUnreadFunction {
  (args: EventReadArgs): boolean;
}

export const keepsUnread: KeepsUnreadFunction = (args) => Reflect.get(args, KEEP_UNREAD) === true;

const AS_STORED: unique symbol = Symbol("bounda.asStored");

export interface AskingStoredFunction {
  (args: ReadOneArgs): ReadOneArgs;
}

// A read of one event as the store holds it, neither opened nor upcast: for what its envelopes tell
// without a key, which a transaction must not wait for.
export const askingStored: AskingStoredFunction = (args) => ({ ...args, [AS_STORED]: true });

export interface AsksStoredFunction {
  (args: ReadOneArgs): boolean;
}

export const asksStored: AsksStoredFunction = (args) => Reflect.get(args, AS_STORED) === true;

export interface ReadOrThrowFunction {
  (event: StoredEvent): void;
}

export const readOrThrow: ReadOrThrowFunction = (event) => {
  const unread = unreadOf(event);
  if (unread !== undefined) throw unread.error;
};
