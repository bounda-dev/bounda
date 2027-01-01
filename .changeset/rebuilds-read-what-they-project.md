---
"@bounda-dev/core": patch
"@bounda-dev/postgresql": patch
---

**A rebuild reads only the events its read model uses.** The database leaves out those of the types none of its projections takes, so a read model of few events in a long history is ready many times sooner. The `events` a rebuild answers with, and `bounda rebuild` prints, no longer counts them; `position` is where it was.

If you wrote an adapter, `readAll` may now receive `skip`, the kinds of event to leave out and the position to stop at. It is a hint: a store that ignores it stays right.
