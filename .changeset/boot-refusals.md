---
"@bounda-dev/core": minor
---

The app refuses to start, with `ConfigurationError`, a read model that marks a field `.person()` and none `.personal()` while it projects an event with personal fields, unless it projects `PersonalDataForgotten`: what it derives from those fields is kept in the clear, and a forgetting would leave it there. `.bounda/types.ts` already failed to compile on it, but an app built from a registry written by hand started, under `createApp` and `createTestApp`. Give such a read model a projection of `PersonalDataForgotten` that deletes or clears the person's rows, or mark what it keeps `.personal()`; one that keeps nothing derived from that data drops `.person()` and exports `holdsPersonalData = false` from its view.
