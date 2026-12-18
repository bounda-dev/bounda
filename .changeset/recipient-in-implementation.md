---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
---

**Each implementation of a port says who receives the personal data the port sends.** A port declared its recipient itself, so an app with an in-memory mailer and two providers named the same one whichever it ran: the record of processing and the export said Mailchimp while the data went to Brevo, or nowhere. The port now says what it sends and each implementation who receives it, or `null` when nothing leaves the app through it. Choosing another implementation in `bounda.config.ts` changes the recipient with it.

What to change in an app, for each port that exports `recipient`:

1. In the port's module, `recipient` becomes `export const sendsPersonalData = { categories: [...] } satisfies Port.SendsPersonalData`, with `formerly` if it had one. The six handlers stay as they are.
2. In every file of `infrastructure/<port>/`, add `export const recipient = { name, kind, country, safeguard } satisfies Port.Recipient`, with `import type { Port } from "../../+types/<port>"`, or `export const recipient = null`.
3. Run `bounda generate`, which names each file that lacks one.
4. In tests, a double is nobody's recipient: `standInFor("mailchimp", double)`, from `@bounda-dev/core/testing`, makes it stand in for an implementation where a test checks what was disclosed.

- A disclosure is recorded with the implementation it went through, by its file name. `recipientsOf`, the exports, the forget ledger's entries and the counts of forgotten persons gain `implementation`, and what went through an earlier one stays listed as its own.
- The record of processing lists the recipient of every implementation, with `implementation` and `chosen`, and `bounda personal-data inventory` prints those the configuration does not choose apart. `app.status()` gives who receives what a port sends under `declared.recipient`, `null` for nobody.
- The access log's `disclosure` names the implementation too: `customer.mailer.mailchimp`.
- The export is in version 4, the tenant's export in version 12, which is the one `readTenantExport` reads, and the record in version 4.
- The storage's tables of disclosures and of counts of forgotten persons start again empty, since what they held cannot say which implementation it went through, and the forget ledger's entries of disclosures written before are removed for the same reason; a ledger of your own removes them itself. `bounda migrate` and any start migrate them.
