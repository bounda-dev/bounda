---
"@bounda-dev/core": patch
---

A person's export and a tenant's name a sealed field of an event stored in an older shape, which its upcasters rename or remake, by the category its envelope names, as they name any other sealed field, and list it as restricted by a restriction of that category. Until the backfill rewrote such an event in its current shape, they named it by the category its type marks now, and a restriction of the category it was sealed in did not list it. A process's state stored in an older version is named the same way.
