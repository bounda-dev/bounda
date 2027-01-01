---
"@bounda-dev/core": minor
---

**A backup from before you declared a provider still tells the first one.** You add a mailer to an app that already has customers, so its provider, Mailchimp, is presumed to hold their data. Months later you switch to Brevo, and restore a backup from before the mailer. The restored app took Brevo for the one that held that data, and when a customer asked to be forgotten, Mailchimp was never told. Now the forget ledger keeps which provider each port was declared with, and the restored app tells Mailchimp. You no longer have to start it once with the old provider chosen.

**If you wrote your own adapter**, what its `RecipientStore` declares may hold a new field, `presumed`. When it is there, it says whether that implementation is presumed to hold what existed before, instead of whether it is the first of its port. Its `TenantKeyStore` keeps the field in the declarations of a frozen tenant. `recipientStoreContract` and `tenantKeyStoreContract` check both.
