---
title: Changing the declaration
description: What happens when a retention, a legal basis or a category changes after data is stored, and why nothing is destroyed until you accept it.
---

A category's retention, basis, condition or claim can change at any time, and so can
[`runtime.personalData.retention`](/personal-data/retention/#inactivity), the default category's. What keeps data for longer
applies at once, to everyone. What keeps it for less destroys nothing until you accept it, since a
key destroyed never comes back: a typo in a retention, or a basis edited in a refactor, would take
with it what the law asks you to keep.

Each database keeps the declaration it last accepted, in `bounda_accepted_declaration`. While the
code declares something else, data is destroyed only when both allow it: the retention waits for the
later of the two ends, and a forgetting, one the [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it)
applies again after a restore included, keeps what either exempts. A start compares them, category
by category:

| The change | What happens |
| --- | --- |
| Keeps as long or longer, under as many exemptions | accepted by the start |
| Of a category nobody holds a key in, or of the default one before any event is stored | accepted by the start, and waits once an instance of the previous code, still running, stores some |
| A shorter retention, such as `6y` to `30d` | waits |
| An [exemption](/personal-data/categories/) dropped, such as `legal-obligation` to `contract`, that keeps the category past a forgetting, an [objection](/personal-data/forgetting/#after-an-objection) or [the tenant's](/personal-data/forgetting-a-tenant/) | waits |
| Keeps longer in one way and for less in another | the longer part is accepted by the start, and the rest waits |
| A law added to [`laws`](/personal-data/categories/#the-laws-the-app-is-under) that does not let a category outlive a forgetting it outlived | waits, the law with it |
| A tenant [put under fewer or other laws](/personal-data/laws-per-tenant/#changing-a-tenants-laws), where a category is then kept for less | waits, in that tenant's database |
| A law added that ends nothing kept | accepted by the start |
| A law removed | nothing to accept; what it alone required kept waits by its category |
| Every law replaced by others | each new one is judged against what the database accepted each category kept, and waits with what it ends |

Months against days are compared by their shortest and longest, so `1mo` to `30d` waits too. A start
that leaves something waiting logs a warning that names the categories, and
[`bounda status`](/reference/cli/operations/#bounda-status) lists them. See what waits and whose data it would
destroy, writing nothing, and accept it:

```bash
bounda personal-data changes
bounda personal-data changes --apply --actor ops-ana
```

```
declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply
  invoices  kept 30d instead of 6y, no longer kept past a forgetting on request, an objection or the tenant's (in force since 2026-03-01T00:00:00.000Z)
    once accepted, destroys the data of 12 persons now, telling customer.billing.stripe of 9; that of 2 restricted persons once their restriction is lifted
```

`app.personalDataChanges()`, `app.previewPersonalDataChanges()`, which counts, and
`app.acceptPersonalDataChanges()` do the same from code, on every client, so a Worker can answer
them too:

```ts
const waiting = await app.personalDataChanges();
// [{ category: "invoices", acceptedAt: "2026-03-01T00:00:00.000Z",
//    retention: { accepted: "6y", declared: "30d" },
//    erasedBy: ["requested", "objection", "tenant"], moved: null, laws: [] }]
const { changes, behind } = await app.previewPersonalDataChanges();
// [{ ...waiting[0], persons: 12, restricted: 2,
//    recipients: [{ port: "customer.billing", persons: 9 }] }]
await app.as("ops-ana").acceptPersonalDataChanges();
```

- **The count is of the next passes.** It leaves out whose data goes later, as their retention ends
  or they are forgotten. For a field moved, it counts whoever loses its values once they move: whose
  retention in the category they go to has ended, or who was forgotten when that category keeps
  nothing past a forgetting. It reads every person the
  database holds, so call it before accepting, not
  on every request; and while `behind` is above `0` the worker has that many events to read before it
  knows when each person was last active, so the numbers may change.
- **Accepting destroys nothing itself.** The worker's next passes do, as they would for any
  retention that ended: each key goes with a `PersonalDataForgotten`, with `reason: "retention"`,
  and the recipients of what it held are told. What a forgetting kept goes named in `expired`. What a
  [restriction](/personal-data/restricting/) holds waits until it is lifted: any of the person's for
  `runtime.personalData.retention`, and for a category's retention one that covers the category.
- **Accept once the new code runs everywhere.** An instance of the previous code goes on keeping what
  it declares, and one that starts after you accepted makes the database accept its longer
  declaration again, so the change waits once more. Nothing is lost either way.
- **Each database accepts on its own.** `--all-tenants` goes through every tenant that holds
  personal data. A [frozen](/personal-data/freezing-a-tenant/) tenant accepts nothing, and rejects with
  `TENANT_FROZEN`.
- **A restore does not bring an earlier one back.** The forget ledger keeps every declaration
  accepted, by you or by a start, so a copy of the database takes the last one as it starts: what you
  accepted is not asked again, and what earlier code widened since waits again. While that cannot be
  read of the ledger, or the database cannot take it, nothing is destroyed: an app does not start,
  and one that runs rejects a `forget` and leaves the retention for later. What you accept is
  recorded there first: when the ledger does not take it, the call rejects with
  [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable) and nothing is accepted. Without a ledger,
  [what the copy accepted](/reference/limitations/) is in force.
- **The ledger lists the names of your fields.** With each declaration it keeps the name of every
  field that is or was marked, such as `event:customer.CustomerRegistered:address`, and no value of anyone's.
  A copy from before you marked a field finds by them what your database did of it, though the code
  has renamed it since. They stay as long as the ledger does.
- **Make an objection again once accepted.** One [upheld](/personal-data/forgetting/#after-an-objection) while the change waits
  keeps what the accepted declaration exempts, until its retention ends. After accepting, call
  `forget` with `objection: true` again for whoever objected meanwhile.
- **A field's category is part of it.** The database also keeps the category it accepted each
  field in, so a field [moved to a category](#changing-a-category) that keeps less waits as a change
  of its own, listed under the category it moves to with `moved: { from, fields }`, and `moved:
  null` for a change of the category itself.
- **The laws are part of it.** The database also keeps the [laws](/personal-data/categories/#the-laws-the-app-is-under)
  it accepted the app under, each with when. A law added that does not let a category outlive a
  forgetting on request, or after an objection, that it outlived under the laws accepted waits with
  that category: the change names it in `laws`, `bounda personal-data changes` lists the change under
  `+` and the law's name, and accepting the change accepts the law. `laws` is empty for a change of
  the category's own declaration. The date of a law is when the database first accepted it and never
  moves: a law the code no longer declares stays among those accepted, so an instance still on the
  code before it changes nothing, and declaring it again asks nothing of the law itself. What the
  app is under is what the code declares. A copy restored holds the laws it had accepted and takes
  the others as it starts, at its own date: what they ended is in the forget ledger with the rest,
  and is not asked again.
- **What people are told follows what is kept.** The [export](/personal-data/exporting/) describes
  each category as the code declares it, and its `keptUntil` and `restrictedUntil` say when the
  runtime forgets what it holds, under both.
- **Forgetting the tenant asks too.** [`forgetTenant`](/personal-data/forgetting-a-tenant/) refuses while a category
  that left `legal-obligation` waits, as it does before the change, unless `despiteLegalObligations`
  says otherwise.

## Changing a category

A category no field is marked in any more is [retired](#retiring-a-category), not removed from the
file.

A field moved to another category, or out of a category into the default one or back, is sealed
anew under the person's key of its new category by the [backfill](/personal-data/marking-later/), in every
event, process state, scheduled command and dead letter that holds it: the marks changed, so the
worker walks the stream again, opens each value sealed under a category its field is no longer in
and seals it under the right one. A value takes what happened to it along: in force, it stays in
force, whatever was forgotten of the new category before the field was in it; kept by a forgetting,
it stays kept, read only by a query that [names a basis](/personal-data/read-models/#what-a-forgetting-kept), and its
retention goes on from when the person was last active. Move a field straight to where it ends: if
it goes through another category and back, what that one holds in force of the person may end as kept
too.

A value whose retention had already ended in its old category when the database took the field in
the new one does not start the new one's: the worker destroys it as it gets to it, rather than
leaving it to the next pass of the retention, which would no longer reach it. What counts is when
the move was accepted, by a start or by `bounda personal-data changes --apply`, not when the worker
gets there: a worker that was stopped past the retention ends the value, a walk that reaches it late
moves it all the same, and a [restored copy](/personal-data/restores/) judges by that time too, which
the forget ledger tells. Its key stays until the retention forgets it, with its
`PersonalDataForgotten`. A restriction of the old category, or activity of the person the retention
has not recorded yet, moves the value as before, since the retention would end nothing of theirs
there, and so does a move that waited for you to accept it, as the old category kept it as long as
the new one meanwhile. This is judged per stored value: where an upcast makes one field of two
stored in categories of their own, the half past its days ends and the other moves.

A copy ends what a move had ended in the database, wherever the field is by then: the [forget
ledger](/personal-data/ledger-entries/#what-a-move-had-ended) names the move once the key the value
left is forgotten. It also ends what a forgetting ended after the move, though the copy holds it
where it [was before](/personal-data/ledger-entries/#where-its-values-were-before), or in the clear. It keeps what the database [moved on](/personal-data/ledger-entries/#what-a-move-had-kept),
though the person was active only after the backup. One from before a walk took the field's values from `census` to `contact`, restored
once the field is back in `census`, ends what the database ended in `contact`. A copy restored
without the forget ledger cannot tell when the database accepted the move, and judges it as of its
own start, as a worker stopped since the backup would: what was past its days by then ends, where
the database may have moved it.

Once the database takes the field in its new category, forgetting the old one no longer reaches the
value, and forgetting the new one does, even before the worker gets to it: a forgetting, the
retention's included, first moves the values of the person it reaches, those a scheduled command or
a dead letter holds, and those an event in an older shape holds under a name an
[upcast](/guides/changing-events/) changes, too. A value an upcast makes several fields of goes to
the category that keeps it most of those the forgetting, or the retention that ended, does not
reach, so what one of them is kept for outlives the others, for consent as for law: with `contact`
forgotten, the field marked in `offers` lives on there. A category counts there only while it keeps
the value: not once its days are over, nor the one of a public task after an objection. The value
may still be lost with one field though another keeps it, if the app stops before the reseal of
[the tenant's key](/personal-data/rotating-keys/) is `complete` and is back only once the days of
the field the value is stored under are over. Before you forget someone, accept what waits and go
on once [`bounda status`](/reference/cli/operations/#bounda-status) says the backfill is
`caught up`: each field is then sealed on its own. What the law keeps where the value is stays there, kept,
when none of its fields goes to a category that keeps it as much. The fields the
forgetting does reach read as forgotten once the worker seals each in its own category, and one
whose move waits for you waits on. While any of them waits, the event keeps the whole value there,
so a field that was forgotten, or whose own retention ended, can still be read until you accept the
move, or until that category's retention ends: 6 years, if an invoice keeps the other. One whose own
retention ended while it waited may be read after you accept too, for as long as its new category
keeps it: [redact](/personal-data/correcting/) it if it has to go. One the
[forget ledger](/personal-data/forget-ledger/) applies again after a restore goes by where the field
was when it was asked for, under the name it had then: what it destroyed before the move is
destroyed again, and what had moved by then stays. A field renamed to a name another value had in an
older shape, as two that swap theirs, is found by the name it is stored under, so let the worker
rewrite its events before you move it: until then, forgetting the old category takes it along. What
one keeps in a category the field left since for one that keeps less waits there for you, as before
the restore, unless you had accepted that move, or its retention had ended there by the time of the
move: the database held it no more, so the copy destroys it without asking.

A [remembered answer](/personal-data/forgetting/#remembered-answers) sealed under the earlier
marks, which may quote it, is erased, and a snapshot of its stream is dropped and folded again. A
value no key opens any more, its
person forgotten in its old category, stays as it is: it was forgotten already. Going back to
earlier marks walks the stream again too. An event of a [retired
type](/guides/retiring-events/#retiring-an-event-type) has no marks of today to move to: what it
holds sealed stays in the category it was sealed under.

A move to a category that keeps less, `invoices` kept 6 years by law to `contact` kept 30 days on
consent, destroys nothing until you [accept it](/personal-data/changing-the-declaration/), as a shorter retention
does:

```
declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply
  contact  takes customer.InvoiceIssued.address from invoices: kept 30d instead of 6y, no longer kept past a forgetting on request, an objection or the tenant's (in force since 2026-03-01T00:00:00.000Z)
```

- **Until you accept it, the values stay where they were.** The walk leaves the address sealed in
  `invoices`, which lets it go only once `contact` would too: the retention waits for the later end,
  and a forgetting keeps what either exempts. What `contact` holds of its own follows `contact`
  alone, as do the values written since under the new marks. A process that copies the address into
  its state meanwhile keeps it in `invoices` too, if its own field moves with it.
- **A field you mark meanwhile does not wait with them.** An event stored in an older shape stays in
  it while a value of it waits, and what it holds in the clear of a field you just marked is sealed
  there, in that field's category, so a forgetting reaches it at once. One an upcast joins to the
  value that waits goes where that one is until you accept the move. Two kinds stay in the clear
  until then, and the app logs a warning that names them: a value the upcast throws on once it reads
  `null`, and one that also gives a field you did not mark. Accept the move soon if you see it.
- **Once you accept it, the values move.** The worker walks back to them and seals them in
  `contact`, and from then on they live by its rules: they go once its 30 days from when the person
  was last active end. What a forgetting had kept goes at once, as `contact` keeps nothing past one;
  in a category that does, it is kept until the end of that category's retention.
- **A move to a category that keeps as much needs nothing.** The database takes the field in its
  new category at once, and what a forgetting had kept goes on being kept.
- **A move is judged from wherever the values still are.** Deploy a second move before the worker
  has walked the first to its end, and some values have yet to leave the first category: from
  `invoices` to `books`, and then to `contact`, it waits for what is still in `invoices` too, and
  lists one change for each. A category stops counting once a walk begun after the field left it
  reaches the end, with no event left in an older shape for another move that waits. A copy restored
  from before both moves, and started [on the code its database
  ran](/guides/backups/#the-code-to-start-on), ends up where the database did, but for the few cases
  that page tells you to check for: it first takes each value, those of
  scheduled commands and dead letters included, where the worker had brought it by then, as the
  forget ledger tells, and asks what the database asked, so what you had accepted is not asked again.
  So does a copy taken while the worker was still at a move it finished since.
  What a copy from before the field was marked at all holds in the clear is sealed there too. The
  ledger is told how far a walk went as it ends: one that is down then is told on a later pass,
  which the app logs, and a copy restored meanwhile judges those values where it holds them.
- **A category is held to what it declared before while values are on their way there.** Declare a shorter
  retention for `books` before the worker has brought it the values of `invoices`, or while their
  move waits, and it waits as a change of its own, for what `books` holds already too. The database
  knows which categories hold data, not of which field, so any data in `invoices` counts.
- **A redaction may have to wait for it.** An event stored in an older shape is written in its
  current one only once every value it holds may move. Until then
  [`redact`](/personal-data/correcting/) seals in the stored shape the fields that shape can give up
  alone, and refuses one that would [take another along](/personal-data/how-a-correction-works/#what-it-refuses-of-an-older-shape):
  the error names the move that waits. Accept it, or redact both fields. One the forget ledger
  applies again after a restore waits, and is applied once you accept the move.
- **The same holds for any move**: into or out of the default category, out of a [retired
  one](#retiring-a-category), or to a category that replaces one retired with it. An instance of the
  earlier code still running keeps writing the field where its code marks it, and one that starts
  again takes nothing back of what waits.
- **A field renamed in the same deploy waits too.** A field an event, a command or a process state
  gains while it loses one the database accepted is taken to hold what that one held, as an
  [upcast](/guides/changing-events/) may have renamed it: its move waits, and is listed under its new
  name.
- **A read model's column does not move with the field.** It is sealed in the category the read
  model marks it in, which a forgetting goes by while the move waits, and a rebuild projects it again
  from the event. What it copies of a value yet to move goes with the category that value is still in
  too, so what a forgetting kept there stays
  [restricted](/personal-data/read-models/#what-a-forgetting-kept). One in another category than the
  field [goes with the one the field left](/personal-data/read-models/#copied-from-another-category)
  likewise. In both cases, rebuild it once the
  field has moved.

A category a deploy adds is one the previous code does not know while the deploy rolls across
instances, so it cannot tell whether the new code keeps a key given in it. The store records every
category a key was ever given in, and every category a write it holds names: a restriction and its
lifts, a forgetting of a person or of a tenant, a redaction, a disclosure, a recipient's
declaration, one that waits in the tenant key store's record while the tenant is
[frozen](/personal-data/freezing-a-tenant/) included, and an entry of the forget ledger. An instance reads that
record when it starts: a category recorded then that the app neither declares nor retires refuses the start, as
[below](#retiring-a-category), and one recorded after the start is the new code's. Its keys are never taken by the previous code: a forget of a
person as a whole, and a tenant's forget whatever `despiteLegalObligations` says, fails with
[`SCHEMA_AHEAD`](/reference/errors/#schema_ahead) (`CategoryAheadError`, naming the category), forgetting
nothing; a reaction's `forget` tries again every `dispatcher.backoff.baseDelay`; the
[retention](/personal-data/retention/) holds the person to try again later and keeps what a forgetting kept in
that category; the forget ledger's reconciliation waits for the new code to forget again what
it forgot in that category, and a lift of a person's restrictions for it to commit first a change
of them the ledger holds in that category, all spending none of their attempts. A forget of other categories goes
ahead. Once the new code runs on every instance, the forget goes through: roll forward, never back.

## Retiring a category

A category the app no longer collects anything in still holds what it collected: values sealed in
events, kept by a forgetting under an exemption, or told to recipients. Retiring it keeps its whole
declaration, its basis, retention, purposes, contents, sources and exemptions, with `retired: true`:

```ts
// bounda.personal-data.ts
export const categories = {
  loyalty: {
    basis: "consent",
    retention: "730d",
    purposes: ["Run the loyalty programme"],
    holds: ["identifiers", "purchases"],
    sources: ["data-subject"],
    retired: true,
  },
  // …
} satisfies PersonalData.Categories;
```

- **Nothing new goes in it.** A retired category leaves `PersonalCategoryName`: a field marked in
  it with `personal` or `.personal`, an [automated decision](/personal-data/categories/) on it, a
  [recipient](/personal-data/recipients/) declared for it and a port whose
  [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns) names it
  do not compile, and
  the app refuses to start on them, recording nothing, for a project that skipped the type check:
  `<field> is marked personal in the category "loyalty", which bounda.personal-data.ts retired: mark
  it in a category in use`. `retired` takes `true` or nothing.
- **What it holds is kept as it says.** Its [retention](/personal-data/retention/#each-category-for-its-own-time) forgets
  each person's key in its time, its exemptions keep it past a forgetting, and `forget`, `restrict`
  and `unrestrict` take its name, as [`expectForgotten`](/personal-data/testing/) does: those name a category as
  `PersonalCategoryName | RetiredPersonalCategoryName`, both from `@bounda-dev/core`, and so does
  every runtime event, export and record that names one. The [export](/personal-data/exporting/)
  and the tenant export describe it with `retired: true`, and `bounda personal-data inventory`
  prints it as `loyalty (retired)`.
- **A port keeps being told to erase it.** A recipient that named it leaves it out of
  `categories` once it is retired, and the store keeps it in the port's declaration all the same: a
  port [declared late](/personal-data/recipients-over-time/#a-port-declared-late) is still presumed to hold it of
  every person whose data existed then, so a forgetting and the end of its retention keep telling
  the port to erase it. A port recorded as receiving it is told as any recorded one is.
- **What moved out of it.** A field moved from it to a category in use is sealed anew there by the
  [backfill](/personal-data/marking-later/), as for any move, once [accepted](#changing-a-category) when
  that category keeps less: once the walk catches up, what the retired category holds is what a
  forgetting kept, what a move that waits left there, and what events of [retired
  types](/guides/retiring-events/#retiring-an-event-type) sealed in it.

The entry stays in the file for good, as a retired event type's module does. The store records every
category a key was given in and every category a write it holds names, [as
above](#changing-a-category), and an app, a [rebuild](/guides/rebuilding/),
a `bounda forget-ledger prune` and a `bounda forget-ledger stranded` refuse to start on a database
that recorded one the file neither declares nor retires, with a `ConfigurationError` that names
each, forgetting nothing:

```
bounda.personal-data.ts neither declares nor retires categories the store has recorded: "loyalty". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions
```

An app refuses the same way a category that an entry of the [forget
ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) names and the database has yet to read: the ledger is kept
outside the database, so a forgetting or a restriction newer code recorded there before its commit,
or one a restore took back, would record its category only once the reconciliation applies it. So does a copy of
values the database had brought to a category while a move out of it [waits](#changing-a-category). The
message names them apart, `categories the forget ledger names in entries the database has yet to
read: "marketing"`. Every start reads those entries, so it reads the ledger twice; when it cannot,
it checks once its reconciliation has read the ledger, or, for a frozen tenant, at the thaw.
`applyAgain` (`bounda forget-ledger apply`) refuses with a `ValidationError`, before it applies
anything, an entry that names a category the app neither declares nor retires.

This code cannot tell a category it dropped, whose keys forgetting at once would destroy before
their retention and past their exemptions, from one that newer code in a rolling deploy declares and
keeps. A category the store never recorded, which no key and no write it holds ever named, may be
deleted from the file. A [retired event type](/guides/what-a-start-refuses/)
whose recorded marks seal in a category the file neither declares nor retires is refused the same
way.
