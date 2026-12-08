---
"@bounda-dev/core": minor
---

A process's state has a schema history of its own: `state.upcast.ts` in the process directory exports `upcasts`, oldest version first, and nothing else, which the registry holds as the process's `stateUpcasts`. `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut`, the lifecycle events that carry the state, are written in the state's schema version, its upcasters plus one, and loading an instance runs each stored state through the upcasters from its version on, with the lifecycle event's `UpcastContext`, before `state` parses it. A state past this code's version is never read: a start refuses a store that holds one with a `ConfigurationError` naming the process, and one newer code wrote after the start makes the step wait with `SchemaAheadError`, spending none of its attempts. The instances of a process the registry no longer has are read as stored. Boot refuses a `state.upcast.ts` for a process without `state`, one whose `upcasts` is not a non-empty array of functions, and one that exports `formerly`, `merged` or `retired`.

`StateUpcastsCheck` types a state's chain link by link as `UpcastsCheck` does a payload's, against the input of the `state` schema (`ProcessStateInputOf`), with messages that speak of the state.

`createTestApp` takes seeds on a process's stream, `process:<aggregate>.<process>`: the four lifecycle events that carry the state in a version up to the state's, the others in version 1, none with `begins`. Their `marks` name fields of the state, sealed for the person the state names, and are never recorded. A seed of a process the registry does not have, of a type that is no lifecycle event, or that carries no object as `state`, refuses to boot.
