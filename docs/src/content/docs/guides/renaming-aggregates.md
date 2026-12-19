---
title: Renaming aggregates and processes
description: Rename or retire an aggregate or a process whose streams are already stored.
---

The name of an aggregate or a process is stored with each of its streams, so a new folder name alone
would leave the old streams behind. One line in the module ties the two together.

## Renaming an aggregate or a process

Every stream carries the name of its aggregate, and every instance of a process the names of its
aggregate and its own. To rename the aggregate `order` to `purchase`, rename its folder and list
the name it had in `formerly`, in its `state.ts`, with the field its commands read the id from:

```ts title="app/domain/purchase/state.ts"
export const initialState = { status: "new" };
export const aggregateId = "orderId";
export const formerly = ["order"];
```

Without `aggregateId`, its commands would read the id from `purchaseId` from now on, so `bounda
generate` and a start refuse a `formerly` without it. A `state.ts` without `initialState` keeps the state
[inferred](/guides/project-layout/). A process is renamed the same way: rename its folder and
export `formerly` from its `index.ts`, with the keys it had (`formerly = ["orderPayment"]`).

- **The streams stay where they are.** The store keeps each stream, its snapshot, its kinds of
  event and their [marks](/personal-data/) under the identity of its lineage, and every
  command, handler and projection sees it under the name it has now: no event is rewritten. The
  identity is the name the streams were first stored under: the first start that records the
  lineage takes the one of its names the store already holds streams under, a process's by the
  streams of its instances, or the first name in `formerly` while it holds none, and every later
  start keeps it. Code from before the rename, still running during a rolling deploy, writes the
  same streams, and the store serialises the two as it does any two writers of one stream.
- **The same rules as for events.** `formerly` lists the names oldest first, as camelCase keys
  (`order`, `orderPayment`); a name is current or former, never both; two aggregates, or two
  processes of one aggregate, never claim one; a retired one's name is not taken again, nor is a
  process's former or retired key by a policy of its aggregate. `bounda generate` and a start
  refuse the same, in the same words.
- **A process keeps its state's history.** Its [`state.upcast.ts`](/guides/stored-state/#a-processs-state) moves with
  its folder and reads every state its instances stored under a key the process had, whatever
  version wrote it.
- **Reactions carry on.** What a policy or a process has done is kept under the identity of its
  lineage too: the events it has handled, its idempotency keys, its deadlines, its delayed runs and
  its dead letters. None runs twice across the rename, and none is lost. Dead letters and
  remembered answers are handed out under the names of now, and `deadLetters.list({ handler })`
  takes the handler's name of now. A policy, a projection or a process handler names the aggregate
  it reacts to as it is now: `bounda generate` refuses a folder named after a name it had.
- **Its commands carry on.** A command's names are the app's, not its aggregate's, so the rename
  leaves each command its [identity](/guides/stored-state/#scheduled-commands), and a command renamed in the same
  deploy keeps its own: one scheduled or dead-lettered before runs after it, under the names of
  now, and its remembered answers and its marks stay the same.
- **Snapshots and personal data too.** The aggregate's
  [snapshot subscriber](/concepts/long-streams/#snapshots) keeps how far it read under the
  identity, and the lag, `status()`, `subscriberFailures` and the exports name it
  `snapshot:purchase`; `subscriberFailures.get` takes either name. A redaction, its scrub and its
  entry in the [forget ledger](/personal-data/marking-later/#renamed-event-types) name each stream as the
  store keeps it, so code from before the rename reads them, and are handed out under the names of
  now.
- **Rolling forward.** The first start of the renamed code records the rename. Code from before
  it then refuses to start, as it does after a rename of an event type: deploy the newer code. A
  backup taken before the rename restores as it is: its streams are read under the names they
  were stored under.
- **Two sets of streams stay two.** A store that has recorded no name of the aggregate yet but
  holds streams under two of them, as a folder renamed without `formerly` under an earlier Bounda
  leaves it, holds the streams of two aggregates, and a start refuses to read them as one:
  `purchase: the store holds streams under "order" and "sale", and has recorded no name of this
  aggregate: they are the streams of different aggregates, not of one renamed`, saying to take out
  of `formerly` the name whose streams it does not read and to
  [retire](#retiring-an-aggregate-or-a-process) the aggregate of that name. A rebuild and
  `bounda forget-ledger` refuse it too, and a process whose instances the store holds under two of
  its keys the same way.

## Retiring an aggregate or a process

An aggregate the domain no longer has keeps its stored events. Empty its folder but for its
`state.ts`, exporting only `retired`, and `formerly` if it was renamed:

```ts title="app/domain/invoice/state.ts"
export const retired = true;
```

Its events stay in the store, read as stored, and nothing folds, projects or reacts to them: a
policy, a projection or a process handler in a folder named after it is refused. A process is
retired the same way, its folder holding only an `index.ts` that exports `retired`, with no
`state.upcast.ts`: its instances' states are read as stored too, whatever version of the state
wrote them. A start refuses the streams of an aggregate, and the instances of a process, that no
aggregate or process of the code names, rather than skipping them:

```
- the store holds streams of the aggregate "invoice", which no aggregate of this code names. Retire it: keep app/domain/invoice/ with only a state.ts exporting `export const retired = true`; or, if it was renamed, add "invoice" to `formerly` in the state.ts of the aggregate it became; or, if newer code added it, deploy that code: roll forward, never back
```

So code from before a deploy that adds an aggregate or a process refuses to start once the newer
code wrote to it: roll forward.

What was in flight when it was retired ends visibly: a command scheduled for the aggregate ends,
once due, in a `scheduled` [dead letter](/guides/dead-letters/) with `NOT_FOUND`, as one of a
[deleted command](/guides/stored-state/#scheduled-commands) does, since commands are never retired; a deadline of a retired process's
instance is cancelled when it comes due, with a warning in the log naming the process and the
instance; and a retired process's dead letters can only be discarded, since `retry` refuses them,
saying the process is retired. Neither keeps a start from retiring the process.

A retired aggregate's events, and the state of a retired process's instances, keep their personal
data under the same guarantees as a [retired event type's](/personal-data/marking-later/):
they are sealed, exported and redacted by the marks the store recorded while code had their
modules, and a start refuses to retire one whose events the store holds before any start recorded
those marks, as it refuses a retired event type.
