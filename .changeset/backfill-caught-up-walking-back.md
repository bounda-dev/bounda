---
"@bounda-dev/core": patch
---

The personal-data backfill no longer reports `caughtUp: true`, in `app.getLag()` and `app.status()`, while its walk goes back to an event it left in an older shape, one its upcasters threw on or a waiting redaction held back, and has not reached the head again. It did from the moment the walk went back until it met that event again, on every restart and every change of the instance walking, and, when that instance stopped in between, until another took the walk over, `nextDueAt` meanwhile returning `null`, so a Durable Object did not wake to finish it. The note of what the walk left now stays until the walk back reaches the head, moving up past what it rewrote, so an instance that takes over a walk back cut short goes back no further than the first event still left; at the head it gives way to that event, or goes, never over one another instance wrote meanwhile.
