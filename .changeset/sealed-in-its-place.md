---
"@bounda-dev/core": minor
---

**A sealed value opens only in the record and field it was sealed for, and only for a person that record names.** The encryption of each value of personal data now authenticates its place with it, in events, process states, scheduled commands, dead letters, subscribers' failures, remembered answers, snapshots and read models. An envelope that something other than the app copied, moved or altered in the database does not open: reading it throws `SealedElsewhereError`, code `SEALED_ELSEWHERE`, with the `record` and `field` that hold it. Such an event fails its own subscribers and nobody else's, and never keeps anyone from being forgotten.

What to change in an app:

1. Values sealed by an earlier version do not open. Start from a new database.
2. Hand-written SQL that selects a field marked `.personal()` selects the read model's `.person()` field too, or it is refused with `ConfigurationError`.
3. A projection whose `table.update` names another person in the `.person()` field writes every personal field the row holds a value in, or it is refused with `ConfigurationError`.
