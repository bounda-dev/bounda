---
title: What the forget ledger records
description: Each kind of entry and its fields, and what a ledger of your own has to keep.
---

The [forget ledger](/personal-data/forget-ledger/) holds one entry per forgetting, and one per
change of a person's restrictions, redaction or disclosure. Read this page to know what it keeps
about a person who was forgotten, or to write a ledger of your own.

It is a suppression list: the one thing about a forgotten person that has to outlive their data. So
an entry holds ids, names, a time and fingerprints, and no field of theirs.

Beside the entries, it keeps [each declaration the database
accepted](/personal-data/changing-the-declaration/): what every category keeps, and which fields
your app marks as personal, by their names in the code. Those say nothing of any person.

```json
{
  "personId": "c-42",
  "eventId": "019a3f2c-…",
  "forgottenAt": "2026-11-01T03:00:00.000Z",
  "reason": "requested",
  "categories": null,
  "fingerprints": ["…"],
  "actor": "ops-ana"
}
```

## The fields of an entry

| Field | What it is |
| --- | --- |
| `personId` | The person's id |
| `eventId` | The id of the event the entry stands for, such as its `PersonalDataForgotten`. A disclosure has no event: its id is made from the person, the recipient and the category |
| `forgottenAt` | That event's time, in ISO 8601, or when a disclosure was first recorded |
| `reason` | Why the person was forgotten: `requested`, `objection` or `retention`. `requested` on an entry of any other kind |
| `categories` | The [categories](/personal-data/categories/) the forgetting asked for, `null` for the person as a whole. `null` on an entry of any other kind |
| `fingerprints` | Check values of the keys in force the forgetting covers, and of those a [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise) replaced by them. A fingerprint opens nothing, and names nothing once its key is gone. An entry from before they were recorded has none, and any key matches it |
| `actor` | Who asked for it, by the id [`as`](/concepts/ids-causation-and-correlation/#who-acts) gave them. Missing when nobody was named |
| `restriction`, `redaction`, `disclosure` | What the entry records when it is not a forgetting, [below](#the-kinds-of-entry) |
| `committed` | `false` on an intention, until its commit is copied. Missing on an entry that committed |
| `waitsForLift` | `true` on the intention of a forgetting a policy or a process asked for, which [waits for a restriction](/personal-data/forget-ledger/#when-a-commit-never-happens). Missing on any other |
| `outcome` | On a forgetting that committed, the categories it forgot (`forgotten`), and those it left something kept of (`retained`). A restored copy does the same again, whatever the declaration says by then: what it kept stays kept, though its retention is shorter now, until the database ended it or the days it had then are over, but for [a few fields changed since](/guides/backups/#the-code-to-start-on). Missing on an intention, and on an entry from before it was recorded |
| `reached` | On an intention, where the database stood when it was written: the `position` of its newest event and its restore `generation` |
| `appliedAgain` | On an entry that stands for another, [that one's id and time](#an-entry-that-stands-for-another) |
| `endedMoves` | On a forgetting whose keys sealed values [a move of their field had ended](#what-a-move-had-ended): each of those moves, and what held the values |
| `origins` | On a forgetting whose keys sealed values that [were somewhere else before](#where-its-values-were-before): under which keys, or in the clear |

## The kinds of entry

| Entry | What it adds | Written |
| --- | --- | --- |
| A forgetting | `categories`, `fingerprints` | Before it commits |
| A restriction | `restriction`: the event that records it, with its payload of ids, grounds, categories and times | Before it commits, as it was asked. Once committed, as its event says it |
| A lift of restrictions, or its announcement | `restriction`, the same way | Once it commits |
| A redaction | `redaction`: the events and fields asked for, ids and names alone | Before it commits |
| A refused redaction | `redaction` with no event, which withdraws the intention. Its id is the intention's with `:refused` added, its time a millisecond later | Once the redaction is [refused](/personal-data/correcting/) |
| A disclosure | `disclosure`: the `port`, its `implementation`, the `recipient`, its `country`, what each law said of it then (`laws`), and the `category` | Before the port is called, the first time alone. It stays `committed: false` |

See [restrictions and restores](/personal-data/restrictions-and-restores/) and
[disclosures and restores](/personal-data/recipients-over-time/#disclosures-and-restores) for what a restore
does with each.

### Forgetting someone again

Committing an entry again forgets what that forgetting asked for, and no more:

- a withdrawn consent again, never the person as a whole;
- not what an [erasure exemption](/personal-data/categories/) kept, such as invoices a legal
  obligation keeps, while their retention runs;
- the data it names alone, for a retention's end of what an earlier forgetting had kept, even once
  the person was restricted: the database held it no more by then.

### An entry that stands for another

`appliedAgain` names the `eventId` and `forgottenAt` of another entry, which this one is read as.
This one has an id of its own and the time it was made. Two things write one:

- an entry [applied again by hand](/personal-data/moving-the-ledger/#entries-no-app-applies), whose
  record goes to the ledger before it commits;
- an entry [copied while it
  waits](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own), so a store that
  erases entries on its own does not lose it.

It comes with `committed: true` when the ledger had read that entry committed.

### What a move had ended

Mark a field in [another category](/personal-data/changing-the-declaration/) and a value already past
its days in the old one is destroyed, not moved. That writes no entry of its own. The key the value
leaves is past its days too, and the entry of its forgetting names the move in `endedMoves`:

| Field | What it holds |
| --- | --- |
| `acceptedAt` | when the database accepted the move |
| `category` | the category it took the field from |
| `records` | what held the values: an event's id, or an id derived from what a command was scheduled under |

A database restored from before the move ends the same values when it reads that entry, whatever
category the code marks the field in by then, and leaves alone any other the move took on. An entry
without `endedMoves` reaches only what its keys seal where each field was at `forgottenAt`. The
entries of a person name 10,000 records at most: a restored database keeps the rest longer.

It ends only what it would have ended itself. A database that accepted the move goes by its own
walk, so an older backup started beside the one in production takes nothing from it. In a restored
one, a value its own walk took on stays, and so does one whose person was active there meanwhile, as
it was within its days by what that database knows.

Only the database that accepted the move names it. One that learned of the move from the ledger, as
that backup does, ends its own values and writes the entry without `endedMoves`.

A restore made before that entry is in the ledger, seconds after the move unless the ledger is down,
does not learn what the move ended.

An entry does not say which database wrote it. A backup started beside the one in production accepts
the move itself when the ledger does not hold it, as when it was down while production moved the
field, or when production never ran that code. The backup then names what it ended, a value of a
person active since it was taken included, and an older backup restored later ends that value too.

### Where its values were before

A value takes a new key when its field moves to another category, and its first one when you
[mark a field](/personal-data/marking-later/) that events held in the clear. A backup from before
that still holds it where it was, under a key the forgetting never named. So the entry says where the
values of its keys had been, in `origins`:

| Field | What it holds |
| --- | --- |
| `category` | the category of the key that sealed the values when the person was forgotten |
| `field` | the id of their field, such as `event:customer.Ordered:address`: names of your code, never a value |
| `from` | the fingerprints of the keys that sealed them before, however many moves ago, and `null` for the ones held in the clear |

A database restored from such a backup does to those values what the forgetting did, whatever
category the code marks the field in by then: it destroys them, or keeps them when the entry's
`outcome` says the category was kept. The rest of what the same key seals there stays. An entry
without `origins` reaches them only where the marks the database accepted tell they went. A few
fields that changed again since may end otherwise: [check them](/guides/backups/#the-code-to-start-on)
before you serve the copy.

- **Only the database that accepted the move names it**, as with `endedMoves`.
- **For what the retention ended**, the restored database goes by its own days too: a person active
  there meanwhile keeps their data.
- **For a value it holds in the clear**, a database in which the app wrote anything after the person
  asked to be forgotten is left as it is, since nothing in the clear tells whose data is new.

A person forgotten before you marked anything had no key to name. Their entry has empty
`fingerprints`, and a restored database that finds a field marked since destroys what it held of them.

### What a move had kept

A restored database knows of a person's activity up to its backup. By that alone, the value of a
customer who came back since looks past its days at a move that production made with them active. So
the mark of how far the walk of a field went also tells, once one process walked it from its first
value to its last, what that walk ended: whether any of the values were of that field, and a digest
of them all. The restored database keeps a value production moved on:

- when the walk ended none of that field;
- when it ended some, and the entries that name them add up to the digest, a value none of them
  names;
- when nothing tells, as after a walk that a restart or an upgrade cut in two, a value that was within its days at
  each move production made, by the category it was in then and the activity the backup knows of.

Any other is judged as of the move that takes it where the code marks it, and so is a value from
before an [upcast](/guides/changing-events/) renamed its field. Only the database that accepted a move
tells what its walk ended: one restored from before it may lack values that production ended.

None of this is applied to a person who was ever forgotten for any reason but the retention, as when
they asked or objected. That may have ended a value before the move, whose walk then tells it ended
none.

Two cases keep a value that should have ended, and neither ends one that should be kept:

- **A backup started beside production mid-move.** It was made after production accepted the move and
  before its worker moved the first value, so it ends that walk as its own, and production stopped
  before its own walk ended. An older backup restored before production runs again keeps a value that
  production had ended and the first backup had not, such as one of a person whose restriction was
  lifted in production alone.
- **A backup used apart from production for a while, under the code from before the move.** Started
  later under the new code, it takes what was written in it alone for a value production moved on.

## A ledger of your own

Write one with `defineForgetLedger` when no adapter reaches the store you want:

```ts
import { defineForgetLedger } from "@bounda-dev/core/config";
import { openLedger } from "./ledger.ts";

const store = defineForgetLedger(
  ({ env, tenant, keepForMs }) => openLedger({ url: env.LEDGER_URL, tenant, keepForMs }),
  { location: "eu" },
);
```

`create` runs when the app starts and returns a `ForgetLedger`, whose types are in
`@bounda-dev/core/adapter`. It receives:

| Argument | What it is |
| --- | --- |
| `env` | The host's environment: `process.env` in Node, the Worker's bindings in a Durable Object |
| `tenant` | The tenant the app serves, `default` for an app that names none. Keep its entries apart from every other's |
| `keepForMs`, `reconcileEveryMs` | `keepFor` and `reconcileEvery`, in milliseconds. `keepForMs` is `undefined` when no `keepFor` is set: entries then stay until `clear` |

A `create` that throws fails the start. Read your settings there, and open what the ledger needs
lazily: the runtime tries the ledger's own calls again. `location` and `safeguard` are for
[transfers](/personal-data/transfers/).

### The store has to be strongly consistent

Every write the ledger accepted, an entry, a mark, a fence, a prune or a clear, shows to the next
read that starts after the write resolved, whatever instance, process or connection reads.

The reconciliation reads past a cursor and never looks below it again. An entry a read shows late,
however briefly, is never applied again after a restore, and a person the restore brought back stays
readable.

- **An eventually consistent key-value store** cannot keep a ledger, whatever delay it would
  declare.
- **Nor can a replica** read before it caught up. Point a database's ledger at its primary.

A ledger that sets `visibilityDelayMs`, or has no `readLanded`, fails the start with
`ConfigurationError`, and its type refuses both.

### What it has to do

| Member | What it does |
| --- | --- |
| `append(entries, { landedAfter })` | Adds the entries, one per `eventId`. Appending one again changes nothing, but for an intention appended as committed, [below](#what-it-keeps-of-an-entry) |
| `read({ after, personId, limit })` | Returns entries in the order of `forgottenAt`, then of `eventId`, both compared by code point. Given a `personId`, that person's alone, which a lift reads for the restrictions asked of them, and a restored copy for each forgetting it lacks. A ledger that ignores it still works, and is read whole instead each time |
| `readLanded({ after, limit })` | Returns entries in the order the ledger took them, each with [`landed`](#the-order-entries-land-in) |
| `readMark(name)`, `raiseMark(name, { value, raisedAt, ended, endedOwn })` | Keep marks: numbers whose highest only goes up, each with the time the runtime raised it at. `readMark` returns every value with each time it was raised, the highest first and each value at its earliest time first. `ended` and `endedOwn`, both optional, are [what a walk ended](#what-a-move-had-kept): return them as raised, and neither from then on for a value raised again at the same time with others, or without |
| `clear()` | Removes every entry and mark of its tenant, and leaves its fence. The runtime calls it once the tenant is [forgotten](/personal-data/forgetting-a-tenant/) and every recipient told. It resolves `true`, or `false` when it removed part only, and is then called again at the next pass |
| `fence` | The tenant's [freeze](/personal-data/freezing-a-tenant/) or forgetting in this store, a `TenantFenceStore`, [below](#the-fence) |

These are optional:

| Member | What it does | Without it |
| --- | --- | --- |
| `prune({ before })` | Removes the entries older than a time, and resolves to how many, which the access log records | The ledger has to [erase each entry itself](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own), `keepForMs` after its `forgottenAt` |
| `tenants()` | Lists every tenant whose entries the store holds, in code-point order | `bounda forget-ledger prune --all-tenants` cannot list them, and says so. Prune each tenant by name |
| `storeId` | Tells the store: the same, compared with `===`, for every ledger opened over it, whichever tenant. Such as the name of its database, never a secret. As text it also tells a copy of the store from the store it was copied from | Each definition is a store of its own |
| `forTenant(tenant)` | Returns a ledger over its own store for another tenant, whose entries it keeps apart, with the same `storeId` | Entries a tenant left in a store its definition no longer opens for it cannot be [listed, pruned or applied](/personal-data/ledger-upkeep/#a-store-for-each-tenant) |
| `pruneMarks(name, before)` | Removes the values of a mark raised before a time, but the highest of them | The ledger may keep the highest value alone, with the time it was first raised. It then counts one restore fewer after two instances count with one number |
| `close()` | Releases what the ledger holds open, when the app stops | Nothing is released |

A definition that opens another store depending on the tenant has to give its ledgers a `storeId`
and a `forTenant`.

The runtime uses the marks to tell a copy [restored while the app was
stopped](/personal-data/restores/), and the ledger's store from every other.

### What it keeps of an entry

It keeps every field as appended, and adds none of its own. The reconciliation decides by them, the
reason, the fingerprints and who asked for it included. A field Bounda does not know reads as one a
later version wrote, and its entry then waits for that version.

| Field | What to do with it |
| --- | --- |
| `committed` | Keep `false` until the same entry is appended without it, in the same call or a later one. From then on it reads committed, whatever is appended again |
| `restriction` | Take the one of the entry that turned it committed, when that names one: it says which announced lifts the restriction called off as it committed, which its intention could not. Nothing else of what is appended again changes |
| `outcome` | Take the one of the entry that turned it committed, and keep it from then on. Without it a restored copy judges the forgetting by the rules it knows, and in doubt keeps the data |
| `reached` | You may drop it once the entry is committed |
| `waitsForLift` | Keep it at least until the entry is committed. Without it the reconciliation forgets someone who asked you to keep their data |
| `origins` | Keep it as appended. Without it a restored copy may keep data the person asked you to forget. Read it back with `keyOriginsOf`, which returns `null` for one it cannot read |
| `disclosure` | Keep its `laws` as appended, never derived again. Read it back with `ledgerDisclosureOf`, which returns `null` for one it cannot read, one stored before disclosures kept their `laws` included |
| `appliedAgain` | Keep it as appended, its `committed` when `true` included. Read it back with `ledgerAppliedAgainOf`, which returns `null` for one it cannot read |

**Never read a `null` as an entry without that field.** Without its disclosure an entry would be a
forgetting of the person as a whole, and without `appliedAgain` it would not be the entry it stands
for.

- For a disclosure, fail the read rather than leave the entry out. The one exception is an entry
  stored before disclosures kept their `implementation`: remove it.
- For an `appliedAgain`, fail the read, as a ledger in a database does, or leave the entry out.

### The order entries land in

`landed` says where the ledger took the write that left the entry as it reads now. Each write gets a
value that is:

- past every value the ledger gave a write before;
- past the `landedAfter` its `append` was given, the highest landing the database has read;
- no lower than the time the write landed, in milliseconds, times `LANDED_PER_MS`.

An entry turned committed lands again. One appended again unchanged stays where it landed.

The reconciliation reads the ledger by landing alone, never by time, so a write that lands late is
read however old its time.

### The fence

- Once the fence is raised, `append` and `raiseMark` reject with its error, which `fenceError`
  makes, and write nothing.
- `set` resolves once the writes under way have ended. `nextFence` says what it leaves: `forgotten`
  is final.
- Given `{ expected }`, `set` leaves the fence asked for, its `token` kept, only while the fence
  stands as expected, token included. It compares and sets in one atomic step, which [freezes on
  several instances](/personal-data/freezing-a-tenant/) rest on.
- A ledger several instances write checks the fence in the same atomic step as the write, a
  transaction or a compare. One only the tenant's own writer writes may check it in that writer.

### Helpers and the test

`@bounda-dev/core/adapter` exports what you need:

| Export | What it is for |
| --- | --- |
| `byForgetLedgerOrder`, `byLanding` | Sorting what `read` and `readLanded` return |
| `LANDED_PER_MS` | The units of `landed` in a millisecond |
| `ledgerDisclosureOf`, `ledgerAppliedAgainOf`, `keyOriginsOf`, `forgottenReasonOf` | Reading back what you stored. `forgottenReasonOf` reads a reason it does not know as `requested` |
| `forgetLedgerCarryAge` | [The age](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own) an entry that waits is copied at |
| `fenceError`, `nextFence` | Keeping the fence |

`forgetLedgerContract`, from `@bounda-dev/core/adapter/testing`, is the test your ledger has to
pass. One of its cases reads a write back at once from a ledger opened anew.
