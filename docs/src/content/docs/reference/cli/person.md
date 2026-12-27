---
title: A person's data
description: "Answer a person's request from the command line: export, forget, redact, restrict."
---

One command per thing a person can ask. Each boots the project, acts as `--actor`, and does what the
app's own call does in code. `bounda recipients <person>`, for who received their data, is with
[what the app declares](/reference/cli/declaration/#bounda-recipients).

## `bounda personal-data export`

Writes, as JSON, every record the store holds that names the person: what
`app.exportPersonalData` answers ([Exporting a person's data](/personal-data/exporting/)).

```bash
bounda personal-data export c-42 --actor ops-ana --output c-42.json
bounda personal-data export c-42 --actor ops-ana | jq '.events | length'
```

The document holds:

- each field's category;
- the kinds of data each category holds, its basis, special categories of data and criminal data,
  purposes, sources, retention and exemptions from erasure;
- the person's rights;
- the person's restrictions, with the fields a restriction covers marked on each record.

| Flag | What it does |
| --- | --- |
| `--output <file>` | Write it to this file instead of standard output, readable by its owner alone. It is written beside it as `<file>.partial` and moved into place once whole, so a failed export leaves no file |
| `--law <law>` | A [law the export is asked under](/personal-data/exporting/#the-laws-it-is-asked-under), among those [the tenant is under](/personal-data/laws-per-tenant/). Give it once for each. A tenant under one law needs none; one under two or more needs at least one |
| `--include-withheld` | Open, still marked, the text that may quote [someone else's data](/personal-data/exporting/#someone-elses-data), which is held back as article 15(4) asks, and what [the CCPA](/reference/ccpa/#what-an-export-never-shows) never lets be shown. The controller weighs it before handing the export over |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

It reads and writes a page of records at a time, however long the person's history, and reads no
faster than its output takes it. The [access log](/personal-data/access-log/) records it like any
export, and says when `--include-withheld` opened what was held back.

| Exit code | When |
| --- | --- |
| `0` | Exported |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the export failed |

An export can fail once it started printing, as with `CONCURRENCY_CONFLICT` when the person is
forgotten, restricted or redacted meanwhile. What it printed is a document cut short, which is not
valid JSON: run it again.

**On Cloudflare** it exits with `2`: call `exportPersonalData` or `streamPersonalData`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda forget`

Forgets a person as a whole, or only some categories of theirs, as `app.forget` does
([Forgetting a person](/personal-data/forgetting/)).

```bash
bounda forget c-42 --actor ops-ana
bounda forget c-42 --category marketing --actor ops-ana
bounda forget c-42 --category census --objection --actor ops-ana
```

| Asked | Prints |
| --- | --- |
| The person as a whole | `forgot c-42` |
| With `--category marketing` | `forgot marketing of c-42` |
| With `--objection` | The same, with `after their objection` added |

| Flag | What it does |
| --- | --- |
| `--category <name>` | Forget only this category, as when a consent is withdrawn; repeat it for several |
| `--objection` | Forget [after an objection](/personal-data/forgetting/#after-an-objection) the app upheld, recorded with `reason: "objection"`. Of what the objection reaches, it keeps only what a legal obligation or legal claims keep |
| `--from <file>` | Forget again everyone on a list, instead of one person: see [`bounda forget --from`](/reference/cli/forget-ledger/#bounda-forget---from) |

Takes the [project flags](/reference/cli/shared/#project-flags), and
[`--actor`](/reference/cli/shared/#who-runs-a-command), which each `PersonalDataForgotten`, its log
line and the access log name.

- A category an [exemption of article 17(3)](/personal-data/categories/) keeps is kept, restricted,
  until its retention ends, whether you name it or forget the person as a whole.
- A category the app does not have fails with `VALIDATION_FAILED`, and nothing is forgotten.

| Exit code | When |
| --- | --- |
| `0` | Forgotten |
| `1` | The command line is wrong, or names both a person and `--from`, or neither |
| `2` | The project could not be loaded, or the forget failed |

**On Cloudflare** it exits with `2`: call `forget(person, options)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda redact`

Corrects a person's data, as `app.redact` does: it seals for good the fields you list, which read as
`null` from then on everywhere ([Correcting a person's data](/personal-data/correcting/)). Then append
the corrected value with the app's own command.

```bash
bounda personal-data export c-42 \
  | jq -c '.events[] | select(.data.email == "ana@old.example")
      | {aggregateType, aggregateId, type, id, fields: ["email"]}' > wrong.jsonl
bounda redact c-42 --from wrong.jsonl --actor ops-ana
```

```
redacted 2 events of c-42
```

| Flag | What it does |
| --- | --- |
| `--from <file>` | Required. The events to redact, one a line as JSON: `aggregateType`, `aggregateId`, `type` and `id`, as the person's export lists each, with the `fields` to seal. Blank lines are skipped |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

When everything it lists reads as `null` already, it prints `nothing of c-42 left to redact: what was
listed reads as null already`.

| Exit code | When |
| --- | --- |
| `0` | Redacted, or nothing left to redact |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, the file could not be read, or the redaction was refused |

It refuses the whole list, and redacts nothing:

- before booting, for a line that is not such an object. It names the line, never what it holds;
- with `VALIDATION_FAILED`, for an event the store does not hold or that does not name the person,
  and for a field it holds in the clear unmarked, sealed for another person or not at all.

**On Cloudflare** it exits with `2`: call `redact(person, { events })`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda restrict`

Restricts the processing of a person's data on a ground of article 18(1), as `app.restrict` does
([Restricting processing](/personal-data/restricting/)).

```bash
bounda restrict c-42 --ground accuracy-contested --actor ops-ana
bounda restrict c-42 --ground legal-claims --category invoices --actor ops-ana
```

```
restricted c-42 on accuracy-contested
restricted invoices of c-42 on legal-claims
```

| Flag | What it does |
| --- | --- |
| `--ground <ground>` | Required. `accuracy-contested`, `unlawful-processing`, `legal-claims` or `objection-pending` |
| `--category <name>` | Restrict only this category; repeat it for several. Without it, the person as a whole |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

A restriction that adds nothing prints `c-42 was restricted on accuracy-contested already`.

| Exit code | When |
| --- | --- |
| `0` | Restricted, or restricted already |
| `1` | No `--ground`, or one the article does not name. It fails before booting |
| `2` | The project could not be loaded, or the restriction was refused |

It is refused with `VALIDATION_FAILED`:

- for a category the app does not have;
- for `objection-pending` of a category no objection under article 21(1) is weighed for, or of the
  person as a whole while the app has such a category.

**On Cloudflare** it exits with `2`: call `restrict(person, options)`
[from a Worker](/reference/cli/shared/#on-cloudflare).

## `bounda unrestrict`

Lifts a person's restrictions, as `app.unrestrict` does. The person is told first, as article 18(3)
asks, so it takes how ([Lifting a restriction](/personal-data/restricting/#lifting-a-restriction)).

```bash
bounda unrestrict c-42 --notice 7d --ground accuracy-contested --actor ops-ana
bounda unrestrict c-42 --notice given --actor ops-ana
```

| `--notice` | What it does | Prints |
| --- | --- | --- |
| A duration, such as `7d` | Announces the lift now, for the app to tell the person, and lifts it that long after | `announced the lift of the restriction of c-42, lifted 7d from now` |
| `given` | Lifts at once, for a person told already | `lifted the restriction of c-42` |

| Flag | What it does |
| --- | --- |
| `--notice <duration\|given>` | Required. How the person is told |
| `--ground <ground>` | Lift only the restrictions on this ground |
| `--category <name>` | Lift only this category, from restrictions of categories; repeat it for several |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

| Exit code | When |
| --- | --- |
| `0` | Lifted or announced, or nothing to lift, which prints `c-42 has no restriction to lift` |
| `1` | No `--notice`, or one that is neither a positive duration nor `given`. It fails before booting |
| `2` | The project could not be loaded, or the lift was refused or failed |

**On Cloudflare** it exits with `2`: call `unrestrict(person, options)`
[from a Worker](/reference/cli/shared/#on-cloudflare).
