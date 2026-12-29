---
"@bounda-dev/core": patch
---

**A restored backup no longer asks you to accept a move of data that is not there any more.** You move a field from a category kept for two years to one kept for a week, once the retention has destroyed every value of it: the database moves the field and asks nothing. A backup from before then, restored, could ask you to accept that move, and kept everyone's data in the first category for as long as the longer of the two until you did. It now does as its database did.
