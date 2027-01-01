---
"@bounda-dev/core": patch
---

**A rebuild reads more events at once.** It starts at `runtime.dispatcher.batchSize` and goes up to five times as many, 500 by default, while its batches fit well within `projectionBatchTime`, so it asks your database less often. `maxEvents` still says where it stops.
