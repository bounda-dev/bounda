---
"@bounda-dev/core": minor
---

**A sealed value opens only in the record and field it was sealed for, and only for a person that record names.** The encryption of each value of personal data now authenticates its place with it, in events, process states, scheduled commands, dead letters, subscribers' failures, remembered answers, snapshots and read models. An envelope that something other than the app copied, moved or altered in the database does not open: reading it throws `SealedElsewhereError`, code `SEALED_ELSEWHERE`, with the `record` and `field` that hold it. Such an event fails its own subscribers and nobody else's, and never keeps anyone from being forgotten.

What to change in an app:

1. Values sealed by 0.7 or earlier do not open. Start from a new database, with a new tenant key store. On the old one the app still starts, and each read of such a value throws `SealedElsewhereError`; the records without one read as before.
2. Hand-written SQL that selects a field marked `.personal()` selects the read model's primary key and `.person()` field too, and each sealed field under its own name, or it is refused with `ConfigurationError`. Rename or combine sealed fields in code, once read.
3. A projection whose `table.update` changes the primary key, or names another person in the `.person()` field, writes every personal field the row holds a value in, or it is refused with `ConfigurationError`.
4. A projection that writes through `client.raw` copies no envelope from one row or column to another: read the value through `table` and write it there.
5. An event or a delayed command that carries an envelope inside another value is refused with `ValidationError`, as one that carries it in a field of its own already was.

The envelope also lists, in `before`, a new optional field of `PersonalEnvelope`, every other category the value was sealed in, authenticated with the rest.
