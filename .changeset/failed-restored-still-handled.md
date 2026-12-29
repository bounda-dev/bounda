---
"@bounda-dev/core": patch
---

**An `app.restored()` that fails halfway no longer hides the restore.** When the database failed just after the call had counted the restore, it rejected, but the instance took the restore as handled: its background jobs did not start over, the forget ledger was not read again, and someone forgotten after the backup stayed readable on it. Its next pass now finishes what the call began, and the restore is counted once. So do calling it again and the next start, which could count it twice. If `bounda restored` fails, run it again.
