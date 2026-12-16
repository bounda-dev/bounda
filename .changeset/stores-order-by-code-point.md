---
"@bounda-dev/core": patch
---

Every store now orders the text of personal keys, restrictions, recipients, idempotency records and subscriber failures by code point, as SQLite does, so an app tested in memory lists them as it does on a database. On PostgreSQL, a person's keys, the categories, the keys due, kept or wrapped under a master key version, a person's restrictions, the declared ports, disclosures, the recipients' summary and the persons of a port followed the database's collation; the memory stores ordered by UTF-16 code unit, which differs from code point for characters outside the Basic Multilingual Plane. Paging through the persons of a port renamed in a pending declaration no longer skips a person whose id holds such a character.
