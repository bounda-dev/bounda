import type { AppRegistry } from "../register/index.ts";
import type { TypeNameOf } from "./naming.ts";
import type { PersonalPayloadFieldsOf, PersonalStateFieldsOf } from "./personal.ts";
import type { Registry } from "./registry.ts";

/**
 * The lifecycle events of a process that carry its state, whose personal fields `redact` reaches.
 */
export type ProcessStateEventType =
  | "ProcessStarted"
  | "ProcessHandled"
  | "ProcessDeadlineReached"
  | "ProcessTimedOut";

/**
 * One event `redact` reaches: the event as the person's export lists it, by its stream, type and
 * id, and the fields to seal for good, those of its payload, or of the state a process's lifecycle
 * event carries. The fields its type marks `personal` now are offered by name; any other field is
 * taken too, and reached when the stored event holds it sealed for the person, as under a mark an
 * earlier version of the type had. `redact` refuses a field the event holds in the clear unless
 * its type marks it now, one it holds sealed for another person, and one it does not hold.
 */
export interface RedactedFields<
  AggregateType extends string = string,
  Type extends string = string,
  Field extends string = string,
> {
  readonly aggregateType: AggregateType;
  readonly aggregateId: string;
  readonly type: Type;
  readonly id: string;
  readonly fields: readonly (Field | (string & {}))[];
}

type EventTargetsOf<Aggregate extends string, Events> = {
  [Key in keyof Events & string]: RedactedFields<
    Aggregate,
    TypeNameOf<Key>,
    PersonalPayloadFieldsOf<Events[Key]>
  >;
}[keyof Events & string];

type ProcessTargetsOf<Aggregate extends string, Processes> = {
  [Key in keyof Processes & string]: Processes[Key] extends { readonly module: infer Module }
    ? RedactedFields<
        `process:${Aggregate}.${Key}`,
        ProcessStateEventType,
        PersonalStateFieldsOf<Module>
      >
    : never;
}[keyof Processes & string];

// No module marks a retired event's fields any more, so any field the event sealed is one.
type RetiredTargetsOf<Aggregate extends string, Entry> = Entry extends {
  readonly retired: infer Retired;
}
  ? [keyof Retired & string] extends [never]
    ? never
    : RedactedFields<Aggregate, TypeNameOf<keyof Retired & string>, string>
  : never;

// Nothing marks a retired process's state any more, so any field it sealed is one.
type RetiredProcessTargetsOf<Aggregate extends string, Entry> = Entry extends {
  readonly retiredProcesses: infer Retired;
}
  ? {
      [Key in keyof Retired & string]: RedactedFields<
        `process:${Aggregate}.${Key}`,
        ProcessStateEventType,
        string
      >;
    }[keyof Retired & string]
  : never;

// A retired aggregate's events are read as stored: any of its types, with any field it sealed.
type RetiredAggregateTargetsOf<R extends Registry> = R extends {
  readonly retiredAggregates: infer Retired;
}
  ? [keyof Retired & string] extends [never]
    ? never
    : RedactedFields<keyof Retired & string, string, string>
  : never;

/**
 * What `redact` takes of one event of the registry `R`: for each event type, retired ones
 * included, its aggregate and its type; for each process, retired ones included, its stream and
 * the lifecycle events that carry its state; any event of a retired aggregate; each with the
 * fields to seal, those marked `personal` now offered by name. Any event and field names for the
 * untyped `Registry`.
 */
export type RedactionTarget<R extends Registry = AppRegistry> = Registry extends R
  ? RedactedFields
  :
      | {
          [Aggregate in keyof R["aggregates"] & string]:
            | EventTargetsOf<Aggregate, R["aggregates"][Aggregate]["events"]>
            | RetiredTargetsOf<Aggregate, R["aggregates"][Aggregate]>
            | ProcessTargetsOf<Aggregate, R["aggregates"][Aggregate]["processes"]>
            | RetiredProcessTargetsOf<Aggregate, R["aggregates"][Aggregate]>;
        }[keyof R["aggregates"] & string]
      | RetiredAggregateTargetsOf<R>;

/**
 * What `redact(personId, options)` takes besides the person.
 */
export interface RedactOptions<R extends Registry = AppRegistry> {
  /**
   * The events whose fields hold a value of the person that is wrong, each with the fields to
   * seal: every one must name the person.
   */
  readonly events: readonly RedactionTarget<R>[];
}
