---
title: A tenant's key
description: Rotate a tenant's key, rewrap every tenant's under a new master key, and clean up after a move.
---

Five commands on the keys [each tenant's data is wrapped under](/personal-data/keys/).
[Rotating and moving keys](/personal-data/rotating-keys/) says when to run each, and in what order.

## `bounda tenant-key rotate`

Puts a [new version](/personal-data/rotating-keys/#rotating-the-tenants-key) of the tenant's key in
force. The worker rewraps every key under it, in the background.

```bash
bounda tenant-key rotate --tenant acme
bounda tenant-key rotate --tenant acme --reseal
```

```
tenant key 7Kx0Qw9zR2bV1mPq in force; the worker rewraps every key under it, then retire Wn3eT1aaK8sL0dXy with bounda tenant-key retire
```

| Flag | What it does |
| --- | --- |
| `--reseal` | [Recover from a full compromise](/personal-data/rotating-keys/#recovering-from-a-full-compromise) of the database, the tenant key store and the master key: replace every key that seals personal data, and the database's key |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

With `--reseal`, the worker also seals everything again under the new keys and destroys the old ones.
The access log records each destruction as `reseal`, and the `reseal` line of `bounda status` names
the step under way:

```
tenant key 4Hq8Vd0eN1xZ7cRm in force; the worker replaces every key that seals personal data and seals it all again under the new ones, which bounda status follows, then retire 7Kx0Qw9zR2bV1mPq with bounda tenant-key retire
```

Until the old keys are destroyed, a plain `rotate` and `retire` are refused. Another `rotate
--reseal` is refused until the first is complete.

| Exit code | When |
| --- | --- |
| `0` | The new version is in force |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the call was refused |

**On Cloudflare** it exits with `2`: call `rotateTenantKey(options)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda tenant-key retire`

Removes the older versions of the tenant's key, once nothing is wrapped under them. A backup that
needs them opens nothing personal any more.

```bash
bounda tenant-key retire --tenant acme
```

```
retired Wn3eT1aaK8sL0dXy: a backup with keys wrapped under them opens nothing personal any more
```

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

- It refuses while a key is still wrapped under an older version, and until twice the key cache's time
  after the version in force was created.
- The [access log](/personal-data/access-log/#erasures-restrictions-and-redactions) records it as
  `retireTenantKeys`, with how many versions and file keys it destroyed.
- With none to retire, it prints `no older version of the tenant key to retire`.

| Exit code | When |
| --- | --- |
| `0` | Retired, or none to retire |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the call was refused |

**On Cloudflare** it exits with `2`: call `retireTenantKeys()`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda tenant-key rewrap-master`

Rewraps every tenant's key under the master key in force, whether their apps run or not, after you
[rotated the master key](/personal-data/rotating-keys/#rotating-the-master-key). Run it in the deploy:
it fails until no key is left under a previous one, so the deploy keeps the previous keys until it
passes.

```bash
bounda tenant-key rewrap-master
```

```
rewrapped acme
rewrapped globex
2 tenant key(s) rewrapped; none is left under a previous master key: remove them
```

Takes the [project flags](/reference/cli/shared/#project-flags). `--tenant` names the
[tenant to start from](#which-stores-they-read).

- Each key is rewrapped under the key wrapper of its tenant's own configuration, and so are the copies
  in the stores a configuration names among `formerTenantKeys`.
- No flag names one store alone: the previous master keys can go only once no store holds a key under
  them.

| Exit code | When |
| --- | --- |
| `0` | No key is left under a previous master key |
| `1` | The command line is wrong |
| `2` | A tenant's key could not be rewrapped, or a tenant's configuration or stores could not be listed; it names each, and why. Or the project could not be loaded, or its `tenants` export is not a list of tenant names |

**On Cloudflare** it exits with `2`. The tenant key store, in keeper Durable Objects or in KV, is
reached only from a Worker: each tenant's object rewraps its own key when
[`createWorker`'s `scheduled`](/adapters/cloudflare/#rotating-the-master-key) wakes it.

### Which stores they read

`rewrap-master`, `status` and `remove-stale` read every tenant key store the project can name, since a
configuration that is a function of the tenant may give each tenant a store of its own:

1. They start from `--tenant`, or `default`, and from the tenants the `tenants` export of
   `bounda.config.ts` names.
2. They read the tenant key store and the forget ledger each tenant's configuration names, and take
   the tenants those list.
3. They do the same for each of those, until none is new.

Each store is read once, told apart by the `storeId` it gives. So a store each tenant's configuration
defines anew is read once when it gives one, and once per definition when it does not.

## `bounda tenant-key status`

Reads the [same stores](#which-stores-they-read), writing nothing, so you can watch a rotation before
and after `rewrap-master`, and a [move](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store)
before and after `remove-stale`.

```bash
bounda tenant-key status
bounda tenant-key status --json
```

```
3 tenant key store(s) read
1 tenant(s) with a key under a previous master key: globex; rewrap them with bounda tenant-key rewrap-master
acme: a copy of its key in the tenant key store default's configuration names; the store its own configuration names holds the same key: remove it with bounda tenant-key remove-stale acme
```

It names:

- the tenants whose key, in any store, is under a previous master key of their own configuration's;
- every copy of a tenant's key in a store its configuration no longer names, with what the store it
  names holds of it. A copy in a store named among `formerTenantKeys` says so:

```
acme: a copy of its key in the tenant key store default's configuration names among its former ones; the store its own configuration names holds the same key, and retired versions Wn3eT1aaK8sL0dXy, which the copy holds too: remove it with bounda tenant-key remove-stale acme
```

| Flag | What it does |
| --- | --- |
| `--json` | Print one object, `{ stores, underPreviousMaster, stale, failed, unreached }`, each tenant not read with its `errorName`, `errorCode` and `errorMessage` as the logs carry them. It exits as the text does |

Takes the [project flags](/reference/cli/shared/#project-flags). `--tenant` names the tenant to start
from.

| Exit code | When |
| --- | --- |
| `0` | Read, with nothing of the list below. A key still under a previous master key, or a copy `remove-stale` can remove, does not fail it |
| `1` | The command line is wrong |
| `2` | Something of the list below, or the project could not be loaded |

It exits with `2` while:

- a tenant's stores could not be listed or its record read, naming each, since what they hold is
  unknown;
- a forgotten tenant's key has a copy left;
- a tenant's only record is in a store its configuration no longer names. `remove-stale` moves it, or
  the tenant's app when it starts;
- a copy holds the forgetting of a tenant whose named store holds a live record: a tenant
  [forgotten and made anew](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store).

**On Cloudflare** it exits with `2`: the tenant key store is reached
[only from a Worker](/adapters/cloudflare/#moving-tenant-keys).

## `bounda tenant-key remove-stale`

Removes the copies of tenants' keys that a
[move](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) left in a store their
configuration no longer names.

```bash
bounda tenant-key remove-stale
bounda tenant-key remove-stale acme globex
```

```
removed acme's copy in the tenant key store default's configuration names
1 stale copy(ies) removed; none is left
```

Name the tenants whose copies to remove, or none for every tenant's.

| What the copy is | What it does |
| --- | --- |
| The named store holds every version and file key it holds, or retired them, or holds the tenant's forgetting | Removes it |
| It is the tenant's only record | [Moves it](#a-tenants-only-record) into the named store first, then removes it from where it was |
| It holds keys the named store neither holds nor retired | Leaves it, unless `--despite-lost-keys` |
| It holds the tenant's forgetting, and the named store holds a live record of the tenant | Leaves it, unless `--despite-forgetting` |
| It is in a store each tenant's own writer alone writes, as KV is | Names it, and leaves it for the tenant's own app to remove |
| It is in what turns out to be the named store itself, told apart only as two definitions | Leaves it |

| Flag | What it does |
| --- | --- |
| `--despite-lost-keys` | Remove too a copy holding versions or file keys the named store neither holds nor retired: what was encrypted under them opens no more |
| `--despite-forgetting` | Remove too a copy holding the tenant's forgetting while the named store holds a live record of it. Only for a tenant meant to live again: forget again one that is not |

Takes the [project flags](/reference/cli/shared/#project-flags), where `--tenant` names the tenant to
start from, and [`--actor`](/reference/cli/shared/#who-runs-a-command). It loads the registry for the
project's `bounda.audit.ts`, where each copy it judges is
[recorded](/personal-data/access-log/#erasures-restrictions-and-redactions).

| Exit code | When |
| --- | --- |
| `0` | No copy is left |
| `1` | The command line is wrong |
| `2` | A copy is left or a store could not be listed, naming each. Or the project could not be loaded |

**On Cloudflare** it exits with `2`: the tenant key store is reached
[only from a Worker](/adapters/cloudflare/#moving-tenant-keys).

### A tenant's only record

It is never removed. It moves into the store the tenant's configuration names, and its access log
record says `moved`:

```
moved globex's only record from the tenant key store default's configuration names among its former ones into the store its own configuration names, and removed it there
```

- A copy with the tenant's forgetting moves before any other.
- Without one, a copy moves that holds every key the others hold.
- None moves while copies hold different keys, or while a store could not be listed.
