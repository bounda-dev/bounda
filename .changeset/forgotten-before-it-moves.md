---
"@bounda-dev/core": minor
---

**Forgetting the category a field left no longer destroys what had moved out of it.** After a deploy moves a field from one category to another, its values stay sealed in the old one until the worker gets to them. Until then, forgetting the old category destroyed them, though the new one keeps them, and so did its retention when the app had been stopped past its end. A copy restored from before the move lost them too, as the forget ledger applied a later forgetting of the old category again, and brought back what a forgetting of the new category had destroyed.

A forgetting now goes by where the field is, whether or not the worker moved its values: it moves the person's first. One the forget ledger applies again goes by where the field was when it was asked for, so what was forgotten before the move stays forgotten. The database and the ledger keep every category a field was accepted in, and since when: `AcceptedField` gains `before`.

After a restore, the retentions the ledger holds of a person's categories are all applied again at once, instead of the first alone with the rest left for the worker.

An adapter of your own changes nothing: its accepted declaration store keeps the declaration whole.
