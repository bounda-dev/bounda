---
"@bounda-dev/core": minor
---

**`personalDataInventory` takes the laws to draw the record for.** `laws` names one or more of the laws the app is under, each once (`PersonalDataInventoryLaws`), and the record tells them in the order `bounda.personal-data.ts` declares them, reading what the app declares under all its laws; left out, it is drawn for every law. What is not a list of the app's laws, each once, is refused with `ValidationError` on `laws`.
