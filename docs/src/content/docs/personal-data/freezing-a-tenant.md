---
title: Freezing a tenant
description: Stop every write of one tenant while its data stays readable.
---

`freezeTenant` holds a tenant read-only: from then on no write of the tenant lands, from the
instance that froze it or any other, however long ago that instance last read the tenant, until
`unfreezeTenant` lifts it. It is what [handing a tenant back](/personal-data/handing-back-a-tenant/) needs, so the
export is one cut of every store, which nothing changes while it reads.

```ts
const { frozenAt } = await app.freezeTenant("acme");
// ... export, check, hand over ...
await app.unfreezeTenant("acme");
```

`bounda freeze-tenant acme` and `bounda unfreeze-tenant acme` do the same from a terminal. The name
must be the tenant the app serves: a `ValidationError` otherwise. A forgotten tenant rejects both
with `TenantForgottenError`.

The freeze is a fence each store holds and checks itself, in the same transaction as every write:
a row of the database's (`<prefix>tenant_fence`), and the same in the database of each read model
that has one of its own; a row of the [forget ledger](/personal-data/forget-ledger/)'s, for the tenant; and
`frozenAt` on the tenant's record in the tenant key store. A write the fence refuses rejects with
`TenantFrozenError` (`TENANT_FROZEN`, with `tenant` and `frozenAt`) and keeps nothing of it: a
command, a forgetting, a restriction, a redaction, a disclosure to a recipient, a rebuild, a
rotation of the tenant's key, what the worker would write. A write under way when the freeze comes
lands before it: on PostgreSQL every write holds a lock the freeze waits for, on SQLite and in a
Durable Object writes take turns. Reads go on: queries, personal data exports, `recipientsOf`, the
status.

`freezeTenant` raises the fences in this order, and resolves once every one is raised, to
`{ tenant, frozenAt }`:

