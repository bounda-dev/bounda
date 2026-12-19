---
"@bounda-dev/core": patch
---

**A value in force stays in force when a projection reads it and writes it back, whatever else its event holds.** Once a field has moved to another category, one event can hold a value in force and one a forgetting kept in the same category. A projection that reads a row and writes it whole while it handles that event leaves in force what it read so, instead of restricting it with the kept one.

What a projection makes of such a value while it handles that event is restricted: see [Restricted rows](https://docs.bounda.dev/reference/limitations/#restricted-rows).
