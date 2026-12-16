---
"@bounda-dev/core": patch
---

A read model rebuild that another rebuild took over no longer records where it started over the start of the one that took over. When the first was slow to read where the stream stood, its late write could hide from the other a redaction settled or a value the backfill sealed for good in between, and that rebuild then put in place a table still holding what they made unreadable. The superseded rebuild now writes nothing before it rejects with `RebuildSupersededError`, so the one that took over sees what was made unreadable since it started and starts again from a fresh shadow.
