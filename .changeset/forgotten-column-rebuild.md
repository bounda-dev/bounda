---
"@bounda-dev/core": patch
---

**A read model's column stays forgotten through a rebuild once the person is back.** A column is sealed in the category the read model marks it in, which need not be the category of the event's field it copies: an address the event keeps under `invoices`, by law, copied into a column marked `contact`. Forgetting the person destroyed the `contact` key and the column read `null`, while the event still opened; once the person was active again and held a new `contact` key, a rebuild sealed the old event's value under it and the read model showed what the forgetting had removed. The other way round, a value a forgetting kept under restriction came back, after a rebuild, under the key in force and into queries that name no basis.

A projection now reads the forgettings of the persons it writes for, with their keys: once a forgetting recorded after the event has forgotten the column's category, the value is written under a key no one keeps, and once one has kept it, under the key that forgetting kept, whatever key the person has been given since. Nothing changes for a person never forgotten, nor for what an event gives after the forgetting.

A value written under a key no one keeps no longer gets a blind index either: a rebuild left the forgotten value findable by `where` on an `.index()` column, and holding its place in a `.unique()` one, whether the person was back or not.
