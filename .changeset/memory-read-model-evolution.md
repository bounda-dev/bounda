---
"@bounda-dev/core": patch
---

`memory()` now opens a read model whose view changed as SQLite does. A removed field, a changed type, a moved primary key or a dropped `unique()` is refused with the `ConfigurationError` that asks for `bounda rebuild`, also after a rebuild, where it used to keep serving the table with the old fields. A new field is kept instead of dropped from every write, a field made `unique()` refuses to start while two rows share its value, and the change waits for the transactions under way on the table and logs `read model table evolved`.
