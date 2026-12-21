---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**Under two laws or more, a recipient's kind and safeguard can be given one per law, and each law says from its own territory whether the recipient's country takes a safeguard.** An implementation's `recipient` takes `kind` and `safeguard` alone, as before, or under each law's name, with `otherwise` for the laws not named: `safeguard: { gdpr: "data-privacy-framework", otherwise: "standard-contractual-clauses" }`. `"gdpr"` is still the only law `laws` admits, so nothing an implementation declares changes, and nothing the compiler or the start says of it.

- `.bounda/register.d.ts` now registers `laws`, the laws `bounda.personal-data.ts` names, and `Port.Recipient` in a port's `+types` is `AppRecipientDeclaration`, new: `RecipientDeclaration`, as before, under the GDPR alone. Run `bounda generate`. `AppLaws`, in `@bounda-dev/core/register`, and `PersonalDataLawsOf` are new too.
- Under one law a kind or a safeguard per law is refused, by the types, by `.bounda/types.ts` and at the start: `recipient gives its safeguard per law, and the app is under one: give the value alone`.
- Under several laws a law answers for `safeguard` only where it takes one in the recipient's country: a law that takes none there is not named, a safeguard given alone goes to the laws that take one, one given where no law takes any is refused, and so is none where a law takes one, naming the laws that do.
- `PersonRecipient`, what `recipientsOf` and the exports list, is now told apart by its `status`: a `DisclosedPersonRecipient` has both dates and the `laws` kept with the disclosure, where a law declared since is absent; an `UndisclosedPersonRecipient`, `presumed` or `declared`, has every law the app is under in `laws`, without `?`, and `null` dates. `TenantExportRecipient` follows it. Code that reads `laws.gdpr` of a `presumed` or `declared` recipient no longer needs to check it is there.
- At the start, a `recipient` whose country is no ISO code and whose kind the GDPR does not name is now told of the country first.