1. The forget ledger's, so no intention lands that the database would then refuse.
2. What the ledger holds and the database does not, an intention whose commit had not happened yet,
   is committed now, as a [reconciliation](/personal-data/forget-ledger/#what-the-runtime-does-with-it) does, young entries
   included: a `forget`, `restrict` or `redact` whose intention landed before the freeze and whose
   own commit the freeze refuses resolves as committed. A committed entry among them says the
   database went back, a [restore](/personal-data/restores/) counted then. An entry that cannot be committed yet
   is not left behind: a redaction that [waits](/personal-data/correcting/) to apply whole to an
   event stored in an older shape, one that names an event's fields in a
   [schema version](/personal-data/how-a-correction-works/#redactions-across-releases) only newer code reads, an entry naming a
   category this code neither declares nor retires, which newer code wrote, or one that records a
   field or a change of restrictions only newer code knows. `freezeTenant` commits
   the rest, then rejects, with `ValidationError` for the first redaction, `The forget ledger holds
   a redaction, <id>, that waits to apply to an event stored in an older shape, ...`, naming the
   entry it applies where it was applied again by hand, `SchemaAheadError` for the second,
   `CategoryAheadError` for the category, and `ForgetLedgerEntryAheadError` for the last, freezing
   nothing: once the database's fence stands open,
   it lowers the ledger's fence it raised, so the ledger takes every forgetting, restriction and
   redaction again, as the database does. Call it again once the deploy has finished. A redaction
   with a target this code can [never apply](/personal-data/correcting/) is kept in the ledger,
   warned of, and the freeze goes on, its other targets applied; one that waits for the previous
   code rejects it until that code has stopped.
3. The database's, and the tenant key store's record.
4. Each read model's. A projection that had not caught up stays where it was, and the export says
   how far each one got.

A copy of the database restored under the app is settled before any of it. Calling it again
resolves to the same freeze, with the time it first took, and finishes one cut short.

On one instance, freezes and unfreezes run one after the other. Beside another instance, as
`bounda freeze-tenant` beside an admin route, or a call tried again on another node, each sets the
ledger's fence and the database's by a compare-and-set, under a token of its own: a freeze raises
the database's fence only over the one it read before it raised the ledger's, and a freeze or an
unfreeze lowers the ledger's fence only from the one it read before it set the database's open. A
call whose compare-and-set finds a fence changed meanwhile reads both again before it goes on. The
tenant key record follows: a freeze writes it frozen only while it stands as the freeze read it
before the database's fence, and an unfreeze lifts it before it opens the database's fence and
again after, going round again when a freeze froze the database in between. So the database is
never frozen while the ledger is open, whatever runs beside, and whatever stops or stalls between
two steps:

- A second freeze freezes over the first's fences, and both resolve to the same freeze.
- Of two freezes whose drains differ, as in a deploy where an entry waits for one release and not
  the other, the one that rejects leaves the ledger frozen once the other froze the database.
- A freeze beside an unfreeze ends with every store and the key record frozen or every one open,
  as whichever of the two set the database's fence last left them.
- A call that stops between two steps leaves at most the ledger's fence raised with the database's
  open, a freeze cut short, which the next freeze or unfreeze finishes, or the key record behind
  the database's fence, which the next call, or the keeper of a freeze the record holds, settles.
- A read model's fence follows the database's: each call sets it to the very fence it gave the
  database, token included, and only while the database still holds that fence, so a delayed call
  never leaves a read model frozen beside an open database, nor open beside a frozen one.

`app.status().frozenTenant` is `{ frozenAt, whole }`, `whole` `false` while a store is not frozen
yet, and `bounda status` prints `frozen tenant: since ...`; `null` while the tenant is not frozen.

Each instance waits with its background work while the tenant is frozen, recording no failure and
no dead letter: it finds out at the first write a fence refuses, or within
`TENANT_CHECK_INTERVAL_MS`, and goes on as soon as it reads the freeze lifted, within the same
time. `getLag()` says it as `frozen`, and `nextDueAt()` is `null` meanwhile, so a Durable Object
sleeps until `unfreezeTenant` wakes it. An app that starts on a frozen tenant serves its reads and
its export, and does what a start writes, such as comparing its database with the ledger, once the
tenant thaws. The declaration of its recipients, the ports it adds and renames, waits in the tenant
key store's record, where every instance reads it: `recipientsOf`, the status, the exports and a
forgetting of the tenant meanwhile, on any instance, an older version's included, see those
recipients as declared already, and the forgetting writes the declaration with it. A start that
comes back with the same declaration adds nothing more. An app that marks nothing personal and
keeps no tenant key store has no record for its declaration to wait in, and no other instance or
later start would see it: its start on a frozen tenant is refused with a `ConfigurationError`
when the declaration changes what the database holds, a port it adds or renames or a category it
adds to one, so start that code once the tenant is unfrozen; one whose declaration the database
holds already starts. A read model in a database of its own that
a restore left behind the stream serves nothing until then, when it catches up. Nor does one that
waits for a rebuild, such as one whose rows are [from before
0.9.0](/personal-data/read-models/#rows-from-before-090): its queries, and every export that holds it,
are refused with `TENANT_FROZEN`, since the rebuild is a write. So upgrade, and let it be rebuilt,
before you freeze. Code that [marks a column](/personal-data/read-models/#a-column-marked-later) and
starts on a frozen tenant serves the read model, with `null` in the column unless it is `clear`, and
rebuilds it once the tenant is unfrozen. Bounda's own migrations still run on a frozen tenant: they
change the tables' shape, never what a row means, so an export reads the same before and after.
`bounda restore` refuses a frozen tenant, and keeps the fence the database holds whatever the copy's
says. `forgetTenant` still forgets a frozen tenant, which then stays forgotten.

`unfreezeTenant` lowers the fences the other way round: the tenant key store's record first, then
the database's, each read model's, and the forget ledger's last, so an intention never lands in
the ledger while the database would still refuse its commit. Then it writes the declarations of
recipients the record holds, oldest first, so none overwrites a later one, and removes them from
the record. It resolves once every one is lowered and written; calling it on a tenant that is not
frozen writes what a thaw cut short left and lowers nothing. Each declaration is written once,
whichever instance writes it: in one transaction with its claim in the inbox, as a policy's
handler runs once for an event. An instance that stopped before the thaw leaves nothing behind,
and a thaw cut short leaves the rest to the next start, which writes them before its own
declaration, or to the next pass of any instance.

The record is the freeze's own account, kept apart from the database, so a copy restored by hand,
which brings back the fence it held, does not lift it: while the record says the tenant is frozen,
a start, each pass of an instance that runs a worker and each look of one that does not raise
again the fence of any database of the tenant that shows it open, the ledger's first, as a freeze
raises them, and log it. A forgotten tenant's
database is settled again the same way, from its fence. See
[Limitations](/reference/limitations/) for the moments before.
