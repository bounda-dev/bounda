---
"@bounda-dev/core": patch
---

A person keeps the restrictions they had through a race between instances, a process that stops and a restore. Six ways one was lost, or a lift went ahead that should not have:

- Two changes committed in the opposite order of their instances' clocks were dated in that opposite order, and a restore of a copy from before both committed only the later-dated one again. A change is now dated at the clock's time, or the millisecond after the person's latest change when the clock of the instance is not past it: the `timestamp` of `ProcessingRestricted`, `ProcessingRestrictionLifted` and `ProcessingRestrictionLiftAnnounced`, `since` and `liftsAt` follow the order of the commits, where they followed each instance's clock.
- A `restrict` that added nothing and called off an announced lift, whose commit the ledger had read, was not committed again after a restore, and the lift it had called off was scheduled and went ahead.
- An `unrestrict` rejected with `ValidationError`, for naming categories of a person another instance restricted as a whole meanwhile, left its intention in the ledger, and the reconciliation committed it later: a lift announced and scheduled, or, with `notice: "given"`, the ground restricted meanwhile lifted.
- A change whose process stopped before its commit was committed by the reconciliation as it had been planned, over a change another instance made meanwhile and dated before it.
- An intention its change gave up, because another one overtook it, was committed later once the person's restrictions came back to what it had been planned on.
- After a restore, of an intention given up, the change that overtook it and the one planned again after it, none of which the ledger had read committing, only the last was left.

What an app sees now:

- A change given up for another, or refused in its transaction, is refused in the database and withdrawn in the forget ledger, with an entry that redacts no event under its id followed by `:refused`, as a refused redaction's is: nothing commits it later, on the database or on a restored copy. A ledger of your own takes those entries for changes of restrictions too, and the tenant export lists them. When the ledger does not take the withdrawal, the change still answers, a warning is logged and the reconciliation that reads the intention withdraws it.
- A restore commits again every change of restrictions the ledger holds, in the order the ledger took them, also one that changes nothing by then, where it skipped a change dated before one the copy held: the person's stream holds the event of each, and the person is left the grounds and categories they had, each since when, and the lifts announced of them, whichever commits the ledger had read. The `restrictions` of a restriction or a lift committed again are what the person holds on the copy once it commits, where they were what the ledger recorded, so the queries of its read models leave out what the person is restricted on there.
- A restriction whose process stopped before its commit, and that another change overtook, is asked again by the reconciliation of that database: a new `ProcessingRestricted`, with an id of its own, dated then, beside what the person holds, unless a lift of its ground was made or announced since. A lift or an announcement so overtaken is not committed. One that nothing overtook is committed with its id and time, as before.
