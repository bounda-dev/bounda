---
"@bounda-dev/core": minor
---

A field marked `personal`, `person` or `notPersonal` keeps its mark through the methods whose type returns the schema they refine: `.describe()`, `.meta()`, `.refine()`, `.superRefine()`, `.check()`, `.min()`, `.email()`, `.trim()` and the like. Zod returns a copy of the schema from each, and the runtime lost the mark on it while the types kept it. Such a field was stored in the clear, left out of its person's export and out of `forget`'s reach; one of text kept the app from starting (`can hold text`) though `.bounda/types.ts` compiled; and a `person()` field so refined did not name the person, so the aggregate's id did. The runtime now reads the mark the types read, and the backfill seals what such a field stored in the clear, as it does for a field marked later.

With the mark read, the app refuses to start, with `ConfigurationError`, on what it refuses for any mark: a schema so refined given a second mark (`notPersonal(personal(z.string()).describe("…"))`), a second field marked `person()` in a payload, and a refined mark inside a field, which `.bounda/types.ts` already failed to compile on. Methods typed to return another schema, such as `.extend()`, `.pick()` or `.strict()` on `notPersonal(z.object(…))`, drop the mark in both.
