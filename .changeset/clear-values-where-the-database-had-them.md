---
"@bounda-dev/core": minor
---

**A copy restored from before a field was personal keeps its values where the database did.** Mark `address` in `archive`, kept 10 years, and move it later to `offers`, kept 7 days: the database keeps in `archive` the values it had sealed there until you accept the move. A copy from before the first of those deploys holds them in the clear, and its worker sealed them in `offers` at once, so they were gone a week later with nobody asked. It now seals them where the forget ledger tells the database had them, in events, process states, scheduled commands and dead letters, and they wait there.
