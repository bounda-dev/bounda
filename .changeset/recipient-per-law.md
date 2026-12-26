---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**Under two laws or more, a recipient's kind and safeguard can be given one per law, and each law says from its own territory whether the recipient's country takes a safeguard.** An implementation's `recipient` takes `kind` and `safeguard` alone, as before, or under each law's name: `safeguard: { gdpr: "data-privacy-framework" }`. Under two laws or more a `kind` may be given alone or with `otherwise` for the laws not named, and a `safeguard` is always given under a law's name. `"gdpr"` is still the only law `laws` admits, so nothing an implementation declares changes, and nothing the compiler or the start says of it.

- `.bounda/register.d.ts` now registers `laws`, the laws `bounda.personal-data.ts` names, and `Port.Recipient` in a port's `+types` is `AppRecipientDeclaration`, new: `RecipientDeclaration`, as before, under the GDPR alone. Run `bounda generate`. `AppLaws`, in `@bounda-dev/core/register`, and `PersonalDataLawsOf` are new too.
- Under one law a kind or a safeguard per law is refused, by the types, by `.bounda/types.ts` and at the start: `recipient gives its safeguard per law, and the app is under one: give the value alone`.
- Under several laws a law answers for `safeguard` only where it takes one in the recipient's country: a law that takes none there is not named, one given where no law takes any is refused, and so is none where a law takes one, naming the laws that do.
- **Breaking:** `PersonRecipient`, what `recipientsOf` and the exports list, is now a union told apart by its `status`: a `DisclosedPersonRecipient` has both dates and the `laws` kept with the disclosure, where a law declared since is absent; an `UndisclosedPersonRecipient`, `presumed` or `declared`, has every law the app is under in `laws`, without `?`, and `null` dates. `TenantExportRecipient` follows it. Code that reads one is as it was, and no longer needs to check `laws.gdpr` of a `presumed` or `declared` recipient is there. Code that builds or extends one changes:
  - `interface Mine extends PersonRecipient` no longer compiles, a union having no members to extend: write `type Mine = PersonRecipient & { … }`, or extend `DisclosedPersonRecipient` or `UndisclosedPersonRecipient`.
  - A `presumed` or `declared` recipient written by hand, as a test's fake, gives every law in `laws`: `laws: {}` becomes `laws: { gdpr: { kind: "processor", transfer: null } }`.
  - `{ ...recipient, status: "presumed" }` over a `PersonRecipient` is refused, since a disclosed one has its dates and may lack a law: write `recipient.status === "disclosed" ? recipient : { ...recipient, status: "presumed" }`, or give `laws`, `firstDisclosedAt: null` and `lastDisclosedAt: null` with the status.
  - A factory that spreads its defaults under a `Partial<PersonRecipient>` takes and returns one of the two: `(over: Partial<UndisclosedPersonRecipient>): UndisclosedPersonRecipient => ({ ...defaults, ...over })`.
- A `Register` written by hand whose `laws` is not a list of laws Bounda admits, each once (`[]`, `string[]`, a name it does not know), is read as the GDPR alone, as one that registers none.
- At the start, a `recipient` whose country is no ISO code and whose kind the GDPR does not name is now told of the country first.
