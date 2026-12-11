---
"@bounda-dev/core": patch
"@bounda-dev/cli": patch
---

The reconciliation, `applyAgain` and `unrestrict` read a change of restrictions the forget ledger holds from before changes named what they call off, lift or replace, where they failed on a restriction without `callsOff` or a lift without `lifts`: the reconciliation stopped at that entry on every pass, applying none after it, and `unrestrict` failed for that person. Each is committed again in the shape of today's events: a restriction calls off the lifts announced it finds on its ground, an announcement names nothing and lifts nothing when due, and a lift takes the restrictions of its grounds and categories made by its time, whichever change made them, as it took every one that matched. `bounda forget-ledger apply` hands such a line to the app as written, and takes a lift, or its announcement, that names a restriction made before restrictions kept the change that made them, by `""`, as `unrestrict` names one on a database migrated from then.
