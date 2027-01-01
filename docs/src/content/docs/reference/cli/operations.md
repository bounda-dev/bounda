---
title: Status, rebuilds and dead letters
description: "What an operator runs on an app in production: where it stands, a read model built again, the work that gave up."
---

Each of these runs beside the app's instances: it starts no background work.

## `bounda status`

Prints where the background work stands, as the database says.

```bash
bounda status
bounda status --json
bounda status --error-text --actor ops-ana
```

```
tables
  storage  storage  3 of 3
  storage  checkpoints  1 of 1
  forgetLedger  forget-ledger  4 of 4
restores found while running: 0
subscribers (head at 1204)
  projection:customerDirectory  at 1197, 7 behind
    failing: Error on CustomerRegistered at 1198, 4 attempts since 2026-11-09T10:02:11.000Z
  policies  at 1204, 0 behind
personal data backfill: sealed through position 1204, caught up
forget ledger: reconciled, applied through 2026-11-08T22:15:00.000Z, last run 2026-11-09T10:00:00.000Z
tenant: acme, key 7Kx0Qw9zR2bV1mPq (older Wn3eT1aaK8sL0dXy), wrapped under master key c1Hq4Z0aJ5fM
database files
  storage  ./data/acme.db  encrypted under the tenant's key in force
key rotation: under 7Kx0Qw9zR2bV1mPq (previous Wn3eT1aaK8sL0dXy), 12 keys left to rewrap
retention
  default  2y, 0 persons past it, next due 2028-01-04T09:13:00.000Z
  marketing  18mo, 3 keys past it, next due 2026-11-09T11:40:00.000Z
  invoices  6y, 0 keys past it, next due 2031-02-12T16:20:00.000Z
dead letter retention: 30d, next purge 2026-11-20T08:00:00.000Z
subscriber failure retention: 30d, next purge when a failure is resolved
recipients
  customer.mailer.mailchimp (chosen)  Mailchimp, processor, US, transferred to US under standard-contractual-clauses (article 46(2)(c)): contact; 812 persons disclosed through it
    2 notices failed: bounda dead-letters list --kind recipient --handler customer.mailer.mailchimp
```

