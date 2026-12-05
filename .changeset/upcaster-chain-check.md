---
"@bounda-dev/cli": minor
---

When an event has an `<event>.upcast.ts`, `bounda generate` writes `UpcastsCheck` into the event's generated types, so every link of the upcaster chain is checked by typecheck without a `satisfies` in the module. The check needs `upcasts` to be a tuple: `satisfies Event.Upcasts` or `as const` both do, and a plain-array `upcasts` now fails typecheck.
