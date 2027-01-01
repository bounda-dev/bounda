---
"@bounda-dev/core": patch
---

**A rebuild reads more events at once.** It takes five times `runtime.dispatcher.batchSize`, 500 events by default, where it took one, so it asks your database less often. `projectionBatchTime` still says how long each batch holds its transaction, and `maxEvents` where it stops.
