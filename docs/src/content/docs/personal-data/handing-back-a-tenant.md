---
title: Handing a tenant back
description: Export everything a tenant owns in a form another system can check and read.
---

An app that keeps a customer's data on their behalf, one [tenant](/personal-data/keys/#tenants) each, is their
processor, and article 28(3)(g) of the GDPR asks it, at the end of the service, to delete the
data or to return it, as the customer chooses. `forgetTenant` deletes it (see [Forgetting a
tenant](/personal-data/forgetting-a-tenant/)); `exportTenant` returns it: everything the runtime holds of the
tenant, a part at a time, whatever its size.

```ts
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { tenantExportJsonLines } from "@bounda-dev/core";

const parts = await app.as("operator-7").exportTenant("acme");
await pipeline(Readable.fromWeb(tenantExportJsonLines(parts)), createWriteStream("acme.jsonl"));
```

The name must be the tenant the app serves, and the tenant [frozen](/personal-data/freezing-a-tenant/) in every
store: a `ValidationError` otherwise, before anything is read. It resolves once the header is read,
then hands out, in this order:

| Part | What it holds |
| --- | --- |
| `header` | `format` (`"bounda.tenant-export"`) and `version` (`12`), the tenant, the export's `exportId`, `exportedAt`, the `position` of the stream's head when it began, `frozenAt`, `reached`, how far in the stream each read model's rows and the forget ledger's copy of it got, `forgetLedger` `null` without one, every category of the app as `bounda.personal-data.ts` declares it, whether [`retired`](/personal-data/changing-the-declaration/#retiring-a-category) included, with the `ports` whose `returnsPersonalData` says they return its data, the `stores` kept in another jurisdiction, as a person's export lists them, and every read model, in the order their rows come |
| `person` | each person who holds a key, in force or kept, or whom the runtime keeps a record of, a restriction or, under a [retention](/personal-data/retention/), their activity, once, by id: `lastActiveAt`, `forgottenAt`, the categories they hold data of with `keptUntil` and `restrictedUntil`, their `restrictions`, and the [recipients](/personal-data/recipients/) of their data, as their own export lists them |
| `recipient` | each recipient of the tenant's data, the `person` parts' recipients summed: one per port, implementation, identity it had then, its `country` and what each law says of it included, and status, the categories concerned, the earliest and latest disclosure, and how many `persons` list it so; and each recipient the app declares that no person lists under its identity now, `declared`, for none |
| `forgottenRecipient` | each recipient that persons since [forgotten](/personal-data/forgetting/) were listed with, one per port, implementation, identity it had then, its `country` and what each law says of it included, and status, `disclosed` or `presumed`: how many `persons` forgettings took off it whole, and each category taken off it with its basis and how many `persons`; never whom, nor when |
| `event` | every event of the stream up to the header's `position`, as the handlers read it today: upcast, its whole `payload` opened, with its `metadata` and the `person` it names; `categories` names the category of each personal field, the one its envelope names for a value the store holds sealed and else the one its marks give, `restricted` the fields the controller may only keep, each by the restrictions of the person its envelope names in that category, and `redacted` the fields a [redaction](/personal-data/correcting/) sealed for good |
| `scheduledCommand` | every command waiting to run, under its command's current name, its payload opened in the [shape its command takes now](/personal-data/marking/#in-a-commands-payload), with the `persons` it names; `categories` names the category of each personal field as an event's record does, by its envelope for a value held sealed |
| `deadLetter` | every [dead letter](/guides/dead-letters/), whatever its status, its error's text and payload opened, a scheduled command's under its current name and in its current shape, without the `schemaVersion` it was stored in, its payload's `categories` named as a scheduled command's |
| `subscriberFailure` | every subscriber's last failure, its text opened |
| `answer` | every [remembered answer](/guides/idempotent-commands/) that still opens, with the persons it is sealed under |
| `row` | every row of every read model, every field of its view, with the person its field marked `.person()` names |
| `forgetLedgerEntry` | every entry of the [forget ledger](/personal-data/forget-ledger/): the persons forgotten, restricted, redacted and disclosed, the one thing about them that has to outlive their data, and the records of entries applied again by hand and the copies of entries carried while they wait, each naming the one it stands for in `appliedAgain`, and the withdrawals of [redactions refused](/personal-data/correcting/) in their transactions, each redacting no event under the id of the intention it withdraws followed by `:refused` |
| `end` | how many parts of each kind came before it |

Every part names an event type, an aggregate, a policy and a process by the name it has now, what
was stored, filed or recorded before a rename of the
[type](/guides/renaming-events/#renaming-an-event-type) or of the [aggregate or the
process](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process) included.

Every value is opened, marked `personal` or not, and nothing is held back. Between a person and the
controller, [article 15(4)](/personal-data/exporting/#someone-elses-data) keeps from one person what quotes another; between
the processor and the controller there is nothing to weigh, since all of it is the controller's
data, and so is the rest of each payload, which a person's export leaves out. A value forgotten or
redacted reads `null`, as everywhere: there is nothing left to hand back. A value whose processing
is [restricted](/personal-data/restricting/), or that a forgetting kept under an exemption of article
17(3), is opened too, since keeping it is what a restriction allows, and named in its part's
`restricted`, so the controller goes on only keeping it. No key leaves: what the export opens is
the data, not the means to open it.

Where the tenant's data went, and on what each transfer rests, is in two places. The header's
`stores` are those the app keeps out of the jurisdiction `storage` declares, each with its
`location` and, in `laws.gdpr`, the `transfer` keeping it there is (see [stores in another
jurisdiction](/personal-data/transfers/#in-another-jurisdiction)). The `recipient` parts are every recipient the
data went to, may hold it or may receive it, each with its `country` and, in `laws.gdpr`, its
`kind` and, out of the European Economic Area, the `transfer`: its `safeguard`, `article`, `regime`
and `partialAdequacy`, for a disclosure as [kept with it](/personal-data/recipients-over-time/#what-a-disclosure-keeps). A recipient that moved, changed its
safeguard, or whose country's regime or decision changed between disclosures, comes once under each
identity and transfer its disclosures were recorded with, so each transfer is told under what
allowed it then; version 7 derived the transfer as the export was written. Each person's part says which of them hold their data. A
[forgetting](/personal-data/forgetting/) removes the disclosures it forgot, so they count in no
`recipient` part: its event, among the `event` parts, names the ports it told, and the
`forgottenRecipient` parts count, under the same identities, how many forgotten persons' data went
to each and of which categories, so the controller's record of where its data went stays whole once
the persons are gone. A person forgotten in part counts under the categories forgotten, and under
`persons` once nothing a recipient was listed with of theirs is left; one forgotten again with
nothing left counts no more. A port or an implementation the app no longer has counts what was
recorded as disclosed to it, not what it was only presumed to hold, which has no identity left. The counts hold no person and no
time: the earliest or latest disclosure of a forgotten person is that person's own, which the
forgetting erased (see [the GDPR reference](/reference/gdpr/erasure/)). With a [forget
ledger](/personal-data/forget-ledger/), the first disclosure of each category of a person to a recipient under
each identity and transfer is also among the `forgetLedgerEntry` parts, for as long as the ledger keeps it, with the recipient's
identity and country then and, in `laws`, for each law the tenant is under, the `transfer` it rested on as the ledger kept it when it was
first recorded, `null` in the European Economic Area: its `safeguard`, `article`, `regime` and `partialAdequacy` of that day,
never derived again from what the country is now.

What it leaves out is not data of the tenant's: snapshots, the state of aggregates the events it
holds rebuild; the subscribers' checkpoints, the inbox and the tables' versions, which say how far
the runtime got; and the keys, its own and the tenant key store's. The [access log](/personal-data/access-log/)
and the [host log](/personal-data/host-log/) are not the runtime's to hand back: they went to
`bounda.audit.ts`, which is already the controller's, and the access log records the export itself,
`started` before its header is handed out and again when it ends.

`tenantExportJsonLines(parts)` writes it as [JSON Lines](https://jsonlines.org/), one part per line,
each a `{ kind, ... }` as the table names it: a format anything reads a line at a time, documented
by these types (`TenantExportPart` and those it names). `readTenantExport(body)` reads such a file
back, a part at a time, and checks it is whole: a header of this format and version first, every part
in its place, and last an `end` that counts what came before it. It throws at the first thing
out of place, so reaching its end without a throw means the file holds the whole export.

The tenant is frozen, so the export is one cut of every store: the stream up to the header's
`position`, and everything else as it stood when the freeze took effect, which no write of any
instance changes while it reads. The recipients a start on the frozen tenant declared are read as
the record held them when the export began: one that starts meanwhile comes after the cut. Each
page of persons reads the stream twice for the recipients presumed to hold their data, however
many persons it holds. A read model or the ledger's copy of the stream that had not
caught up then stays where it was: `reached` says where, and the rows of a read model are those of
the events up to `reached.readModels[name]`. The export still fails at the end with
`ConcurrencyError`, without its `end` part, should the stream move past that position or come back
shorter while it reads, as after a restore made by hand under the running app. It fails without its
`end` too if the freeze it read under is lifted before it ends, with `ValidationError`, or the
tenant is forgotten meanwhile, with `TenantForgottenError`: each part checks the fence again. Then:

1. Freeze the tenant: `bounda freeze-tenant acme`, or `freezeTenant` from your code.
2. Export it: `bounda export-tenant acme --output acme.jsonl`, or `exportTenant`.
3. Check the file: `bounda check-tenant-export acme.jsonl`, or read it through `readTenantExport`,
   and hand it to the customer.
4. Forget the tenant, if the customer asked for it or the agreement says so: `bounda forget-tenant
   acme --yes`. A legal obligation that keeps some of it (see [Categories](/personal-data/categories/)) is now the
   customer's to honour with the data you handed back, which is what
   `{ despiteLegalObligations: true }` says. Otherwise, lift the freeze: `bounda unfreeze-tenant
   acme`.

An export of a tenant that is not frozen is refused rather than taken as a weaker cut, or under a
freeze of its own: what is handed back under article 28(3)(g) has to be whole and consistent, and
a freeze left behind by an export that stopped half way would hold the tenant read-only with no
one knowing why. Freezing is the operator's step, and the status shows it.

A Durable Object hands its tenant back over RPC: `connect(stub).exportTenant(tenant)` streams the
parts, one JSON per line, read only as they are, and `tenantExportResponse` from
`@bounda-dev/react-router` answers a route with the file (see [React
Router](/guides/react-router/#handing-a-tenant-back)), as the one of `@bounda-dev/nextjs` does on Node (see
[Next.js](/guides/nextjs/#handing-a-tenant-back)). Guard any route that serves it: it holds every person's data.
