---
"@bounda-dev/core": patch
---

**A value in force stays in force when a projection reads it and writes it back.** Once a field had moved to another category, one event could hold a value in force and one a forgetting kept in the same category. A projection that wrote a whole row back while it handled such an event put the values it had read in force under the kept key. After the next rebuild, queries that name no basis no longer read them, though nobody had forgotten them, and they went when the kept key's retention ended. A rebuild brings them back.

What a projection makes of such a value while it handles that event is still restricted: see [what a restriction does not cover](https://docs.bounda.dev/reference/limitations/#restricted-rows).
