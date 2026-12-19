---
title: Rotating and moving keys
description: Change a master key, a tenant's key or the store that holds it, and recover when one leaks.
---

A rotation rewrites how the keys under it are wrapped, never those keys nor the data they seal, so it
is a change of configuration or one command. Only the reseal after a
[full compromise](#recovering-from-a-full-compromise) replaces everything.

## Rotating the master key

Generate a new key, give it the variable the configuration reads, and move the old one to
`previous`:

```ts
keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", previous: ["BOUNDA_MASTER_KEY_OLD"] }),
```

The master key wraps the tenant's key alone, so a rotation rewrites one record per tenant and
nothing in any database. Each running app rewraps its own tenant's record on the worker's next
pass, and `status` shows how many versions are left. A tenant whose app does not run, a Durable
Object that sleeps or a tenant no process serves, is reached from the tenant key store itself:

- In Node, `bounda tenant-key rewrap-master` rewraps every tenant every tenant key store the
  configuration names holds, their apps running or not, over each record's revision, so it runs
  safely beside the apps. A configuration that is a function of the tenant may give tenants
  stores of their own: it reaches every store as
  [`forget-ledger prune --all-tenants`](/personal-data/ledger-upkeep/#keeping-the-ledger-short) does, through the tenants each
  store lists and those the `tenants` export of `bounda.config.ts` names, which a configuration
  that gives each tenant a store nothing else lists must export, and rewraps each key under its
  tenant's own key wrapper. It exits with `2` while any tenant's key could not be rewrapped or any
  tenant's stores could not be listed, naming each; `rewrapTenantKeys({ config: projectConfig,
  env, tenants: await tenants() })` from `@bounda-dev/core`, with `projectConfig` and `tenants`
  from `loadProject`, does the same in code, and `listTenantsUnderPreviousMaster` names those left
  in the one store a tenant's configuration names.
- On Cloudflare each tenant's record is written by its own object alone, which KV needs: the
  `scheduled` of `createWorker` wakes every object still under a previous master key, which
  rewraps its own (see [Cloudflare](/adapters/cloudflare/keys/#rotating-the-master-key)).

`bounda tenant-key status` follows a rotation in Node across the same stores, writing nothing: it
names the tenants whose key, in any store, is still under a previous master key of their own
configuration's, so it watches a rotation before `rewrap-master` runs and after, and exits with `2`
while a tenant's stores could not be listed or its record read, since a store not read may hold
keys under a previous master key. `inspectTenantKeys` returns the same in code.

Each app logs once its own tenant's key is rewrapped:

```
this tenant's key is wrapped under the master key in force; remove the previous ones once bounda tenant-key rewrap-master, or the Worker's schedule, finds no tenant left under them
```

Whether another tenant is left is the store's to say: `bounda tenant-key rewrap-master` exits with
`0` only once none is, and on Cloudflare the schedule logs `bounda worker found no tenant left
under a previous master key`. Then remove the old variable and
`previous`. A tenant left under a key the wrapper no longer knows fails to start, saying which,
until the variable is given back.

Destroying the old master key once the backups of the tenant key store taken before the rotation
have expired is what makes those copies unreadable as a whole.

## Rotating the tenant's key

`rotateTenantKey()`, or `bounda tenant-key rotate`, puts a new version of the tenant's key in
force. New keys are wrapped under it at once; the worker rewraps every person's key and the
database's key under it in batches, on every pass, one instance at a time under a lease, and logs
once none is left under an older version:

```
no key is wrapped under an older version of the tenant's key any more; retire them
```

Then `retireTenantKeys()`, or `bounda tenant-key retire`, removes the older versions from the
record: a backup of the database whose keys are wrapped under them opens nothing personal any
more. It refuses while a key is still wrapped under one, and until twice `UNWRAPPED_KEY_TTL_MS`
after the version in force was created, since an instance that read the record before the rotation
wraps under the older version until it reads it again.

## Moving a tenant's key to another store

A configuration may move a tenant to another tenant key store: name the new store as `tenantKeys`
and the one it left in `formerTenantKeys`. The tenant's record follows when its app starts: while
the store in force holds no record of the tenant, the start reads the former stores and moves the
record there, whole, before anything reads the store in force, which would otherwise make the
tenant a new key and leave the old one, in the store it left, the only key of its data. Copying the
record there by hand first, with its revision's record as it is, does the same. Either way the
record in the store it moved from is left behind, and nothing in the app reads it again, but it
still holds the tenant's key, wrapped under the master key: a stale copy. It outlives a
[forgetting](/personal-data/forgetting-a-tenant/) unless something reaches it, and it keeps a version
[retired](#rotating-the-tenants-key) since, so data meant to open no more opens with it.

Name the store the tenant left in `formerTenantKeys`, beside the one in force:

```ts
// bounda.config.ts
runtime: {
  personalData: {
    keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
    tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
    formerTenantKeys: [sqlite({ path: "./keys/tenant-keys.db" })],
  },
},
```

Nothing records which store a tenant was in before: a record holds the key, not where it was
kept, and a store is reached only through the code and environment that build it. So a store no
configuration names, as `tenantKeys` or among `formerTenantKeys`, is never read. An app opens the
former stores only when it starts while the store in force holds no record of its tenant; the
[record of processing](/personal-data/processing-record/) lists each, as `former-tenant-keys`,
since it holds keys until they are removed. Keep it there until `bounda tenant-key status` finds no
copy in it.

What moves is the tenant's whole record, its forgetting, its retired keys and the recipients a
freeze holds included. A copy holding the tenant's forgetting moves first, since no copy taken
before it may undo it; else one holding every version and file key the other copies hold, or
retired it, after which they go as copies of the same key. Copies holding keys none of the others
holds move none, nor does anything move while a store the walk reaches cannot be read, since it
may hold the forgetting: the start is refused then with a `ConfigurationError` whose `cause` says
why, rather than making the tenant a key anew. List among `formerTenantKeys` only the store whose
copy belongs to the tenant's database until that copy has moved, then the others again. A tool that
opens the database's [encrypted files](/personal-data/keys/#encrypted-database-files) without starting the app, as
`bounda migrate` does, refuses to make the record anew while a former store holds it. A record that
moved belongs to its database as before: a database that is not its own refuses it, as it refuses
any other database's record.

`bounda tenant-key status` reads every tenant key store the configuration can name, former ones
included, as [`rewrap-master`](#rotating-the-master-key) reaches them, writing nothing, and names
each copy of a tenant's record in a store its configuration does not name as `tenantKeys`, with
what the named store holds of it: the same key, the tenant's forgetting, not all of the copy's
versions and file keys, or no record at all, which exits with `2`; `--json` prints the same as
JSON. `bounda tenant-key remove-stale` moves each tenant's only record and removes the copies,
every tenant's or those it names:

```bash
bounda tenant-key status
bounda tenant-key remove-stale
```

A copy goes only once the named store holds every version and file key it holds, or retired it,
or holds the tenant's forgetting. `retireTenantKeys()` records each version it retires, by id and
check value, and each file key, in the tenant's record, so a copy taken before still goes: what
was encrypted under those keys opens with nothing else, and the tenant keeps nothing that needs
them. One holding keys the named store neither holds nor retired, another lineage of keys under the
same ids or versions written to the store left after the move, stays unless `--despite-lost-keys`
says what was encrypted under them, a backup or the database the copy belonged to, may open no
more. The only record of a tenant never goes: it moves into the store the tenant's configuration
names first, on the terms a start moves it, and goes from the store it was in once it is there,
whatever the options say. A store in force each tenant's own writer alone writes, as KV is, takes
it from the tenant's own app alone.

A copy holding the tenant's forgetting while the named store holds a live record of it means the
tenant was forgotten and later made anew: a start that found no record in the store in force made
it a new key, as starts did before they moved a former store's record. The copy is the only trace
of that forgetting among the stores, so it is neither removed as a copy of the same key nor moved over the live record: `status`
names it, exiting with `2`, and every removal leaves it, `despiteLostKeys` included. Deciding is
yours. A tenant not meant to live again is forgotten again, `bounda forget-tenant`, after which its
copy goes as any forgotten tenant's; for one meant to live again, `--despite-forgetting`
(`despiteForgetting`) removes the copy, its record in the access log saying so, and so does the
tenant's own app, `app.removeKeyCopies({ despiteForgetting: true })`, the way to it from a store
only the tenant's own writer writes, as KV is.

Each store is read once, told apart by the `storeId` it gives: an adapter's gives one from its kind
and options, a KV store from its binding and prefix, a keeper from its binding and jurisdiction,
and a store of your own that a configuration defines anew for each tenant should give one, such
as the name of its database, never a secret. Without it, each definition is a store of its own:
`status` counts it once per definition, and before it removes a copy, `remove-stale` writes it
again and reads the named record, which moves with it exactly when they are one store, and refuses
then, the tenant's own record untouched. It does so for every removal, since two stores told apart
by their `storeId` may still be one database reached two ways.

A store each tenant's own writer alone writes, as KV is, is never written from outside: the
tenant's own app is that writer. `app.removeKeyCopies()` removes the copies of its own tenant's key
on the same terms, from any store, KV included: given the project, as `boot()` creates the app, it
reaches every store the project's configurations name; without it, the stores its own
configuration names, `formerTenantKeys` included, as a Durable Object's does, which `createWorker`'s
`scheduled` calls for every tenant a former store holds (see
[Cloudflare](/adapters/cloudflare/keys/#moving-tenant-keys)). `remove-stale` exits with `2` while a copy
is left or a store could not be listed, naming each. `inspectTenantKeys` and
`removeStaleTenantKeys` from `@bounda-dev/core` do the same in code, with `projectConfig` and
`tenants` from `loadProject`, as `rewrapTenantKeys` takes them.

## Recovering from a full compromise

Rotating a level rewrites how the keys below it are wrapped, never the keys themselves. Whoever
took the database, the tenant key store and the master key at once holds every person's key and
the database's key unwrapped, and opens with them what any later copy of the database holds. A
reseal replaces them all:

1. [Rotate the master key](#rotating-the-master-key) until no tenant is left under the previous
   one, then remove it.
2. On each tenant, `rotateTenantKey({ reseal: true })`, or `bounda tenant-key rotate --reseal`.
3. Once the reseal has destroyed the old keys, `retireTenantKeys()`, or `bounda tenant-key
   retire`.

The reseal puts a new version of the tenant's key in force and replaces the database's key, keeping
the old one as the previous. The worker replaces each person's key, in force or kept under a legal
obligation, by a new one under the new version, and keeps the old one superseded in
`bounda_superseded_keys` while values are still sealed under it: a read opens them as before, and
the person's new key is the one that seals from then on. Once every key is replaced and
`RESEAL_SWITCH_MS` has passed, twice the key cache's time, every instance seals and indexes under the
new keys, and the worker walks each store a batch at a time, sealing again under the new keys what
it holds of persons: the events and the state of processes, stored and scheduled commands, a
redaction's kept values, dead letters and the text of their errors, layered under several persons as
it is, each subscriber's last failure, and remembered answers, layered or sealed under the
database's key. The snapshots go, and every read model that holds personal data is rebuilt, its
values sealed and its blind indexes computed under the new keys: a rebuild that started earlier
counts for nothing, even one that ended with no event since, and one paused then starts over. Last,
in one transaction, it reads again every scheduled command and dead letter, the stores the runtime
copies sealed values into, and destroys the old keys, keeping only their fingerprints, so a [restored
copy](/guides/after-a-restore/#what-is-guaranteed) still forgets whoever a forgetting since named. The
database's previous key goes once the last answer filed under it expires,
`idempotencyKeyLifetimeMs` at most, so a command sent again with its key still finds its answer.

It runs with the app live, a step at a time under a lease, each step resumed where it stood after a
crash or a restart. A value sealed under a key no store keeps any more, of a person forgotten or a
value redacted, is sealed again as `null` under a key no one keeps, so the leaked key no longer
opens it in any later copy. A forgetting, a redaction or a restriction that commits meanwhile is
never undone: each batch is written in a transaction that reads what it rewrites, one at a time with
theirs. `status().keyRotation.reseal`, and `bounda status`, say the step under way: `replacing`,
`events`, `scheduled`, `letters`, `failures`, `answers`, `snapshots`, `read-models`, `sealing`,
`expiring`, then `complete`. Another reseal is refused until it is complete, and a plain rotation
and `retireTenantKeys` until the old keys are destroyed.

What the keys taken still open is what was taken, and any copy made before the reseal: a backup
holds the old keys, wrapped under the versions of the tenant's key retired at the end. Retiring them
leaves such a backup unreadable to anyone without the leaked keys, as for [old backups](/personal-data/restores/#old-backups);
keep them only as long as you need to restore one, and reseal again after restoring it, since the
copy brings the old keys back.

## Upgrading from a version before tenant keys

A database written by a version of Bounda that wrapped the persons' keys under the master key, or
kept them as they were, opens as it is: the first start creates the tenant's key and binds the
database, and the worker rewraps every key under the tenant's, as a tenant key rotation does,
reading each raw key once, the only time a key's bytes reach JavaScript. The database's key of such
a version is replaced by one wrapped under the tenant's key, and the blind indexes are computed
again under it. The migration deletes the snapshots, whose states were kept in the clear, and the
answers remembered for rejections, whose messages may quote what a caller sent: the streams fold
from their events, and a command sent again after the upgrade runs again.
