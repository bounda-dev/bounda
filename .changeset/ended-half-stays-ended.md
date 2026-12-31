---
"@bounda-dev/core": patch
---

**Half of a split field whose days ended stays ended when a later deploy moves it.** You split a field in two, someone asked to be forgotten, and the law kept both halves for different times. Once the days of the first were over it read `null`, but moving it later to another category brought its value back, as the other half still had it. Now it stays `null`.

Nor is the half the law keeps lost any more when a later deploy takes the other to a category whose days are already over.
