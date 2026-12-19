---
title: A tenant
description: "The end of a tenant's service: freeze it, hand its data back, check the file, forget it."
---

The end of a tenant's service, in the order you run it: freeze it, export it, check the file, forget
it. Each command that names a tenant boots the project for that tenant, and refuses a `--tenant` that
names another.

```bash
bounda freeze-tenant acme --actor ops-ana
bounda export-tenant acme --output acme.jsonl --actor ops-ana
bounda check-tenant-export acme.jsonl
bounda forget-tenant acme --yes --actor ops-ana
```

## `bounda freeze-tenant`

[Freezes a tenant](/personal-data/freezing-a-tenant/): from then on no write of it lands, from any
running instance, however long ago it last read the tenant. Reads go on. `bounda export-tenant` needs
it.

```bash
bounda freeze-tenant acme --actor ops-ana
```

```
froze tenant acme at 2026-11-09T10:00:00.000Z: no write of it lands until bounda unfreeze-tenant acme; bounda export-tenant hands it back as one cut
```

Run again on a frozen tenant, it prints the freeze it finds, and finishes one cut short. While it
lasts, `bounda status` prints `frozen tenant: since …`.

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

| Exit code | When |
| --- | --- |
| `0` | Frozen |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the freeze was refused, as on a forgotten tenant, or failed |

**On Cloudflare** it exits with `2`: call `freezeTenant(tenant)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda unfreeze-tenant`

Lifts the freeze: the tenant takes writes again, and the background work goes on.

```bash
bounda unfreeze-tenant acme --actor ops-ana
```

```
unfroze tenant acme: it takes writes again
```

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

| Exit code | When |
| --- | --- |
| `0` | Unfrozen |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the call was refused, as on a forgotten tenant, or failed |

**On Cloudflare** it exits with `2`: call `unfreezeTenant(tenant)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda export-tenant`

[Hands a tenant back](/personal-data/handing-back-a-tenant/) to its controller, as article 28(3)(g)
asks of a processor at the end of its service, as [JSON Lines](https://jsonlines.org/) with every
value opened.

```bash
bounda export-tenant acme --output acme.jsonl --actor ops-ana
```

```
exported tenant acme to /srv/acme.jsonl: 1204 persons, 3 recipients, 2 recipients of forgotten persons, 98112 events, 3 scheduled commands, 0 dead letters, 0 subscriber failures, 12 remembered answers, 40211 read model rows, 37 forget ledger entries; check it with bounda check-tenant-export before forgetting the tenant
```

Besides what the summary counts, it holds the stores kept in another jurisdiction, with the regime of
each, and each recipient's country and transfer: its legal regime, safeguard and article.

| Flag | What it does |
| --- | --- |
| `--output <file>` | Write it to this file. It is written beside its place and moved there once whole, readable by its owner alone |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

- It refuses a tenant not [frozen](#bounda-freeze-tenant) in every store. Frozen, the export is one
  cut of all of them.
- Without `--output` the lines go to standard output, as fast as it takes them. The summary always goes
  to standard error.
- It reads and writes a page at a time, whatever the tenant holds.
- Should the stream still move while it reads, as after a restore by hand, it fails without its `end`
  line and writes no file.
- The access log records it, `started` and then how it ended.

| Exit code | When |
| --- | --- |
| `0` | Exported |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the export was refused or failed |

**On Cloudflare** it exits with `2`: call `exportTenant(tenant)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda check-tenant-export`

Checks that a file `bounda export-tenant` wrote is whole. Run it before you forget the tenant. It
reads the file alone, without the project, so it runs wherever the file is.

```bash
bounda check-tenant-export acme.jsonl
```

```
/srv/acme.jsonl is a whole export of tenant acme up to position 98112: 1204 persons, 3 recipients, 2 recipients of forgotten persons, 98112 events, 3 scheduled commands, 0 dead letters, 0 subscriber failures, 12 remembered answers, 40211 read model rows, 37 forget ledger entries
```

It checks what `readTenantExport` does: first a header of the format and version it knows, then every
part of a known kind in its place, and last an `end` whose counts are those of the parts before it.

It takes no flags.

| Exit code | When |
| --- | --- |
| `0` | Whole |
| `1` | The command line is wrong |
| `2` | The file cannot be read or is not a whole export, with the first thing out of place on standard error |

It loads no app, so it runs on Cloudflare as anywhere.

## `bounda forget-tenant`

[Forgets a tenant](/personal-data/forgetting-a-tenant/) as a whole. It destroys the tenant's key, so
nothing personal of it opens again, in the database, its backups or a Durable Object's copies. The app
then serves nothing more but the notices to its recipients.

```bash
bounda forget-tenant acme --yes --actor ops-ana
```

```
forgot tenant acme at 2026-11-09T10:00:00.000Z (event 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70); the app tells its recipients in the background
```

| Flag | What it does |
| --- | --- |
| `--yes` | Confirm: the tenant's data cannot be read again. Without it, the command forgets nothing and says what it would destroy |
| `--despite-legal-obligations` | Destroy too the keys a legal obligation keeps, once their data was handed back |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

- The app's worker tells the recipients, on the next start of an instance that runs it.
- Run again on a forgotten tenant, it prints the forgetting it finds.

**Copies of the key.** It also removes every copy of the tenant's key left in a tenant key store its
configuration no longer names, as a
[move](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) leaves one. It reaches the
stores as [`tenant-key rewrap-master`](/reference/cli/tenant-key/#bounda-tenant-key-rewrap-master)
does, `formerTenantKeys` included, and names each copy:

```
removed acme's copy in the tenant key store default's configuration names
```

A copy it could not remove, or a store it could not list, is named on standard error: run it again
once what failed is fixed.

| Exit code | When |
| --- | --- |
| `0` | Forgotten |
| `1` | The command line is wrong |
| `2` | No `--yes`, the project could not be loaded, the forgetting was refused, or a copy of the tenant's key may be left |

**On Cloudflare** it exits with `2`: call `forgetTenant(tenant, options)`
[from a Worker](/reference/cli/shared/#on-cloudflare).
