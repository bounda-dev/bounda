---
"@bounda-dev/core": patch
---

**Type-checking an app no longer slows down with each privacy law Bounda admits.** The type of `bounda.personal-data.ts` in a registry, `PersonalDataModule`, spelt a category out once for each list of laws in each order, which every app's registry was checked against. It is now told once for every law. What an app under its own laws may declare, and what the compiler says of it, is as before.
