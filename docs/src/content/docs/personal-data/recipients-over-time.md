---
title: Recipients that change
description: What to do when a port that sends personal data is declared late, renamed or removed, and what a disclosure keeps.
---

The [recipients](/personal-data/recipients/) of personal data change as the app does: a port starts to
declare them, a provider is replaced, a file is renamed. Whoever received data must still be told when
it is corrected or erased. This page says what to do in each case, and what stays on the record.

| What changes | What you do |
| --- | --- |
| [A port is declared once the store holds events](#a-port-declared-late) | For that deploy, choose the implementation that already sent data |
| [A port is renamed](#a-port-renamed) | List its old key in `sendsPersonalData.formerly` |
| [An implementation's file is renamed](#an-implementation-renamed) | List its old name in its `recipient`'s `formerly` |
| [A port or an implementation is removed](#a-port-or-an-implementation-removed) | Keep it while its recipient holds someone's data |
| [A copy from before a declaration is restored](#who-is-presumed-after-a-restore) | Nothing: the forget ledger tells the copy |
| The [configuration](/reference/configuration/) chooses another implementation | [Keep the earlier one's file](/personal-data/recipients/#when-the-configuration-chose-another-since) |

## A port declared late

A port declared once the store holds events may have sent data that no one recorded. So its recipient is
**presumed** to hold it: the recipient of the implementation the configuration chose at that first
declaration.

- **What it is presumed to hold.** Every category the port's declarations ever named, of every person
  whose data existed then. A category the code names no more, or has retired, counts too.
- **How long.** Each event of those persons names it with `presumed: true`, until a forgetting tells it
  to erase them. When [a restore](#disclosures-and-restores) presumes it again, a forgetting told before
  that restore does not count.
- **What it is told of the past.** The worker tells it, presumed and in order, of every forgetting,
  restriction, lift and redaction the store recorded before the declaration, a batch of events per pass.
  Its later notices wait meanwhile. `bounda status` says so for as long as it lasts.

If another implementation sent personal data before the port was declared, deploy the declaration with
that one chosen first:

| Implementation | Presumed |
| --- | --- |
| The one chosen at the first declaration | Yes, and it stays so when you choose another, and after [a restore that loses its declaration](#who-is-presumed-after-a-restore) |
| The one chosen at the first declaration, when its `recipient` is `null` | No, and no other is either |
| One chosen later | No: all it is sent is recorded |

### When a newer version wrote to the person's stream

What a presumed recipient holds is read from the person's stream. While that stream holds an event a
newer Bounda wrote:

- a forgetting, restriction, lift or redaction of the person that would tell a presumed recipient fails
  with [`SCHEMA_AHEAD`](/reference/errors/#schema_ahead), writing nothing;
- what the worker would tell it waits, giving up nothing, until that code runs.

## A port renamed

The new port lists the old key, `"<aggregate or read model>.<port>"`, in `sendsPersonalData.formerly`:

```ts
// app/domain/customer/notifier.ts, mailer.ts until now
export const sendsPersonalData = {
  categories: ["contact"],
  formerly: ["customer.mailer"],
} satisfies Port.SendsPersonalData;
```

It keeps what its recipients hold:

- The app moves the disclosures to the new name when it starts.
- An event that named the old port tells the new one.
- A forgetting that told the old one counts for the new one.

A port whose [aggregate is renamed](/guides/renaming-aggregates/) needs no `formerly` of its own for
that: the app knows its keys under each name the aggregate had.

**Keep the old key while the port is catching up.** `bounda status` says which ports are still being
told of what came before they were declared. A start refuses, with a `ConfigurationError`, such a port
when no port of the app declares it or names it in `sendsPersonalData.formerly`: its catch-up would
never run.

## An implementation renamed

Its `recipient` lists the old file name in `formerly`:

```ts
// app/domain/customer/infrastructure/mailer/mandrill.ts, mailchimp.ts until now
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
  formerly: ["mailchimp"],
} satisfies Port.Recipient;
```

It keeps what its recipient holds, as a renamed port does.

## Renamed to one declared already

A port, or an implementation, renamed to one the app had declared already makes one recipient of the
two. It is presumed to hold what either was.

Each event recorded after the rename, a forgetting of the tenant included, tells it once, under the name
it goes by now. It names the categories the event touches that were disclosed to it under either name,
or that either declaration presumes it holds. A declaration presumes only what the store held of a
person when it was made, so one made before any event presumes nothing.

When the old one was still to be told of what came before it was declared, that goes first:

- It is told under the old name, with an `idempotencyKey` of that name's.
- It is told what its own declaration presumes, among the categories each event touches.
- The store joins the two declarations once neither has anything left to be told. Keep the old key in
  `sendsPersonalData.formerly` until then.

## A port or an implementation removed

Keep a port, and an implementation's file, while its recipient holds someone's data. When the app no
longer has it and its recipient still does:

- The app logs it at start.
- Whatever its recipient should be told of is filed at once as a [dead letter](/guides/dead-letters/),
  with `ConfigurationError`.

For each letter, either:

- add it again, or name it in the `formerly` of what took it over, and retry the letter; or
- tell the recipient by hand, and discard the letter.

**In a rolling deploy** that adds an implementation or renames its file, an instance of the previous
code files such letters too, of what it is told meanwhile. Retry them once it has stopped.

## What a disclosure keeps

Each disclosure of a category of a person to a recipient is recorded with three things, as they were
then:

| Kept | What it holds |
| --- | --- |
| The implementation the data went through | Its file name |
| The recipient's identity | Its name, kind and country |
| The transfer, out of the European Economic Area | The safeguard, the article of the GDPR it rests on, the regime the data went to, and any partial adequacy decision |

The times of the first and the last one are kept with them:

| A later disclosure | What is recorded |
| --- | --- |
| Under the same three | Only the last time of the one recorded moves |
| Under another | One beside it, from its own first time |

Another is recorded when the data goes through another implementation, when the recipient moved to
another country, when its declaration rests on another safeguard, or when a decision was adopted for its
country since. So every transfer the person's data went through stays on the record.

**Each is kept as it was.** What a past disclosure rested on stays when the lists change later: a
country leaves or joins the area, an article is renumbered, a decision is amended or struck down.

**Each law keeps its own part.** The kind and the transfer are what the GDPR says of the recipient, so
they are under its name, in the disclosure's `laws`, with what any other law the app declared then
said, whether or not [the tenant was under it](/personal-data/laws-per-tenant/). A law the app declares later says nothing of what was disclosed before: the disclosure is told
without it.

So `recipientsOf`, the [export](/personal-data/exporting/) and the [tenant's
export](/personal-data/handing-back-a-tenant/) list a recipient once under each implementation, identity
and transfer, each under what allowed it when it was made, with its first and last time (articles 15(2)
and 30(1)(e)). A forgetting counts the person under each of them for the tenant's export.

## Disclosures and restores

The first disclosure of each category of a person to a recipient, under each implementation, identity
and transfer, goes to the [forget ledger](/personal-data/forget-ledger/) before the port is called. It
carries all three as they are then.

- **A restore that loses it records it again** at the next reconciliation, with the transfer the ledger
  kept, unless a forgetting of that category came after it.
- **A ledger that does not take it** fails the call to the port, before the port is reached, with
  [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable).

### Who is presumed after a restore

A copy taken before a port was declared does not know which implementation it was first declared with.
The ledger does: the app writes there every recipient the database declares, and which of them are
[presumed](#a-port-declared-late). It never takes one off. The copy takes them as it starts, or as the
app finds it restored while it runs:

- **The same one stays presumed**, whichever the configuration chooses now. One chosen later is not.
- **It is told again** of what the copy recorded before the declaration, under the same
  `idempotencyKey` as the first time, unless it was renamed since.
- **It goes by its name now**, when the port or the implementation was renamed since.
- **When the code has not its file**, whatever it should be told of is filed as a dead letter, what came
  before the declaration included: check who was told already before you retry or discard each. Code from
  before the file was renamed files them too, beside telling it under the old name.
- **When the code has not the port**, as when you go back to code from before it, the app logs it at
  start and the ledger keeps the recipient. It is told of everything once a start has the port, and a
  forgetting of the tenant names it meanwhile.

While the ledger cannot be read, the copy does not start, and an app it was restored under rejects a
`forget`. A copy started with an empty ledger presumes the implementation chosen then.

## When the storage is upgraded

Two versions of the storage start tables again empty, because what a database recorded before cannot say
which implementation it was about:

| Version | What it keeps from then on | What starts again empty |
| --- | --- | --- |
| 21 on SQLite, 22 on PostgreSQL | The implementation, with each disclosure and each count of [forgotten persons](/personal-data/handing-back-a-tenant/) | Both tables |
| 22 on SQLite, 23 on PostgreSQL | Each port's declaration, under the implementation chosen then | The table of declarations |

**With version 21, or 22 on PostgreSQL**, the forget ledger's entries of disclosures written before go
the same way: the 19th version of its tables removes them. No other entry is touched. One whose
disclosure the ledger cannot read for any other reason still fails the read.

**With version 22, or 23 on PostgreSQL**, the first start after it presumes the implementation it
chooses to hold what the store held. It tells its recipient, presumed, of every forgetting, restriction,
lift and redaction the store recorded, those it was told of before included, each under a new
`idempotencyKey`. Make that start with the implementation that received the data chosen.
