---
"@bounda-dev/core": minor
---

An upcaster takes a second argument, `UpcastContext`: the `aggregateId` of the stored event, its `timestamp` and its `version`, the position in its stream (not its schema version). `UpcastsCheck` types an upcaster chain link by link: each upcaster must accept what the one before returns and the last must return the current payload. A first upcaster may take no parameter, a later one may not. `createTestApp` takes `events`, `SeededEvent`s from `@bounda-dev/core/testing` written to the store before boot, below upcasting and personal data, to test upcasters against history as an older version stored it: they get the ids `seed-1`, `seed-2`, and so on, stream versions that follow what the adapter holds, `schemaVersion` 1 and the test clock's start as defaults, personal fields as given (unsealed), and a `schemaVersion` above the one the code reads refuses to boot.
