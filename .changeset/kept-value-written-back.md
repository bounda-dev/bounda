---
"@bounda-dev/core": patch
---

**What a forgetting kept stays restricted when a projection writes it back.** A projection that read a row and wrote it again, whole or in part, sealed the values an exemption kept past `forget(person)` under the person's key in force, so a query that named no basis read them from then on, and they outlived the retention they were kept for. Each value now goes under the key it was read under, also when it is copied to another row or category, or when something is made of it. What the event gives still goes under its own key, so the data of a person who is back reads as any other. A column changed from `.personal({ clear: true })` to sealed keeps what it held restricted too. Rows written back before this version stay as they were, read on no basis, and so does a copy made of them: rebuild the read model to restrict them.

Composing or transforming the event's value in a projection that read a kept one of the same category restricts the result, again at each event while it reads that result, until the kept key ends: [Written back by a projection](https://docs.bounda.dev/personal-data/read-models/#written-back-by-a-projection) says which values go where, and how to avoid it.