| Flag | What it does |
| --- | --- |
| `--json` | Print `app.status()` as JSON; with `--error-text`, `subscriberFailures` holds the failures with their text |

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor` for who reads the
failures' text.

| Exit code | When |
| --- | --- |
| `0` | Every part was read |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or a part, or the failures' text asked for, could not be read. The rest is printed |

So a check that runs `bounda status` alerts on a store that is down, and still has the rest.

**On Cloudflare** it exits with `2`: call `status()` [from a Worker](/reference/cli/shared/#on-cloudflare).

### What each line of the status says

| Line | What it says |
| --- | --- |
| `tables` | The version each scope of Bounda's tables is at, of the one this release migrates it to, in each database the configuration names: `storage`, `readModels.<name>` for read models in a database of their own, `forgetLedger`, and `tenantKeys` for a tenant key store in one of its own. One behind adds `(migrations pending: bounda migrate)`. A store without tables, as `memory()`, has none |
| `restores found while running` | How many times a running instance found the database gone back to an [earlier copy](/personal-data/restores/), or `bounda restored` declared it. With a forget ledger it counts every one found, those on a copy a later restore took back included |
| `subscribers` | Each one's checkpoint and lag, and its [last failure](#a-subscribers-last-failure) |
| `personal data backfill` | How far what was written before a field was marked is [sealed](/personal-data/marking-later/) |
| `forget ledger` | Its [reconciliation](/personal-data/forget-ledger/#what-the-runtime-does-with-it), with how many entries its last round left waiting for other code, and how many redactions this code can [never apply whole](/personal-data/correcting/) |
| `tenant` | The version of the [tenant's](/personal-data/keys/#tenants) key in force, the older ones its record still holds, and the master key they are wrapped under, or how many versions are left to [rewrap](/personal-data/rotating-keys/#rotating-the-master-key) under it. `forgotten at …` once it is [forgotten](/personal-data/forgetting-a-tenant/) |
| `forgotten tenant` | Only once it is forgotten: whether every recipient was told, whether the forget ledger holds nothing of the tenant any more, and whether the keys of its [encrypted files](/personal-data/keys/#encrypted-database-files) are destroyed. It ends in `the database may be deleted` once all are (with no ledger, the other two), and in `keep the database` until then |
| `frozen tenant` | Only while it is [frozen](/personal-data/freezing-a-tenant/): since when, and whether every store is, or `run bounda freeze-tenant again` for a freeze cut short |
| `database files` | Each file [encrypted under the tenant's key](/personal-data/keys/#encrypted-database-files). `still in the clear` or `still under an earlier key` while another connection kept it from being encrypted: run [`bounda rekey`](/reference/cli/database/#bounda-rekey) once it can |
| `key rotation` | The [rotation](/personal-data/rotating-keys/#rotating-the-tenants-key) of the tenant's key, and how many keys are left to rewrap |
| `reseal` | Only once the tenant's data was [resealed](/personal-data/rotating-keys/#recovering-from-a-full-compromise), or while it is: the step under way, since when, and how many old keys it still keeps, or `complete` and when |
| `retention` | One line for the app's [retention](/personal-data/retention/#inactivity), under `default`, which forgets persons as a whole, and one for each category, which [forgets its keys](/personal-data/retention/#each-category-for-its-own-time): how many are past it now and when the next comes due. Then the keys a forgetting kept that no erasure exemption keeps any more. `not configured` when it is off |
| `personal data changes` | Only while the code declares that it keeps personal data for less than the database [accepted](/personal-data/changing-the-declaration/): what waits, as [`bounda personal-data changes`](/reference/cli/declaration/#bounda-personal-data-changes) prints it |
| `dead letter retention` | When the next [resolved letter](/guides/dead-letters/#keeping-resolved-letters) is purged; how many past it are kept while a person whose data they hold is restricted; and the failed letters of a handler the app no longer runs, which wait for you to discard them |
| `subscriber failure retention` | The same for [subscribers' failures](/reference/configuration/runtime/#subscriberfailuresretention): the next purge, and how many past it are kept for a restricted person |
| `recipients` | Every port that sends personal data and its [recipient](/personal-data/recipients/), as [`bounda recipients`](/reference/cli/declaration/#bounda-recipients) prints them |

### A subscriber's last failure

Its state, its class and code, the event, how many deliveries in a row failed and since when. The line
of a subscriber the app no longer runs says `no longer run`: the store keeps its failure until the
[failure retention](/reference/configuration/runtime/#subscriberfailuresretention) removes it.

| State | Means |
| --- | --- |
| `failing` | It is still stuck on that event |
| `last failed, resolved …` | It got past it: at that time, or `since` while nothing recorded when |
| `last failed, not resolved` | Nothing got past it, in a subscriber the app no longer runs |
| `failed, not resolved` | Where the subscriber stands could not be read, so it may still be held back |

The failure is the last one of any instance, and its text is never printed, unless the
[error text](/reference/cli/shared/#error-text) is set to `"include"`, by `--error-text`,
`BOUNDA_ERROR_TEXT=include` or the configuration. Then the text comes under each failure, read
through `app.subscriberFailures.list()`, since it is kept encrypted under the person the event names:
the [access log](/personal-data/access-log/) records the read, with the persons and `--actor`. A
failure whose person was forgotten says its text went with them.

### When a part cannot be read

A part whose store cannot be read does not stop the others. It is logged, its line says `its store
could not be read, see the logs` where the value would be, and standard error names every one, as
`unreadableParts` from `@bounda-dev/core` does:

```
error: could not read lag (projection:customerDirectory), subscriberFailures; see the logs
```

- Each database of `tables` and each subscriber's checkpoint is a part of its own, so a read model's
  database that is down costs only its own lines.
- Without the head of the stream, `subscribers: where they stand, …` lists each last failure under its
  subscriber.
- With `--error-text`, the failures' text is not read when their store could not be.
- `--json` prints such a part as `{ "unreadable": true }`, with `retentionMs` for a purge, `database`
  for an entry of `schema`, and, for one of `lag.subscribers`, `subscriber`, and `failing` when this
  process saw it fail.

## `bounda rebuild`

Rebuilds one read model from the whole global stream, without taking it offline. Run it after fixing
a projection, and when a view loses a field or changes a field's type, which the app refuses to do on
start.

```bash
bounda rebuild orderSummary
bounda rebuild orderSummary --root ./apps/shop --config bounda.config.ts --registry .bounda/registry.ts
```

```
rebuilt read model "orderSummary": 31870 events, checkpoint at position 48213
```

- The projections run into a fresh table, which takes the live table's place once it has caught up.
  Queries read the live one until then.
- It reads only the events of the types the read model projects, and those Bounda writes of its own,
  such as a forgetting; the checkpoint still ends where the stream does.
- It rebuilds the read model of one [tenant](/reference/cli/shared/#which-tenant).
- It starts no app, so it runs while the forget ledger is down.
- An interrupted rebuild resumes where it stopped, and a second one started meanwhile takes over.

[Rebuilding a read model](/guides/rebuilding/) says how it works and when to run it in a deploy.

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor`, which its log lines
name.

