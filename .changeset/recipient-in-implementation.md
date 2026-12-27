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

**After a change of provider, the earlier one is still told.** Once an app moved from Mailchimp to Brevo, a forgetting, a restriction or a redaction was told through Brevo alone. Now each event names every implementation the person's data went through, and the port's handler receives that one, built the first time a notice needs it. Keep an implementation's file, and the credentials its `create` reads, until `bounda status` shows no person's data went through it and no failed notice; without the file, what its recipient should be told of waits as a dead letter.

- `recipientsOf`, the exports, the forget ledger's entries, the counts of forgotten persons and the `recipients` of the runtime's events gain `implementation`, the name of its file. What went through an earlier one stays listed as its own.
- An implementation's file can be renamed: `recipient.formerly: ["mailchimp"]` lists the names it had, as `sendsPersonalData.formerly` lists the port's.
- Only the recipient of the implementation chosen when a port is first declared is presumed to hold what the store held before. One chosen later is told of what it is sent.
- The record of processing lists the recipient of every implementation, with `implementation` and `chosen`, and `bounda personal-data inventory` prints those the configuration does not choose apart.
- `app.status().recipients`, `bounda status`, `bounda recipients` and the preview of `bounda personal-data changes` list one entry per implementation, with who receives what it sends under `declared.recipient`, `null` for nobody, and `declared.chosen`.
- The access log's `disclosure` and `recipientNotice`, a dead letter of kind `recipient`, its `--handler` and the `bounda.recipient` span name the implementation too: `customer.mailer.mailchimp`.
- A test gives a port doubles for several implementations as a list, the first the one the app sends through: `mailer: [standInFor("brevo", brevo), standInFor("mailchimp", mailchimp)]`. A test app never builds one it was not given: telling it is a dead letter that says which `standInFor` to pass.
- The export is in version 4, the tenant's export in version 12, which is the one `readTenantExport` reads, and the record in version 4.

In a database you keep, the tables of recipients, of disclosures and of counts of forgotten persons start again empty, since what they held cannot say which implementation it went through, and so go the forget ledger's entries of disclosures written before; a ledger of your own removes them itself. The first start then tells the recipient of the implementation it chooses again, `presumed` and under a new `idempotencyKey`, of every forgetting, restriction, lift and redaction the store holds, those it was told of before included: make that start with the implementation that received the data chosen. A custom `Storage` implements `RecipientStore` by port and implementation, and a tenant key store keeps the new shape of `pendingRecipients`.
