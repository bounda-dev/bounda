---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cli": minor
---

Keep in the recipient store the transfer each disclosure rested on, as the forget ledger does, and read it back instead of deriving it.

- `Disclosure` and `ForgottenRecipient` hold `transfer: RecipientTransfer | null` (`safeguard`, `article`, `regime`, `partialAdequacy`) in place of `safeguard`, recorded with the disclosure and kept as it was: a later disclosure of the same category moves only its last time, and a change of the European Economic Area, of an article or of a partial adequacy decision leaves what each past disclosure rested on (articles 15(2) and 30(1)(e)). `recipientsOf`, the person's export and the tenant's export read the transfer kept, and list a recipient once under each identity and transfer its disclosures were recorded with; the counts of forgotten persons are kept and summed by the same transfer. A disclosure recorded again from the forget ledger keeps the transfer the ledger kept.
- `bounda_disclosures` and `bounda_forgotten_recipients` keep the transfer in a `transfer` column. The storage's thirteenth version on SQLite (libSQL and the Durable Object included) and its fourteenth on PostgreSQL give each row kept with its safeguard alone the transfer its country and safeguard name in the lists of the version that migrates it, once; a row whose country or safeguard Bounda does not know fails the migration, which leaves the tables as they were.
- `PERSONAL_DATA_EXPORT_VERSION` is 2 and `TENANT_EXPORT_VERSION` is 8, and `readTenantExport` refuses an export of version 7.
- `bounda forget-ledger apply --from` reads a disclosure as the ledger keeps it, with its transfer, or as one written before with its safeguard alone, whose transfer it derives; it refused the first and took the second without a transfer.
- The docs pack refuses a link to an anchor its page has no heading of, and a page with two headings of one anchor. `guides/personal-data` names its sections on recipients' disclosures and restores apart from the one on restores of backups, so links to `#restores` reach the latter.
