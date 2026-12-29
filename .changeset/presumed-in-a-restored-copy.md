---
"@bounda-dev/core": patch
---

**A backup from before you declared a provider still tells the first one.** You add a mailer to an app that already has customers, so its provider, Mailchimp, is presumed to hold their data. Months later you switch to Brevo, and restore a backup from before the mailer. The restored app took Brevo for the one that held that data, and when a customer asked to be forgotten, Mailchimp was never told. Now the forget ledger keeps which provider each port was declared with, and the restored app tells Mailchimp. You no longer have to start it once with the old provider chosen. A recipient store of your own gets an optional field in what it declares, `presumed`.
