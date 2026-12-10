---
"@bounda-dev/core": patch
---

A person's export and a tenant's name a sealed field of an event stored in an older shape, which its upcasters rename or remake, by the category its envelope names, as they name any other sealed field, and list it as restricted by a restriction of that category. Until the backfill rewrote such an event in its current shape, they named it by the category its type marks now, and a restriction of the category it was sealed in did not list it; one the upcasters moved to a key the schema does not declare was left out of the export altogether. A field made of the values of several persons is named, in each one's export, by the category of their own, and a tenant's export lists it as restricted when a restriction of any of them covers it. A process's state stored in an older version is named the same way.
