---
"@bounda-dev/cli": minor
---

`bounda generate` reads `state.upcast.ts` in a process directory as the schema history of the process's state and records it in the registry as `stateUpcasts`. The process's `+types/index.ts` gains `Process.StateUpcasts`, for `satisfies` in that module, and, once it exists, `Process.StateUpcastsCheck`, which checks every link of the chain against the state. A `state.upcast.ts` that exports no `upcasts`, exports `formerly`, `merged` or `retired`, or re-exports with `export *` is refused.
