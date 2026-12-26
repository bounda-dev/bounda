---
"@bounda-dev/core": patch
---

**A value given per law that names no law the app is under is refused for what it is.** `basis: { other: "contract" }` was read as the value itself and told `must name its basis, one of …`. Now, under the GDPR alone, it is told `gives its basis per law, and the app is under one: give the value alone`, at the start and in `.bounda/types.ts`, and so are `special`, `criminal`, `erasureExemption`, a decision's `ground`, a recipient's `kind` and `safeguard`, and a store's `safeguard`. Under two laws or more it is told which laws the app is under, and an `otherwise` that names no law is told both ways to write it.

- A store in `formerTenantKeys` or `formerForgetLedgers` whose `safeguard` is still given per law, once the app is back under one law, is told in the record of processing with the safeguard it gives that law and its article, no longer with the whole object and no article.
