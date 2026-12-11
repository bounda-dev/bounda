---
"@bounda-dev/core": minor
---

The app, `rebuildReadModel` and the forget ledger's prune refuse, with `ConfigurationError`, more upcasters that throw once fields marked personal are `null`. The start tried each such field alone and all of them together, so an upcaster that read the fields of one category, or a set of fields a redaction can seal, as `reachable: name ? (phone ?? email).length > 0 : false` reads `phone` and `email` of `contact`, started, and every load, export and rebuild of those events failed once the category was forgotten or the fields redacted. The start now tries every set of them: `customer.ContactGiven: its upcaster from version 1 throws when "email", "phone" are null in an event stored in version 1`. Past eight in one event or state, it tries each alone, all of them, and those of every set of whole categories.

A process's state upcaster is tried, too, on the fields its state marked in code that ran on the store, as an event's already was: one that read `email.split("@")[1]` of a state whose `email` is no longer marked started, and every read of such a state failed once its person was forgotten. Make the upcaster read `null` there, as `email?.split("@")[1] ?? null` does.
