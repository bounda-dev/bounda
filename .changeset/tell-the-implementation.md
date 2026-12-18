---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/postgresql": minor
---

**A recipient is told through the implementation its data went through, whichever the configuration chooses now.** Once an app moved from Mailchimp to Brevo, a forgetting, a restriction or a redaction was told through Brevo alone, and telling Mailchimp was left to the app. Now each event names every implementation the person's data went through, and the port's handler receives that one: the configuration's choice as before, and an earlier one built the first time a notice needs it, within the handler's time, and closed when the app stops. Keep an implementation's file, and the credentials its `create` reads, until `bounda status` shows no person's data went through it and no failed notice; without the file, what its recipient should be told of waits as a dead letter.

- `NotifiedRecipient`, what the runtime's events list in `recipients`, gains `implementation`.
- An implementation's file can be renamed: `recipient.formerly: ["mailchimp"]` lists the names it had, as `sendsPersonalData.formerly` lists the port's.
- Only the recipient of the implementation chosen when a port is first declared is presumed to hold what the store held before. One chosen later is told of what it is sent.
- A dead letter of kind `recipient`, its `--handler`, the `recipientNotice` of the access log and the `bounda.recipient` span name the implementation too: `customer.mailer.mailchimp`.
- `app.status().recipients`, `bounda status`, `bounda recipients` and the preview of `bounda personal-data changes` list one entry per implementation: `RecipientStatus` gains `implementation` and `declared.chosen`, and its `declared.recipient` holds `implementation` no more.
- A test gives a port doubles for several implementations as a list, the first the one the app sends through: `mailer: [standInFor("brevo", brevo), standInFor("mailchimp", mailchimp)]`. A test app never builds one it was not given: telling it is a dead letter that says which `standInFor` to pass.

Storage version 22 on SQLite and 23 on PostgreSQL keeps each declaration under its implementation and starts `bounda_recipients` again empty. So the first start after it tells the recipient of the implementation it chooses again, `presumed` and under a new `idempotencyKey`, of every forgetting, restriction, lift and redaction the store holds, those it was told of before included; make that start with the implementation that received the data chosen. A custom `Storage` implements `RecipientStore` by port and implementation, and a tenant key store keeps the new shape of `pendingRecipients`.
