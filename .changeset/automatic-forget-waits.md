---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/postgresql": minor
---

**A policy's or a process's `forget` waits while the person's processing is restricted.** "Forget the customer 30 days after they close their account" erased a customer who had asked you, under article 18 of the GDPR, to keep their data. Now it rejects with `ProcessingRestrictedError`, the run becomes a dead letter with nothing stored, and it forgets them once the restriction is lifted, as the retention does. A forgetting of some `categories` waits only for a restriction that covers one of them, and one with `objection: true` does not wait for `objection-pending`.

A process that a restriction held handles what arrived meanwhile before any of its deadlines, once the restriction is lifted. So a customer who reopened their account while restricted is not forgotten by the timeout that waited, and a reminder nobody needs any more is not sent.

A policy or a process that has to forget all the same exports the basis that allows it, as `export const restricted = "legal-claims"`. `forget` on the app and `bounda forget` never wait, as before.

Lifting one of a person's restrictions now retries every dead letter it held. It stopped at the first one another restriction still held, and left those after it until the next lift.

The forget ledger marks the intention of such a forgetting with a new field, `waitsForLift`, so that the reconciliation does not commit it over a restriction. `bounda migrate` adds its column. **A ledger of your own has to keep the field**, as every other of an entry.
