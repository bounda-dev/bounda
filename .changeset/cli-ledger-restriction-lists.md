---
"@bounda-dev/cli": patch
---

`bounda forget-ledger apply` refuses a line whose change of restrictions names what it calls off (`callsOff`), lifts (`lifts`) or replaces (`replaces`) other than as a forget ledger keeps it, with the error it gives any change not so kept, where the app failed on it once it had recorded it. A line that lacks one of them, as an entry written before changes named it does, is applied as naming nothing, as Bounda reads such an event, where a restriction without `callsOff` or a lift without `lifts` failed.
