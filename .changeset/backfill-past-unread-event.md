---
"@bounda-dev/core": patch
---

The personal-data backfill no longer stops at an event stored in an older shape that its upcasters throw on, or whose process state its state upcasters throw on, where it failed at that event on every pass and left everything written after it in the clear, through `forget`. It leaves that event as stored, sealing the fields its marks name in that shape, seals the rest of the store, and logs a warning naming the event once; `caughtUp` stays `false` until code whose upcasters read it runs, on another instance or this one restarted, and the walk goes back and writes it in its current shape. An upcaster that throws on what newer code wrote still stops the walk before the event. A process letter whose instance is found through such an event no longer fails the walk's pass through the dead letters: it names no state person, as when `correlate` throws.
