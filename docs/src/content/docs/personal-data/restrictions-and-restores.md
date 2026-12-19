---
title: Restrictions and restores
description: What a restored backup does to a person's restrictions, what a lift commits first, and what the forget ledger keeps.
---

This page says what becomes of a person's [restrictions](/personal-data/restricting/) when you
restore a backup, and what a lift commits first. You need it after a restore, or when a lift waits
or `unrestrict` fails.

A backup holds the restrictions of the moment it was taken. The [forget
ledger](/personal-data/forget-ledger/) keeps the changes made since, and the app makes them again on
the restored copy.

## What a restore brings back

You restore a copy, and the next
[reconciliation](/personal-data/forget-ledger/#what-the-runtime-does-with-it) commits again what the
copy lacks:

| The copy was taken before | Then |
| --- | --- |
| A restriction | The person is restricted again |
| A lift the ledger read | The restrictions that lift named are lifted again, and no other |
| An announcement the ledger read | The lift is announced again |
| A lift or an announcement the ledger had not read yet | It is not made again. The person stays restricted until you ask again |

Each change keeps its id and its time. How the person ends depends on what the ledger had read:

| The ledger had read | The person ends |
| --- | --- |
| Every commit as it returned | As the database was: the same restrictions, by the same changes, since the same time, and the same lifts announced |
| Only some | Restricted on everything the database answered, and maybe on more |

## What the ledger keeps

| Change | When it goes to the ledger |
| --- | --- |
| `restrict` | Before it commits, as a forgetting does, under the id and time its event will have, by the clock of the instance asked. Again once the ledger reads its commit, as that commit said it |
| A `restrict` that adds nothing and calls off no announced lift | Never |
| A lift, and its announcement | Once they commit |

**When the commit never happens**, because the process stopped in between:

- A restriction is committed by the next reconciliation, as it was asked.
- A lift or an announcement is not made again. In doubt the person stays restricted, and whoever
  asked, left without an answer, asks again.

**Who asked** is kept too, as `as` named them: in a restriction's entry before it commits, and in
every change's entry once the ledger reads its commit. A change committed later than its call names
them in `metadata.actor`, as the call would have:

- a restriction that a lift or the reconciliation commits after its process stopped;
- a change the reconciliation commits again after a restore;
- one [applied again by hand](/personal-data/moving-the-ledger/#entries-no-app-applies), over whoever
  applies it.

An entry that names nobody is committed again by nobody, or by whoever applies it by hand.

## What a lift commits first

Before it lifts or announces anything, `unrestrict` commits what the ledger holds of the person and
the database lacks. It reads the store in force and every [former
one](/personal-data/moving-the-ledger/). The worker does the same before it lifts an
announcement come due. They commit:

- the restrictions, read committed or only asked for;
- the announcements of a lift that the ledger read committed.

Those count from then on. A lift takes the restrictions with the rest, and an announcement names
them. A lift come due finds the restriction that called it off, or the announcement that put it off.
So a restored copy lifts nothing too early, even when its worker runs before the reconciliation has
read the ledger, or while that fails.

### When a lift waits or fails

| What it meets | `unrestrict` | The lift come due |
| --- | --- | --- |
| A store of the ledger that cannot be read | Fails with [`ForgetLedgerUnavailableError`](/reference/errors/#forget_ledger_unavailable) | Waits until every store answers |
| An entry of the person that records what only newer code knows | Fails with [`ForgetLedgerEntryAheadError`](/reference/errors/#schema_ahead) | Waits for that code |
| A change of their restrictions the database lacks, of a category the app neither declares nor retires | Fails with [`CategoryAheadError`](/reference/errors/#schema_ahead) | Waits for that code |

- **A store that does not answer stops every lift, of any person.** Only reading it tells whether it
  holds anything of them. A lift announced there would otherwise stand over a restriction committed
  without it.
- **Waiting spends none of the lift's attempts**, and it is never given up for it. A store that does
  not answer shows in the error each round logs and in `status().forgetLedger.held`. What only newer
  code knows shows in its `waiting`.
- **A store that will not answer again** keeps it waiting until you take it out of
  `formerForgetLedgers` ([moving the ledger](/personal-data/moving-the-ledger/)).

## Restricting while something else commits

- **Another instance restricts on the same ground first.** Both restrictions stand. Each commits as
  it was asked.
- **A lift is announced on its ground meanwhile.** The restriction calls off the lifts announced by
  the time it commits, with those it found when it was asked.
- **A lift commits the restriction and takes it, or announces its lift, before `restrict` commits
  it.** `restrict` asks it again, under a new id: adding wins.
- **The tenant is frozen when it asks again.** `restrict` rejects with `TenantFrozenError`, as any
  does during a freeze. The reconciliation commits what it asked again once the freeze ends.

## Restrictions left to a later pass

Some restrictions are known to the ledger only as they were asked: it never read their commit. It
may also know one only by the record of its application by hand, or by a copy of it, that does not
say it was read committed.

Each calls off the announced lifts it finds on its ground that do not name it. So a reconciliation
commits them last, and only in a pass that:

- read every store through;
- failed in nothing;
- left none of the person's announced lifts for later.

Any other pass leaves them to the next, and
[copies](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own) them meanwhile as it copies any
entry it leaves.

**Until then the app treats the person as not restricted by them.** That lasts while a store does
not answer, or while such a lift waits for newer code. The error each round logs,
`status().forgetLedger.held` and its `waiting` show it. Take a store that will not answer again out
of the configuration ([moving the ledger](/personal-data/moving-the-ledger/)).

## How it works

**The order of a pass.** No clock decides it:

1. Every change the ledger read committed that the copy lacks, in the order the ledger read them.
2. The restrictions known only as they were asked.

The second group waits because a lift announced before one of them may be missing: in a store that
did not answer, as the change the pass could not commit, or left for later. A lift is left for newer
code that knows what it records, or, as a copy just made of it, until it is a minute old.

**What the person ends with.** Their restrictions and scheduled lifts are what the changes of their
stream say, in whatever order it holds them:

- A restriction committed again after the lift that took it makes none of the restrictions that lift
  named.
- One committed again after an announcement that names it leaves that lift standing.
- One calls off again every lift its commit called off, whichever of the two the ledger read first.
  That includes a lift announced between its request and its commit.
- Two announcements of a ground and category, neither of which saw the other, both stand. The lift
  comes when the later one says, of what both named.

**What a repeated event says.** It keeps its id and its time, and tells anew what it found.
`callsOff`, and the `restrictions` a restriction or a lift leaves, are those of the copy it is
committed on. They may differ from what the event of the same id said before, and so may the order
of the person's events.

**Entries from before changes named what they change** have no `callsOff`, `lifts` or `replaces`.
They are committed again in the shape of today's events:

| The entry | What it does |
| --- | --- |
| A restriction | Calls off the announced lifts it finds on its ground, as any committed again |
| An announcement | Names nothing, and lifts nothing when due, as on the database it was made on |
| A lift, which took every restriction that matched it | Takes those of its grounds and categories made by its time, whichever change made them |
