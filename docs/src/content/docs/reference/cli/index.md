---
title: Every command
description: The commands of the CLI, one line each, with a link to what each takes, prints and exits with.
---

`@bounda-dev/cli` installs the `bounda` command:

```bash
pnpm add -D @bounda-dev/cli
```

It brings a TypeScript 7.0 of its own, which only infers the state of aggregates without
`initialState`. Your project keeps the version it has, 5.9 or newer.

Run every command from the project root, with the app's environment. `bounda <command> --help`
prints its flags and `bounda --version` the version installed.
[Shared by every command](/reference/cli/shared/) says what `--root`, `--tenant`, `--actor` and
`--error-text` do, and what runs on Cloudflare.

## The project

| Command | What it does |
| --- | --- |
| [`bounda generate`](/reference/cli/generate/) | Write the registry and the types from `app/` |

## The background work

| Command | What it does |
| --- | --- |
| [`bounda status`](/reference/cli/operations/#bounda-status) | Print where the background work stands: tables, lag, failures, keys, retention |
| [`bounda rebuild <read-model>`](/reference/cli/operations/#bounda-rebuild) | Rebuild a read model from the whole stream, without taking it offline |
| [`bounda dead-letters list`](/reference/cli/operations/#bounda-dead-letters-list) | List the handler runs that gave up |
| [`bounda dead-letters retry <id>`](/reference/cli/operations/#bounda-dead-letters-retry) | Run one of them again |
| [`bounda dead-letters discard <id>`](/reference/cli/operations/#bounda-dead-letters-discard) | Settle one without running it |
| [`bounda reproduce <id>`](/reference/cli/operations/#bounda-reproduce) | Write a test that fails as one of them did, with the values marked personal replaced |

## The database

| Command | What it does |
| --- | --- |
| [`bounda migrate`](/reference/cli/database/#bounda-migrate) | Bring Bounda's tables to this release's version, before a deploy |
| [`bounda restore <copy>`](/reference/cli/database/#bounda-restore) | Put a copy of the SQLite file back, under a running app or not |
| [`bounda restored`](/reference/cli/database/#bounda-restored) | Say that the database was restored while the app was stopped |
| [`bounda rekey`](/reference/cli/database/#bounda-rekey) | Encrypt the database files still in the clear or under an earlier key |
| [`bounda samples capture`](/reference/cli/database/#bounda-samples-capture) | Write redacted samples of what the store holds, for a test |

## A person's data

| Command | What it does |
| --- | --- |
| [`bounda personal-data export <person>`](/reference/cli/person/#bounda-personal-data-export) | Write everything the store holds that names a person |
| [`bounda forget <person>`](/reference/cli/person/#bounda-forget) | Forget a person, or some categories of theirs |
| [`bounda redact <person>`](/reference/cli/person/#bounda-redact) | Seal for good the wrong values of their events |
| [`bounda restrict <person>`](/reference/cli/person/#bounda-restrict) | Keep their data and stop using it |
| [`bounda unrestrict <person>`](/reference/cli/person/#bounda-unrestrict) | Lift that restriction |
| [`bounda recipients <person>`](/reference/cli/declaration/#bounda-recipients) | Print who received their data |

## What the app declares

| Command | What it does |
| --- | --- |
| [`bounda personal-data inventory`](/reference/cli/declaration/#bounda-personal-data-inventory) | Print the record of processing activities |
| [`bounda personal-data changes`](/reference/cli/declaration/#bounda-personal-data-changes) | Print, or accept, a declaration that keeps data for less |
| [`bounda recipients`](/reference/cli/declaration/#bounda-recipients) | List who receives the personal data each port sends |

## A tenant

| Command | What it does |
| --- | --- |
| [`bounda freeze-tenant <tenant>`](/reference/cli/tenant/#bounda-freeze-tenant) | Refuse every write of a tenant |
| [`bounda unfreeze-tenant <tenant>`](/reference/cli/tenant/#bounda-unfreeze-tenant) | Take its writes again |
| [`bounda export-tenant <tenant>`](/reference/cli/tenant/#bounda-export-tenant) | Hand everything a tenant holds back to its controller |
| [`bounda check-tenant-export <file>`](/reference/cli/tenant/#bounda-check-tenant-export) | Check that the file of an export is whole |
| [`bounda forget-tenant <tenant>`](/reference/cli/tenant/#bounda-forget-tenant) | Destroy a tenant's key, so nothing personal of it opens again |

## A tenant's key

| Command | What it does |
| --- | --- |
| [`bounda tenant-key rotate`](/reference/cli/tenant-key/#bounda-tenant-key-rotate) | Put a new version of the tenant's key in force |
| [`bounda tenant-key retire`](/reference/cli/tenant-key/#bounda-tenant-key-retire) | Remove its older versions |
| [`bounda tenant-key rewrap-master`](/reference/cli/tenant-key/#bounda-tenant-key-rewrap-master) | Rewrap every tenant's key under a new master key |
| [`bounda tenant-key status`](/reference/cli/tenant-key/#bounda-tenant-key-status) | Say which keys a rotation or a move has left behind |
| [`bounda tenant-key remove-stale`](/reference/cli/tenant-key/#bounda-tenant-key-remove-stale) | Remove the copies a move left in another store |

## The forget ledger

| Command | What it does |
| --- | --- |
| [`bounda forgotten`](/reference/cli/forget-ledger/#bounda-forgotten) | List who was forgotten since a date or a position |
| [`bounda forget --from <file>`](/reference/cli/forget-ledger/#bounda-forget---from) | Forget again everyone on such a list |
| [`bounda forget-ledger prune`](/reference/cli/forget-ledger/#bounda-forget-ledger-prune) | Remove the entries older than `keepFor` |
| [`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded) | List the entries no app applies |
| [`bounda forget-ledger apply`](/reference/cli/forget-ledger/#bounda-forget-ledger-apply) | Apply the entries on such a list |

Most commands are also a function: see [The same from code](/reference/cli/in-code/).
