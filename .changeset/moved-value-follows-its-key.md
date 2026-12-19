---
"@bounda-dev/core": minor
---

**Moving a field to another category no longer destroys what a forgetting had kept of it.** After forgetting a person whose invoices a law keeps, moving the address from `invoices` to another category the same law covers lost the address, with nothing to accept. A value in force was lost too when its new category had been forgotten before the move, and one that a forgetting had kept could come back in force, read by queries that name no basis.

A value now takes what happened to it along. In force, it stays in force. Kept, it stays kept, and its retention goes on from when the person was last active. A forgetting asked after the deploy and before the value was moved does to it what the new category would have done. A move to a category that keeps as much asks nothing. Once you accept one to a category that keeps less, what was kept lives by that category's rules: until its retention ends, or at once when it keeps nothing past a forgetting. `bounda personal-data changes` counts whom a move would lose by the same rule, and as restricted only whom a restriction of the new category holds.

A read model tells the two apart when one event holds both in a category: each value copied follows the field it comes from, and one a projection makes out of them counts as kept.

For an adapter of your own: `PersonalKeyStore` gains `keep`, which stores a key as one a forgetting already kept. The storage contracts cover it.
