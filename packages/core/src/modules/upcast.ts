import type { StoredEvent } from "../contracts/event.ts";

/**
 * What an upcast may know about the stored event it is upgrading, besides its payload: where the
 * event sits, when it was recorded and the name it was stored under. Read-only, and it carries no
 * metadata.
 */
export interface UpcastContext {
  /**
   * The type the event was stored under: the current one, one of its `formerly`, or one of its
   * `merged`. Tells apart the payloads of the types merged into the event, which may enter the
   * chain at the same version.
   */
  readonly type: StoredEvent["type"];
  readonly aggregateId: StoredEvent["aggregateId"];
  readonly timestamp: StoredEvent["timestamp"];
  /**
   * The event's position in its stream, not its `schemaVersion`.
   */
  readonly version: StoredEvent["version"];
}

/**
 * One step of an event's schema history: turns the payload as version `n` stored it into the
 * payload of version `n + 1`, given the context of the stored event. Pure and synchronous; a step
 * that needs no context may declare only the payload.
 */
export type Upcast<From, To> = (payload: From, context: UpcastContext) => To;

/**
 * The `upcasts` export of `<event>.upcast.ts`: one function per schema version the event has had,
 * oldest first, the last one producing the payload the event has today. An event with `n`
 * upcasts is written with `schemaVersion` `n + 1`, and a stored event with version `v` is passed
 * through the upcasts from index `v - 1` on when it is read.
 *
 * Declare the export with `satisfies Event.Upcasts` or `as const`: annotating it with this type
 * hides the individual links, so the generated check refuses it.
 *
 * This type alone checks only the last step against the current payload type; the generated types
 * check every link (each must accept what the one before returns) through `UpcastsCheck`.
 */
export type Upcasts<Final> = readonly [...Upcast<never, unknown>[], Upcast<never, Final>];

/**
 * An `<event>.upcast.ts` module: the event's schema history, `upcasts`, its former names,
 * `formerly`, the types merged into it, `merged`, or any of them together. `formerly` lists the
 * types the event itself was stored under before, oldest first; `merged`, in any order, every
 * name the types merged into it were stored under. Their events are read as this one, through
 * `upcasts` from the version they were stored in, which counts on across a rename or a merge. A
 * retired event's module exports only `formerly` and `merged`.
 */
export type UpcastsModule = {
  readonly formerly?: readonly string[];
  readonly merged?: readonly string[];
} & (
  | { readonly upcasts: Upcasts<unknown> }
  | { readonly upcasts?: undefined; readonly formerly: readonly string[] }
  | { readonly upcasts?: undefined; readonly merged: readonly string[] }
);

declare const upcastsError: unique symbol;

export interface UpcastsError<Message extends string> {
  readonly [upcastsError]: Message;
}

// How a chain's errors name what it upcasts, and the type its upcasts are declared against.
interface ChainWords {
  readonly event: {
    readonly carried: "payload";
    readonly current: "the event's current payload";
    readonly empty: "an event that never changed has no upcast module";
    readonly declared: "Event.Upcasts";
  };
  readonly state: {
    readonly carried: "state";
    readonly current: "the process's current state";
    readonly empty: "a process state that never changed has no state.upcast.ts";
    readonly declared: "Process.StateUpcasts";
  };
}

type ChainOf = keyof ChainWords;

type LinkCheck<
  Links,
  Payload,
  Previous,
  Index extends readonly unknown[],
  Of extends ChainOf,
> = Links extends readonly [infer Link, ...infer Rest]
  ? Link extends (...args: infer Args) => infer Result
    ? Link extends Upcast<never, unknown>
      ? Index extends readonly []
        ? NextLink<Rest, Payload, Result, Index, Of>
        : Args extends readonly []
          ? UpcastsError<`upcasts[${Index["length"]}] declares no ${ChainWords[Of]["carried"]} parameter, so it cannot accept what the previous upcast returns`>
          : [Previous] extends [Args[0]]
            ? NextLink<Rest, Payload, Result, Index, Of>
            : UpcastsError<`upcasts[${Index["length"]}] does not accept what the previous upcast returns`>
      : UpcastsError<`upcasts[${Index["length"]}] asks for more than an upcast is given: the ${ChainWords[Of]["carried"]} and an UpcastContext`>
    : UpcastsError<`upcasts[${Index["length"]}] is not a function`>
  : true;

