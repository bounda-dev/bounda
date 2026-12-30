---
"@bounda-dev/core": patch
---

**A restored copy no longer destroys what a law made the database keep when someone was forgotten.** It could in two cases, and now it keeps the value where the database had it:

- A category's retention was made shorter after the forgetting. Say `invoices` kept 6 years, the person was forgotten in the second and the code now says 30 days: the copy judged by the 30 days and destroyed the invoice. Now what the forgetting kept goes by the days that held then.
- A move took the value of an event stored in an older shape, between others that had to wait. The copy took it for one of those, and destroyed it.

What the database ended later stays ended in the copy.
