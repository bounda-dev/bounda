---
"@bounda-dev/cli": minor
---

`bounda generate` reads `state.upcast.ts` in a process directory as the schema history of the process's state and records it in the registry as `stateUpcasts`. The process's `+types/index.ts` gains `Process.StateUpcasts` and `Process.RenamedDeadlines`, for `satisfies` on that module's `upcasts` and `deadlines`, and, once it exists, `Process.StateUpcastsCheck`, which checks every link of the chain against the state and every renamed deadline against the state's deadline fields. A `state.upcast.ts` that exports no `upcasts`, exports anything besides `upcasts` and `deadlines`, or re-exports with `export *` is refused.