type NextLink<
  Rest,
  Payload,
  Result,
  Index extends readonly unknown[],
  Of extends ChainOf,
> = Rest extends readonly []
  ? [Result] extends [Payload]
    ? true
    : UpcastsError<`the last upcast does not return ${ChainWords[Of]["current"]}`>
  : LinkCheck<Rest, Payload, Result, [...Index, unknown], Of>;

// What `UpcastsCheck` and `StateUpcastsCheck` hold `upcasts` to: the chain itself when every link
// fits, else the error.
export type ChainCheck<Links, Payload, Of extends ChainOf = "event"> = Links extends readonly []
  ? UpcastsError<`upcasts is empty: ${ChainWords[Of]["empty"]}`>
  : Links extends readonly unknown[]
    ? number extends Links["length"]
      ? Links extends readonly [...unknown[], unknown]
        ? UpcastsError<`upcasts is annotated with a type that hides its links: declare it with \`satisfies ${ChainWords[Of]["declared"]}\` or \`as const\`, without an annotation`>
        : UpcastsError<`upcasts is a plain array, not a tuple: declare it with \`satisfies ${ChainWords[Of]["declared"]}\` or \`as const\``>
      : LinkCheck<Links, Payload, never, [], Of> extends infer Outcome
        ? Outcome extends true
          ? Links
          : Outcome
        : never
    : UpcastsError<"upcasts is not an array">;

// What `StateUpcastsCheck` holds `deadlines` to: each name a deadline had before, to one of
// `Deadline`, those of the state now.
export type RenamesCheck<Renames, Deadline extends string> =
  Renames extends Readonly<Record<string, string>>
    ? {
        readonly [Former in keyof Renames]: Former extends "timeout"
          ? UpcastsError<"deadlines.timeout: the timeout is no deadline() of the state, and keeps its name">
          : Former extends Deadline
            ? UpcastsError<`deadlines.${Former & string}: ${Former & string} is a deadline() of the state now, so it cannot be a name one had before`>
            : string extends Renames[Former]
              ? UpcastsError<`deadlines.${Former & string} is a plain string: declare deadlines with \`satisfies Process.RenamedDeadlines\` or \`as const\``>
              : Renames[Former] extends Deadline
                ? Renames[Former]
                : UpcastsError<`deadlines.${Former & string} names ${Renames[Former] & string}, which is no deadline() of the state now`>;
      }
    : UpcastsError<"deadlines is not an object of the names deadlines had before to the ones they have now">;

type ExpectedModule<Payload, Module, Of extends ChainOf, Deadline extends string = never> = {
  readonly [Key in keyof Module]: Key extends "upcasts"
    ? ChainCheck<Module[Key], Payload, Of>
    : Of extends "state"
      ? Key extends "deadlines"
        ? RenamesCheck<Module[Key], Deadline>
        : Module[Key]
      : Module[Key];
};

/**
 * Checks an `<event>.upcast.ts` module link by link: each upcast must take no more than the payload
 * and an `UpcastContext`, each after the first must accept what the one before returns, the last
 * must return the event's current `Payload`, and `upcasts` must be a tuple (declare it with
 * `satisfies Event.Upcasts` or `as const`; a plain array, or a declaration annotated with the
 * `Upcasts` type, is refused). The first upcast's payload is free. A broken chain fails to compile
 * at the use of this type; the generated `+types` file already uses it for every event with an
 * upcast module.
 */
export type UpcastsCheck<
  Payload,
  Module extends ExpectedModule<Payload, Module, "event"> & { readonly upcasts: unknown },
> = Module;

/**
 * Checks a process's `state.upcast.ts` link by link, as `UpcastsCheck` checks an event's: the last
 * upcast must return what the process's `state` schema takes today, its input, `State`, and
 * `upcasts` must be a tuple (declare it with `satisfies Process.StateUpcasts` or `as const`). Its
 * `deadlines` must give each former name a `Deadline`, one of the state's `deadline()` fields now,
 * and name none of them, nor `timeout`, as a former one (declare it with
 * `satisfies Process.RenamedDeadlines` or `as const`). The generated `+types` file of the
 * process's `index.ts` uses it for every process with one.
 */
export type StateUpcastsCheck<
  State,
  Module extends ExpectedModule<State, Module, "state", Deadline> & { readonly upcasts: unknown },
  Deadline extends string = never,
> = Module;