| Exit code | When |
| --- | --- |
| `0` | Rebuilt |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, the read model is not in the registry, a projection failed, or the store was refused |

It refuses the stores a start refuses:

- one holding events this code does not account for, such as a type no module names or a retired type
  it cannot seal ([what a start refuses](/guides/what-a-start-refuses/));
- one that recorded a personal-data category this code neither declares nor
  [retires](/personal-data/changing-the-declaration/#retiring-a-category).

**On Cloudflare** it exits with `2`: call `rebuildReadModel(name)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda dead-letters list`

Lists the handler runs that gave up, the `failed` ones by default.

```bash
bounda dead-letters list
bounda dead-letters list --kind policy --handler order.notifyOnOrderPlaced
bounda dead-letters list --status retried --limit 20 --json
```

```
019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70  failed  policy  order.notifyOnOrderPlaced
    OrderPlaced on order:o-1, 1 attempt, last 2026-09-22T14:03:11.402Z (terminal)
    ValidationError (VALIDATION_FAILED): mail server rejects it
019a0c51-8d2f-7c4e-a1b2-3c4d5e6f7a80  failed  process  order.orderPayment
    OrderPaid on order:o-2, 3 attempts, last 2026-09-22T14:05:40.118Z (retriable_exhausted)
    Error: payment provider timed out
    2 events are parked behind it; retrying it handles them in order
2 dead letters
```

- A letter retried or discarded shows when, after its status: `retried 2026-09-23T08:00:00.000Z`.
- The third line is the error's class, its code when it is one of [Bounda's](/reference/errors/), and
  its message. The message is kept encrypted with the key of the person the work names, so it is left
  out once that person was [forgotten](/personal-data/)
  ([what a letter holds](/guides/dead-letters/#what-a-letter-holds)).

| Flag | What it does |
| --- | --- |
| `--kind <kind>` | `policy`, `process`, `scheduled` or `recipient` |
| `--status <status>` | `failed` (default), `retried` or `discarded` |
| `--handler <name>` | Only the letters of this handler, [named as the letter records it](#naming-a-handler) |
| `--limit <n>` | At most this many letters: a whole number, 0 or more |
| `--json` | Print the letters as JSON |

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor`, which the access log
record names.

| Exit code | When |
| --- | --- |
| `0` | Listed, however many there are |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the letters could not be read |

**On Cloudflare** it exits with `2`: call `deadLetters.list()`
[from a Worker](/reference/cli/shared/#on-cloudflare).

### Naming a handler

| Kind | Name | Example |
| --- | --- | --- |
| `policy`, `process` | The aggregate and the module | `order.notifyOnOrderPlaced` |
| `scheduled` | The command's type. It also takes the letters filed under any [former name](/guides/stored-state/#scheduled-commands) of the command | `PlaceOrder` |
| `recipient` | The port and the implementation | `customer.mailer.mailchimp` |

## `bounda dead-letters retry`

Runs the failed handler again, and marks the letter `retried` if it succeeds.
[Dead letters](/guides/dead-letters/) says what a retry runs for each kind.

```bash
bounda dead-letters retry <id>
```

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor`, which the events the
retry writes, its log line and its access log record name.

| Exit code | When |
| --- | --- |
| `0` | The handler ran and the letter is settled |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, the handler failed again, or the letter cannot be retried or was settled first. The error is printed, as [error text](/reference/cli/shared/#error-text) says |

- A letter whose handler fails again stays `failed`.
- One that [cannot be retried](/reference/errors/#dead_letter_not_retriable) stays `failed` too: its
  handler is gone, its process failed on another step first, or the person its command names was
  forgotten since.
- For a process's letter, it also says when one of the events parked behind it failed the process
  again.

**On Cloudflare** it exits with `2`: call `deadLetters.retry(id)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda dead-letters discard`

Marks the letter `discarded`, and runs nothing.

```bash
bounda dead-letters discard <id>
```

```
discarded dead letter 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70: policy order.notifyOnOrderPlaced for OrderPlaced
```

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor`, which its log line and
its access log record name.

| Exit code | When |
| --- | --- |
| `0` | Discarded |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the letter is not found or was settled already |

**On Cloudflare** it exits with `2`: call `deadLetters.discard(id)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda reproduce`

Writes a test that fails as the handler of a dead letter did, with the history it read and every value
you marked `personal` replaced. What you did not mark stays as it is stored, but for the copies it can tell, so read the files before
you commit them: [Reproducing a failure in a test](/guides/reproducing-a-failure/) says what the test
does and [what is in its files](/guides/reproducing-a-failure/#what-is-in-the-file).

```bash
bounda reproduce 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70
bounda reproduce 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70 --output tests/no-tier.test.ts
bounda reproduce --from failure.json
```

```
wrote /app/tests/no-tier.test.ts
and its history, /app/tests/no-tier.json
It fails as the handler did, SmtpError, when these ports fail with it: order.notifier.
```

- It runs the handler again, in memory and with a double of every port, and tells
  [whether it failed the same](/guides/reproducing-a-failure/#whether-it-failed-the-same). It writes
  the test either way.
- It leaves the letter as it is, and writes nothing to the store. The capture goes in the
  [access log](/personal-data/access-log/).
- It writes over no file, since you may have written a port's answers in the test: when either is there,
  it reads nothing and exits with `2`.

| Flag | What it does |
| --- | --- |
| `--from <file>` | In place of the id: write the test of a failure captured already, [on Cloudflare](/guides/reproducing-a-failure/#on-cloudflare) or by a script of yours, from the JSON of what `captureReproduction` returned. It opens no store |
| `--output <file>` | The test to write, relative to the root, ending in `.ts`; its history goes in a `.json` beside it. `tests/reproduce-<id>.test.ts` by default |

Takes the [project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Written, whether or not it fails the same |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, the letter is not found or [cannot be reproduced](/guides/reproducing-a-failure/#whether-it-failed-the-same), the file of `--from` could not be read, or a file was there already or could not be written |

**On Cloudflare** it exits with `2` when it is given an id: the object captures the failure, through
`captureReproduction` [from a Worker](/guides/reproducing-a-failure/#on-cloudflare), and `--from` writes
the test.
