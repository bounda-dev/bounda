---
"@bounda-dev/core": patch
"@bounda-dev/cli": patch
---

`bounda samples capture` writes redacted samples of what the store really holds, the events, the state of process instances and the scheduled commands, into a file you commit (`stored-samples.json`, or `--output`), and `checkStoredSamples({ registry, samples })` from `@bounda-dev/core/testing` returns the samples today's code can no longer read, each with its kind, type, schema version, the reason (`unknown`, `ahead`, `upcast` or `schema`) and the field, so a test fails on the history that happened and not only on the history written by hand. Per type and schema version it keeps up to `--per-version` samples of distinct shapes, oldest first; every sealed value is captured as `null`, as it reads once its person is forgotten, every value equal to an id of a person the record names is replaced by a stand-in, values written in the clear are kept, and metadata is not captured. `app.captureStoredSamples({ perVersion })` and `serializeStoredSamples` from `@bounda-dev/core` are what the command calls.
