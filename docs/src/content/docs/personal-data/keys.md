---
title: Where the keys live
description: Three levels of keys, each kept apart from the data it opens.
---

A key kept next to the data opens it for whoever reads the database: a dump, a backup, a replica,
a support session. So no key the database holds opens anything on its own.

## Three keys deep

Every key stands in a hierarchy, envelope encryption as a cloud KMS does it:

- the **master key**, which never enters the database nor the tenant key store: an environment
  variable, a Worker's secret, or a KMS;
- the **tenant's key**, one per tenant, wrapped under the master key and kept in a **tenant key
  store** apart from the tenant's database: another database, a keeper Durable Object, a vault;
- the **persons' keys**, one per person and category, and the **database's key**, which derives
  the [blind indexes](/personal-data/read-models/#sealed-at-rest) and seals what the runtime keeps of
  several persons at once (a snapshot's state, a remembered answer that names nobody), all
  wrapped under the
  tenant's key and kept in the database;
- on an engine that encrypts its database files, libSQL's, **each file's key**, random, wrapped
  under the tenant's key and kept with it in the tenant key store, so the file itself opens only
  through the hierarchy (see [Encrypted database files](#encrypted-database-files)).

A copy of the database opens nothing without the tenant key store and the master key; a copy of
the tenant key store opens nothing without the master key. Destroying a person's key forgets the
person, in every copy; destroying the tenant's key [forgets the tenant](/personal-data/forgetting-a-tenant/), in
every copy too, which is what makes a backup or a Durable Object's point-in-time restore safe to
keep after a tenant leaves. The fingerprint of every key stays that of the key, whatever it is
wrapped under, so rotating any level rewrites wrappings and nothing else.

Every app has a tenant, and every tenant has its key, a single-tenant app as much as one of many:
the tenant is `default` unless something names another (see [Tenants](#tenants)).

## A master key

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
});
```

`from` names the environment variable, never the key, and the app reads it from the host's
environment when it starts: `process.env` in Node, after `boot()` has loaded `.env`, and the
Worker's secrets in a Durable Object. It holds 32 random bytes in base64:

```sh
openssl rand -base64 32
```

A variable that is missing, or holds anything else, fails the start with a `ConfigurationError`
that names the variable, never its value. The keys are wrapped with AES-KW; each master key's id is
derived from it, so a wrong master key is told apart from the right one: reading a key it did not
wrap fails with a `ConfigurationError` saying under which id that key is. `location` declares where
the host whose environment holds the master key runs, `masterKey({ from, location: "eu" })`, and a
storage that declares a [location](/personal-data/transfers/) refuses a master key
declared anywhere else, or nowhere: whoever holds the key can open what it protects.

An app whose registry marks a field `personal` needs both `keyWrapper` and `tenantKeys`: without
either it does not start, and the `ConfigurationError` says what to set; nor without a
[forget ledger](/personal-data/forget-ledger/). The one exception is `memory()`, whose data goes with the
process: it brings a master key WebCrypto generates and that can never be exported, a tenant key
store and a forget ledger in memory, all gone with the process too. A test app over any adapter
gets the same (see [In tests](/personal-data/testing/)).

A project from `create-bounda` comes with both: a master key generated for it in `.env` on Node, or
in `.dev.vars` on Cloudflare, both left out of Git, and a tenant key store where each runtime keeps
one (`./keys/tenant-keys.db` with SQLite, a second PostgreSQL database in `TENANT_KEYS_URL`, the
keeper Durable Object on Cloudflare), and a [forget ledger](/personal-data/forget-ledger/) apart from the
database too. In production, set the variable the way the host keeps secrets. On Cloudflare that is
a secret of the Worker:

```sh
npx wrangler secret put BOUNDA_MASTER_KEY
```

Keep the master key and the tenant key store as you keep the database's backups, for as long as
they are kept: lost, either takes every person's data with it, as if each had been forgotten.
`bounda rebuild` reads the master key from `.env` like `boot()`; `rebuildReadModel` takes the
environment as `env`.

Every key exists in the app only as a WebCrypto key that can never be exported. WebCrypto
generates it, wraps it under the key above it and unwraps it straight into a key it seals and opens
with, so its raw bytes never reach JavaScript memory, where nothing could erase them: no string, no
buffer, on Node, in `workerd` or in a test app. The bytes read from the master key's variable are
zeroed once imported; the variable itself is the one copy the host keeps.

One key leaves WebCrypto, because its engine takes nothing else: an [encrypted database
file](#encrypted-database-files)'s key, which libSQL takes as text when it opens the file. The app
exports it at that moment alone, hands it straight to `@libsql/client` and keeps it in no variable,
log or error, zeroing the bytes it came from; libSQL holds it while the file is open, as any engine
that encrypts a file holds its key.

Unwrapped keys are kept in memory: the tenant's versions, and the persons' keys by fingerprint, up
to `UNWRAPPED_KEYS_KEPT` per app, each for `UNWRAPPED_KEY_TTL_MS` (five minutes) from the moment it
was unwrapped, so a command does not pay for unwrapping on every read, and the key of someone no
longer active does not stay usable in the process: keys past their time go at the next read of any
key, and a timer drops them when no key is read, without keeping a Node process alive. A Durable
Object arms no such timer, which would keep it from sleeping: there they go at the next read, or
with the object when the platform evicts it. A forgotten person's key goes once the forget commits,
and the keys the rotation unwraps are not kept. The person's row is still read first every time: a
person forgotten on another instance is forgotten here at once.

## The tenant key store

`runtime.personalData.tenantKeys` takes an adapter pointed at another database than the storage's,
which creates its table there (`bounda_tenant_keys`), or a store of your own from
`defineTenantKeyStore`; on Cloudflare, `durableObjectTenantKeys({ storage })` keeps each tenant's
record in a keeper Durable Object of its own, in the app's jurisdiction, and `kvTenantKeys({ binding
})` in a KV namespace, for an app that names none (see [Cloudflare](/adapters/cloudflare/keys/#tenant-keys)). One store serves any number of
tenants, one record each, and an adapter that points at the storage's own database is refused at
the start: every copy of the database would carry the key that unlocks it. The start compares
configurations, so it does not notice the same database under another host name or path: check that
yourself.

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL }) },
    },
  },
});
```

Put it where the database's backups are not: another database whose backups are kept apart, or
apart for less time, another server, a managed KV or secret store. A store whose backups you keep
as long as the database's is still a second thing an attacker must get, but a tenant's forgetting
then reaches its copies only through the master key, which is in every one of them.

A tenant's record holds every version of its key, each wrapped under the master key with the
master key's id and the version's fingerprint, the random id of the database the key belongs to,
and, once the tenant is forgotten, when and under which event. While the tenant is
[frozen](/personal-data/freezing-a-tenant/) it also holds since when, and the declarations of recipients the
starts meanwhile could not write to the database: a store of your own keeps the record whole, every
field as it was put. A store written by several
instances compares the record's revision and writes it in one step, so two instances never put two
first versions in force; `defineTenantKeyStore` documents what a store of your own must do: get
and put a tenant's record, remove it while it is still at the revision read, and list its tenants
in pages, from a cursor, which a rotation of the master key goes through. A store that cannot
compare and set says `oneWriterPerTenant: true`, as KV's does, and nothing but each tenant's own
writer then rewraps or removes a record there.

The database keeps its half of the binding in `bounda_tenancy`: the tenant it belongs to, the same
random id and when it was bound. An app that serves another tenant than the database's is refused,
and so is a database whose tenant's record belongs to another database, as two databases given the
same tenant name would be: give each database its own tenant, or its own store. A database that
lost its tenant's record while keeping keys wrapped under it is refused too, since starting afresh
would leave those keys unopenable; point `tenantKeys` at the store that holds it.

## Tenants

A tenant is a database with its own key: its events, read models and persons, nothing shared with
another tenant's. Which tenant an app serves depends on the host:

- In a **Durable Object**, the object is the tenant: its name, as `idFromName` gave it, or its id
  when it has none. Every tenant's key lives in one store, under that name.
- In **Node**, `boot({ tenant })`, `BOUNDA_TENANT`, or `--tenant` on the CLI names it; without any,
  the app serves `default` (`DEFAULT_TENANT`), the same tenant as one that names `default`: every
  store, the forget ledger and the tenant key store included, keeps it under that name, so
  `bounda export-tenant default` or `bounda forget-tenant default` reaches what the app wrote
  without a name, and its ports and the access log receive `default` as its tenant either way. An
  empty name is refused. A project that serves several from one deployment exports its configuration as a
  function of the tenant, so each gets its own database:

  ```ts
  export default defineConfig(({ tenant }) => ({
    storage: postgresql({ url: process.env.DATABASE_URL, schema: `tenant_${tenant}` }),
    runtime: {
      personalData: {
        keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
        tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL }),
        forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL }) },
      },
    },
  }));
  ```

  `boot()` and the CLI call it with the tenant they serve, and so does a host that boots an app for each
  ([tenants](/guides/deployment/#tenants)). `configForTenant` gives the configuration of one
  tenant, for code of your own.

### A database serves one tenant

A database keeps the name of its tenant, whether the project declares personal data or not, and an app
of any other tenant refuses to start on it:

```
This database belongs to tenant acme, and the app serves globex: give globex its own database, as a bounda.config.ts that is a function of the tenant does, or name acme as the app's tenant, in BOUNDA_TENANT or --tenant
```

- **It belongs to the first tenant an app names.** With keys configured, or with a configuration that
  is a function of the tenant, an app that names none serves `default`, and the database is
  `default`'s.
- **An app with one configuration and no keys that names no tenant leaves the database to nobody.** The
  first tenant named later takes it over with what it holds, so a project that starts with one tenant
  can take in more.
- **A tenant whose name changes is another tenant**: its database is refused. Keep the name the tenant
  started with, as an id rather than what its people call it.
- **Two tenants that shared a database before Bounda kept its tenant** stay mixed: the first to start
  has it, and the other is refused.
- **A Durable Object is one tenant's by what it is**, so without keys it keeps no name.
- **It is the database of the events that is checked.** A read model with a
  [database of its own](/reference/configuration/) is not: make that one a function of the tenant too.

`boot({ tenant })` refuses to start when `bounda.config.ts` is no function of the tenant, before it
opens anything: every tenant it is called with would get the same database. An app of a single tenant
names it in `BOUNDA_TENANT`. A `config` given to `boot` itself is taken as that tenant's.

## In the database

Each adapter keeps the persons' keys in a table next to the events, `bounda_personal_keys`: the memory
adapter in memory, SQLite and the Durable Object in their database, PostgreSQL in its schema. There is
at most one key in force per person and category, and its row has the person, the category, the key,
the id of the version of the tenant's key it is wrapped under, its fingerprint, the person's last
activity and, for one an exemption kept past a forgetting, since when.

A key is created when the first event with a personal field of that person in its category is
stored, by the transaction that stores it, and deleted by `forget`. Its **fingerprint** names it
without revealing anything of it: the key's AES-GCM tag of nothing, under a nonce no value is ever
sealed under. The runtime computes it from the key itself, so it checks every key it reads against
it, even one it can never export.

Whether a person's processing is restricted, and since when, lives apart, in `bounda_persons`, since
a person without a key is restricted all the same. So does, with a retention, when they were last
active and last forgotten as a whole.

Encryption is AES-256-GCM through WebCrypto, with a nonce per value, on Node and in `workerd` alike.
What the store holds for a personal field is an envelope: the ciphertext, the person's id, the
category unless it is the default one, and the key's fingerprint. The
[global stream](/guides/reading-the-stream/) shows it as it is. A value sealed under a key the person
no longer has, because they were forgotten and registered again, reads as `null` next to what their
new key opens.

What is read is opened by that shape, whatever the schema marks, so an event or a delayed command
whose handler or caller writes an envelope itself, in any field and at any depth, is refused with a
`ValidationError`: it could only read back as `null`, or not at all.

### A value opens only where it was sealed

Whoever can write to the database, and holds none of its keys, could copy the envelope of someone
else's email into a record of their own and wait for the app to show it to them. It does not open
there. Each value is sealed for one place, which the encryption authenticates with it:

| Held in | The value opens only in |
| --- | --- |
| An event, or the state of a process | That event, of that stream and type, in that field |
| A scheduled command, or the dead letter it left | That command, in that field |
| The text of a dead letter's error, or of a subscriber's last failure | That letter or failure |
| A remembered answer, a snapshot | That answer, or that version of that stream |
| A read model | That row of that read model, by its primary key, in that field |

And in each it opens only for a person the record names, in the category it was sealed in. Changing
whom a record names opens nothing either.

What does not open where it is throws [`SealedElsewhereError`](/reference/errors/#sealed_elsewhere),
which names the record. The place takes no room in the envelope: the app knows where it reads each
value from. It holds names as the database keeps them, so every value still opens after an aggregate,
an event or a process is [renamed](/guides/renaming-events/).

It protects what is sealed, and nothing else. See [what someone who writes to the database can still
change](/reference/limitations/#a-database-someone-else-writes-to).

## Encrypted database files

In an app with a key wrapper and a tenant key store, `sqlite({ path })` encrypts its file under a
key of the tenant's own: a random key per file, wrapped under the tenant's key and kept in the
tenant's record. The file, its write-ahead log and every copy of them open only through the master
key and the tenant key store, so once the tenant is [forgotten](/personal-data/forgetting-a-tenant/) none of them
opens, its read models' columns [in the clear](/personal-data/read-models/#in-the-clear) included. `encrypt: false` keeps a
file in the clear; a libSQL server, such as Turso, encrypts by its own means and is left as it is.

The record keeps each file's key under the path the adapter is given, so keep the path as it is. A
file in the clear, or under an earlier key, is encrypted under the key in force, in place, when the
app starts with the file to itself. While another connection has it open, another process's or one
this process closed and libSQL has not let go of yet, it opens as it is and the app logs that it
left it so; from then on the worker tries again through the app's own connection every
`FILE_ENCRYPTION_RETRY_MS` (a minute), logs a warning each time it finds the file still held, and
encrypts it as soon as no other connection has it open, as the next start does. Until then
`app.status().files` and `bounda status` say which file is still `"clear"` or under an `"earlier"`
key, `bounda rekey` encrypts it once the other processes have let go, exiting with `2` while one
still holds it, and `forgetTenant` refuses while a file is in the clear, since forgetting would
leave it readable. A start that stops halfway leaves `<file>.bounda-encrypting` beside the file,
naming the key it was encrypting from: leave it, and the next start opens the file under that key,
which rolls back what was half written, and finishes. A copy restored under another path opens under
the key of the file it copies, and is encrypted under its own. A file in the clear that another
tenant's database is bound to is left as it is, and the start fails; so does a new file whose
tenant's record keeps another database's keys alone. An app bundled without libSQL's native module
in reach still encrypts its files, with the caveats [In a bundle](/adapters/sqlite/#in-a-bundle)
names.

[Rotating the tenant's key](/personal-data/rotating-keys/#rotating-the-tenants-key) gives each file a new key too: the app that
rotates moves the file under it as soon as no other connection holds the file, and the others
within `FILE_ENCRYPTION_RETRY_MS` or at their next start. Retiring the older versions destroys a
file's earlier keys only once the file is recorded under its new one, never before: a backup taken
earlier opens no more from then on.

Only what holds the keys opens such a file: the app; `bounda migrate`, `bounda forgotten` and
`bounda rebuild`, which read the master key from the environment as the app does; and a script of
yours through `withEncryptedFiles` from `@bounda-dev/core`, which runs on the configuration with
every file opened under the tenant's keys. A backup tool copies the file, and its `-wal`, as they
are.

## A KMS or a vault

`masterKey` keeps the master key in the app's environment. A KMS, Vault's transit engine or an HSM
keeps it out of the app altogether: give `keyWrapper` an implementation of `KeyWrapper` through
`defineKeyWrapper`, which receives the host's environment when the app starts. With AWS KMS:

```ts
import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { defineConfig, defineKeyWrapper } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

const kms = defineKeyWrapper(({ env }) => {
  const keyId = env.BOUNDA_KMS_KEY_ID;
  if (keyId === undefined) throw new Error("Set BOUNDA_KMS_KEY_ID to the KMS key's ARN");
  const client = new KMSClient({});
  return {
    kid: keyId,
    wrap: async (key) => {
      const { CiphertextBlob } = await client.send(
        new EncryptCommand({ KeyId: keyId, Plaintext: key }),
      );
      if (CiphertextBlob === undefined) throw new Error("KMS returned no ciphertext");
      return CiphertextBlob;
    },
    unwrap: async ({ kid, wrapped }) => {
      const { Plaintext } = await client.send(
        new DecryptCommand({ KeyId: kid, CiphertextBlob: wrapped }),
      );
      if (Plaintext === undefined) throw new Error("KMS returned no plaintext");
      return Plaintext;
    },
  };
}, { location: "eu" });

export default defineConfig({
  storage: sqlite({ path: "./data/app.db", location: "eu" }),
  runtime: {
    personalData: {
      keyWrapper: kms,
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db", location: "eu" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db", location: "eu" }) },
    },
  },
});
```

`location` declares where the KMS keeps the key, the region of its ARN: one outside the storage's
location is refused without the `safeguard` its country takes, since encryption protects the data from
a transfer only while the key stays where the data is (see [where data is
kept](/personal-data/transfers/#in-another-jurisdiction)).

`kid` is stored next to every version of the tenant's key the wrapper wraps; `unwrap` receives it
back, with what `wrap` returned. A KMS needs the key's raw bytes, so the tenant's key exists as bytes
while `wrap` and `unwrap` run, and only then: the runtime zeroes the array it gives `wrap` once it
settles, and imports what `unwrap` resolves as a key that can never be exported and zeroes that
array at once. So resolve a `Uint8Array` of your own, as the SDK hands it, and keep no copy of
either. The persons' keys never reach the KMS: the tenant's key wraps them inside WebCrypto. The
runtime checks the key `unwrap` answers against its fingerprint, so a wrapper that answers with
another key fails loudly instead of sealing data under it. KMS rotates a key's material itself and
keeps decrypting under the old one with the same ARN, so `kid` does not change; moving to another
KMS key is a [rotation](/personal-data/rotating-keys/), with the old ARN in `previous`. Each instance asks KMS once for each
version of its tenant's key, and once more every five minutes while it runs.

A wrapper that fails, because KMS is unreachable, fails the command that needed the tenant's key,
which the caller or the reaction's retry sees; the person's data is not touched.
