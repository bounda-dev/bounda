---
"@bounda-dev/core": patch
---

A process event or deadline that a retry of a process's dead letter drains, and that meets what newer code wrote, waits for that code: `deadLetters.retry` rejects with `SCHEMA_AHEAD` and the letter stays `failed`, keeping what the retry ran before it, and the worker's retry of a restricted person's letters, once the restriction is lifted, tries again after its back-off, as it does for any such error. Before, the step was dead-lettered as `retriable_exhausted`, with a new `ProcessFailed`, and the letter retried marked `retried`, so only another retry by hand after the deploy brought the process back.
