---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/sqlite": minor
---

The forget ledger is required for every app that declares personal data, and it is always strict.

- An app that marks a field `personal()` or `person()`, has a read model that projects `PersonalDataForgotten`, or declares a category in `app/personal-data.ts`, does not start without `runtime.personalData.forgetLedger`: `createApp`, and so `boot`, the CLI commands that start the app, the React Router host and a Durable Object, fail with a `ConfigurationError` that names what declares personal data. `formerForgetLedgers` alone is refused the same way. With the generated `.bounda/register.d.ts`, `defineConfig` makes it a type error too (`WithForgetLedger`, `AppDeclaresPersonalData`, `RegistryDeclaresPersonalData`). An app that declares none needs no ledger.
- `memory()`, and SQLite in memory, bring a forget ledger of their own in memory (`Adapter.ephemeralForgetLedger`), as they bring their keys, and their types say so (`BringsForgetLedger`), so `defineConfig` asks them for none. `createTestApp` keeps one in memory for every app over one adapter, so tests configure none.
- `runtime.personalData.forgetLedger.strict` is gone: a configuration that still names it fails with a `ConfigurationError` that says so. Every app with a ledger forgets, restricts, redacts and discloses nothing the ledger has not taken (`FORGET_LEDGER_UNAVAILABLE`), its start waits for the reconciliation however long it takes and fails when the ledger cannot be read (`FORGET_LEDGER_UNRECONCILED`), and a read that finds the database restored under it is refused until the ledger is reconciled with it (`RESTORE_UNRECONCILED`). `forgetLedger.timeout` now bounds each call to the ledger, never the start. The non-strict paths, which logged a forgetting the ledger did not take and committed it all the same, and reconciled behind a start that stopped waiting, are removed.
- `app.restored()` settles the restore it counts, reconciled and projected, before it resolves, and so do the worker's passes and a `web` instance's watch once the ledger is reconciled with it, read through, and the read models have delivered what that committed: the reads after them are served.
- A disclosure the ledger kept under a port's key from before a rename is recorded again under the key the port has now, so its recipient is not told twice.
- The error messages of `ForgetLedgerUnavailableError`, `ForgetLedgerUnreconciledError` and `RestoreUnreconciledError` no longer name `strict`.
