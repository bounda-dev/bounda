---
"@bounda-dev/core": patch
---

**Correcting a value that is a JSON document kept as text now reaches the copies another value holds.** A field holds a passport as `'{"number":"J7654321","issued":"Spain"}'`, and a scheduled command or a read model that projects none of the redacted events keeps that text inside a list or another document. `app.redact` left those copies as they were, with the old number in them. Now it cancels the command and writes `null` over the read model's field, as it does with any other text. A value that only shares a word with the document, such as the country, stays.

`expectRedacted`, `expectForgotten`, `expectTenantForgotten` and `expectRestricted` missed those copies too, and also one that was the whole of a field, so **a test of yours may now fail where such a copy is left**. The error says where it is.
