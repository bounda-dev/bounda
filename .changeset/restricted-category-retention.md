---
"@bounda-dev/core": patch
---

**A restriction of one category no longer stops the retention of a person's other categories.** Restricting `contact`, say, kept their `records` too, for as long as the restriction lasted and however long past their retention. Each category now waits only for a restriction that covers it, and `bounda personal-data changes` counts the same way. `runtime.personalData.retention`, which forgets the person as a whole, still waits for any restriction of theirs.

What was held for that reason is forgotten in the first passes after the upgrade. Those keys also took up the passes, so enough of them kept other persons' data past its retention, and on a Durable Object they woke the object over and over.
