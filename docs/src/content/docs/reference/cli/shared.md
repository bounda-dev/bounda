---
title: Shared by every command
description: The flags, the output and the exit codes the commands have in common, and which of them run on Cloudflare.
---

## Project flags

Every command that loads the project takes these, unless its entry lists fewer:

| Flag | Default | What it does |
| --- | --- | --- |
| `--root <dir>` | current directory | The project root, where the configuration and `.bounda/` are |
| `--config <file>` | `bounda.config.ts` | The configuration module, under the root |
| `--registry <file>` | `.bounda/registry.ts` | The generated registry module, under the root |
| `--tenant <name>` | `BOUNDA_TENANT`, then `default` | [Which tenant](#which-tenant) the app serves |
| `--error-text` | off | Print and log the [text of errors](#error-text) |

The commands that act, or that read personal data, also take [`--actor <id>`](#who-runs-a-command).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | The command line is wrong: an unknown flag, a missing argument, a value it cannot read |
| `2` | The project could not be loaded, or the command was refused or failed |

Two commands give `1` a second meaning: [`bounda generate`](/reference/cli/generate/), for a layout
that breaks a convention, and
[`bounda personal-data inventory`](/reference/cli/declaration/#bounda-personal-data-inventory), for a
record with findings.

## Output

Standard output carries the result and nothing else, so it pipes into another program as it is:

```bash
bounda dead-letters list --json | jq '.[].id'
```

Everything else goes to standard error: the app's log lines, through Bounda's logger or straight to
the console, the [access log](/personal-data/access-log/) records, warnings, progress and errors.
The app's logger writes one line each, `[bounda] <level> <message> <fields as JSON>`, at `info` and
above.

## Error text

The message of an error a handler throws may quote personal data, and standard error often ends up
in a log. So a command that fails on one prints its class and its code, and leaves the message out:

```
error: ValidationError (VALIDATION_FAILED); its message may quote personal data: run again with --error-text to print it
```

The app's log lines leave the text out too, as
[`runtime.telemetry.errorText`](/reference/observability/#error-text) says by default. To change it:

| What you set | What it does |
| --- | --- |
| `--error-text` | Prints the message and logs the text of errors, for this run |
| `BOUNDA_ERROR_TEXT=include`, in the environment or in `.env` | The same, without the flag |
| `errorText: "include"`, in the configuration | The same, for the app and for every command |
| `BOUNDA_ERROR_TEXT=omit` | Keeps the text out, whatever the configuration says. `--error-text` still wins |

Errors that come before any handler runs, or whose message Bounda writes from names and ids alone, are
printed in full anyway, such as:

- a configuration or a registry that cannot be loaded;
- a read model that is not in the registry;
- a list `bounda forget` cannot read;
- a dead letter that is not found, or was settled already.

To read what a reaction failed on, read its letter: `bounda dead-letters list` opens the text the
letter keeps encrypted. To read what a subscriber failed on last, such as a projection, run
`bounda status --error-text`. The access log records both.

## Who runs a command

`--actor <id>` names who runs the command, as
[`client.as(actor)`](/concepts/ids-causation-and-correlation/#who-acts) does in code. The events it
writes carry that id in their metadata, its log lines name it, and so does every access log record
it causes.

```bash
bounda dead-letters retry 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70 --actor ops-ana
bounda forget --from forgotten.jsonl --actor ops-ana
```

- Give an id, such as the operator's account, never a name or an email: events keep it in the clear
  and are never deleted.
- An id that is not 1 to 255 characters is refused with exit code `1`.
- Without `--actor`, the command names nobody.

These take no `--actor`: `generate`, `migrate`, `rekey`, `restore`, `restored`, `samples capture`,
`reproduce`, `personal-data inventory`, `forgotten`, `check-tenant-export`, `forget-ledger stranded`,
`tenant-key rewrap-master` and `tenant-key status`. `bounda forgotten` needs none: it prints ids the
stream holds in the clear, and records nothing.

## Which tenant

`--tenant <name>` names the [tenant](/personal-data/keys/#tenants) the app serves. A configuration
that is a function of the tenant is called with it, and the app opens that tenant's key.

```bash
bounda status --tenant acme
```

- `BOUNDA_TENANT`, in the environment or in `.env`, does the same without the flag.
- Without either, the app serves `default`. Naming `default` is naming that same tenant: `bounda
  export-tenant default` hands back, and `bounda forget-tenant default` forgets, what an app that
  names no tenant wrote, its forget ledger included.
- With a configuration that is no function of the tenant and names no keys, `--tenant` takes only the
  tenant an app has served from that database, or the one `BOUNDA_TENANT` names: a mistyped name never
  [takes the database over](/personal-data/keys/#a-database-serves-one-tenant).
- An empty `--tenant` is refused.

## What a command opens

None starts the background work. What each needs to be up:

| It opens | Commands |
| --- | --- |
| Files alone | `generate`, `check-tenant-export` |
| The configuration and the registry | `personal-data inventory` |
| The databases it works on, without starting the app | `rebuild`, `migrate`, `restore`, `rekey`, `forgotten`, `forget-ledger prune`, `forget-ledger stranded`, `tenant-key rewrap-master`, `tenant-key status`, `tenant-key remove-stale` |
| The app, [only to read it](#commands-that-only-look) | `status`, `dead-letters list`, `reproduce`, `recipients`, `personal-data export`, `personal-data changes` without `--apply`, `samples capture`, `export-tenant` |
| The app, as `boot()` does | Every other |

## Commands that only look

They write nothing in the app's stores. Run from a branch whose code is not deployed yet, they leave the
deployed app to start again as if they had not run. They open it with
[`bootReader()`](/guides/opening-to-read/), which says [what it refuses](/guides/opening-to-read/#what-it-refuses).

Every other command that opens the app starts it, and a start with newer code may keep the deployed one
[from starting](/guides/what-a-start-refuses/): run those with the code and the
environment of the deployed app, since a handler they run calls the services your environment names.

## The forget ledger

A command that starts the app does it as any start does. In an app that declares personal data,
that reconciles the [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it)
first, so the ledger must be reachable. One that cannot be read fails the command with
[`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled) before it does anything.

These run while the ledger is down: [`bounda
forgotten`](/reference/cli/forget-ledger/#bounda-forgotten), which reads the event store alone, and
[`bounda rebuild`](/reference/cli/operations/#bounda-rebuild).

## On Cloudflare

Each tenant's store lives in its [Durable Object](/adapters/cloudflare/), and only the object opens
it. So these run as in any project:

- `generate`, `personal-data inventory`, `check-tenant-export` and `reproduce --from`.

The rest exit with `2`, and say why. What to do instead:

| Command | On Cloudflare |
| --- | --- |
| `status`, `rebuild`, `dead-letters`, `personal-data export` and `changes`, `forget <person>`, `redact`, `restrict`, `unrestrict`, `recipients`, `freeze-tenant`, `unfreeze-tenant`, `export-tenant`, `forget-tenant`, `tenant-key rotate` and `retire` | Call the [same operation](/reference/cli/in-code/) from a Worker, through `connect(tenantStub({ config, env, tenant }))`, as [the HTTP API](/adapters/cloudflare/http-api/) shows |
| `samples capture` | Call `captureStoredSamples` from a Worker, as [guarding the store](/guides/guarding-the-store/#on-cloudflare) shows |
| `reproduce <id>` | Call `captureReproduction` from a Worker, as [reproducing a failure](/guides/reproducing-a-failure/#on-cloudflare) shows, and run `reproduce --from` on what it answers |
| `migrate` | Nothing to run: each object migrates its tables the first time it starts on the new code |
| `restore` | Restore inside the object, as [Backups and restores](/guides/backups/#restoring) shows. It restarts on the restored storage and forgets again whoever the restore brought back |
| `restored`, `forgotten`, `forget --from`, `forget-ledger apply` | No call from a Worker does this |
| `forget-ledger prune`, `forget-ledger stranded` | The tenant's object prunes and applies its ledger itself |
| `rekey` | Nothing to run: the object's storage is no database file encrypted under the tenant's keys |
| `tenant-key rewrap-master`, `tenant-key remove-stale` | The `scheduled` of `createWorker` does it, since the key store is reached only from a Worker: it [rewraps](/adapters/cloudflare/keys/#rotating-the-master-key), and [removes the copies](/adapters/cloudflare/keys/#moving-tenant-keys) in the stores named among `formerTenantKeys` |
| `tenant-key status` | Nothing lists them. Each run of `scheduled` logs how many tenants it woke and swept |
