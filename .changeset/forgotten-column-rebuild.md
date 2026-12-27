---
"@bounda-dev/core": patch
---

**A read model's column stays forgotten through a rebuild once the person is back.** A column can be marked in another category than the event's field it copies: an address the event keeps under `invoices`, by law, copied into a column marked `contact`. Forget the person and the column reads `null`; once they came back, a rebuild showed the old address again. The other way round, a value a forgetting had kept under restriction came back into queries that name no basis. A rebuild now writes each as the forgetting left it.

A forgotten value no longer leaves a blind index after a rebuild either: `where` on an `.index()` column still found it, and it held its place in a `.unique()` one.
