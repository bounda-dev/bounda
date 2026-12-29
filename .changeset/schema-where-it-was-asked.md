---
"@bounda-dev/postgresql": patch
---

**`postgresql({ schema })` keeps its tables in that schema on Neon too.** Neon ignores the way the adapter asked for it, so the tables went to `public`, and tenants told apart by `schema` shared them. The adapter now asks in a way Neon takes, checks where it landed before it reads or writes anything, and refuses to start with a `ConfigurationError` when a server or a connection pooler puts it in another schema.

If your app names a `schema` on Neon, its tables are in `public` today, and this version starts with new, empty ones in the schema you name. If only one tenant used them, move them there before you upgrade, or remove `schema` to stay in `public`. An app that names no `schema` and chooses one in the `url`, or in its role, may be refused as well: name that schema in `schema`, and it finds its tables.

Stop every instance before you change `schema`: it also names the lock that keeps the events in order, so two instances that disagree on it could make a read model miss one.
