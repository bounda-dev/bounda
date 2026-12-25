# Threat model

What Bounda protects, from whom, and what it leaves to the app. Read this before you touch keys, personal data, the ledgers, logs and spans, a host or the release pipeline. It works both ways: a risk listed here is never traded for convenience, and one listed as out of scope needs no defence, so note it and go on.

Bounda is a library. It runs in someone else's app, on their database, and holds nobody's data itself. To report a vulnerability, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## What is protected

- The plain text of every field marked `personal`, and the keys that open it.
- A forgetting: once confirmed, no running app and no backup restored within the ledger's `keepFor` reads that person again, except what a legal basis keeps.
- The history: no event is lost, reordered or applied twice to a read model. The runtime rewrites one in place only to seal or erase personal values.
- What people install: the published packages and what `create-bounda` writes.

A forgetting and the history hold against crashes, races, mistakes and restores, not against someone who writes to the database, the tenant key store or the forget ledger around the app.

## From whom

| Someone who | May get | Must never get |
|---|---|---|
| holds a copy of the database: a dump, a replica, a support session | ids, unmarked fields, columns kept in the clear, which rows share a value in a column with a blind index, the error text of work that names nobody | a sealed value, without the tenant key store and the master key |
| also holds the tenant key store | the same | a sealed value, without the master key |
| took the database, the key store and the master key | what they took | what is written after the master key is rotated and the tenant resealed |
| can write to the database, without the keys: a leaked connection string, a copy altered before it is restored | to change what is in the clear and the history without anyone noticing, and so what the app does and whom it shows a record to; to put back an older version of a record, the key of someone forgotten included, which undoes the forgetting; to make a value read as forgotten | a sealed value opened in another record or field, or for a person that record does not name |
| can write to the tenant key store or the forget ledger, without the master key | to destroy data for good, by removing a tenant's key or by adding a forgetting nobody asked for; to undo a forgetting in a restored backup, by removing its entry or putting back a tenant's key | a sealed value |
| is a customer of another tenant | what the app allows in their own | anything of this one: each tenant has its own database, schema or Durable Object, and its own keys |
| reads logs, traces or metrics | ids, names, error classes and codes | personal data, or the text of an app's error, unless the app turns `errorText` on |
| restores a backup of the database, and not of the ledger, younger than the ledger's `keepFor` | the rows of that day | anyone forgotten since, not even in the first answer |
| calls a host over HTTP | what the app allows | the message of an unexpected error |
| maintains the app and makes a mistake | an error that says what to do | data destroyed because a retention was later shortened by a typo, or personal text stored because nobody said what it was |
| opens a pull request from a fork | a CI run with a read-only token | a secret, or a way to publish |
| publishes a malicious version of a dependency | to run wherever the repository is built, a release included, once the version is older than pnpm's release-age guard | to be installed the day it is published, unless someone excludes it from the guard |

A backup nobody restores stays readable to whoever also holds the keys, until the tenant's key is rotated and its old version retired. Whoever took the keys before that goes on reading it.

## Rules that follow

- **Fail closed.** An app that declares personal data does not start without its master key, tenant key store and forget ledger. A read whose access record cannot be kept fails.
- **Keys and ledger live apart from the data they protect.** A start refuses a key store or a ledger configured as the storage itself. It cannot see through a second name for the same database, so the docs say it.
- **A key at rest is wrapped, and one in use cannot be exported.** Raw bytes exist only at the edges: the master key read from its variable, a key handed to an app's own `KeyWrapper`, the one an encrypted libSQL file takes, and a personal key stored before tenant keys existed, until the rotation wraps it. Do not add an edge.
- **A sealed value is bound to its place.** Its encryption authenticates the record, the field and the person it was sealed for, so a copy put anywhere else does not open. A read model's value is bound to its row by the primary key. A new place that keeps sealed values joins `packages/core/src/kernel/personal-data/places.ts`.
- **No cryptography of our own.** Everything goes through WebCrypto: AES-256-GCM seals, AES-KW wraps, HMAC and HKDF derive. The one exception is an encrypted database file, which libSQL encrypts.
- **The text of an app's error is personal until proven otherwise.** Logs and spans carry its class and code. Where it is stored, it is sealed under the persons the work names, and in the clear only when it names nobody.
- **No host without authentication exposes an irreversible call.** That is why `createWorker` has no operator calls.
- **The pipeline holds no publishing token.** Packages go out through npm trusted publishing, and pull request previews through pkg.pr.new, never from a fork. pnpm's release-age guard is not relaxed to take a fresh dependency.
- **A claim has a test.** A new promise about personal data joins the model in `packages/core/src/kernel/personal-data/guarantees-model`, which random sequences try to break.

## Out of scope

- Authentication, authorisation, the network, the machines the app runs on, and the secrets where the master key is kept.
- Staying up under a flood of requests.
- Code running inside the app's process: it can use whatever the app can.
- Fields nobody marked or that are kept in the clear, and what a port stores on its own.
- Who may read the access log.
- The examples' shortcuts: the sign-in of `examples/onboarding` checks nothing, on purpose.

What the docs already list as a [limitation](https://docs.bounda.dev/reference/limitations/) is known, not a finding.
