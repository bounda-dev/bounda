---
"@bounda-dev/core": minor
---

**`personalDataInventory` takes the laws to draw the record for as a list.** `laws` names one or more of the laws the app is under, each once, as the `laws` of an export does (`PersonalDataExportLaws`), and the record tells them in the order `bounda.personal-data.ts` declares them; left out, it is drawn for every law, as before.

**Breaking**: `law` is gone. Write `laws: ["gdpr"]` where `law: "gdpr"` was. What is not a list of the app's laws, each once, is refused with `ValidationError` on `laws`, where a law the app is not under threw `ConfigurationError`.
