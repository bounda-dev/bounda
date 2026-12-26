---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

**An app can name `"uk-gdpr"` among its laws, alone or beside `"gdpr"`.** `laws: ["gdpr", "uk-gdpr"]` in `bounda.personal-data.ts` has every category, automated decision, recipient and store judged by the UK GDPR and the Data Protection Act 2018 too, and the exports, `recipientsOf`, `status()` and the record of processing tell under `laws["uk-gdpr"]` what it says. No lawyer has reviewed how Bounda reads it. An app under the GDPR alone changes nothing.

- A `basis` can be one of the five recognised legitimate interests, such as `recognised-crime`. `special` takes each condition of Part 2 of Schedule 1, such as `insurance`, in place of `substantial-public-interest`, and refuses one its paragraph keeps for other data. `criminal` takes `official-authority` or a condition of that schedule.
- Criminal data on `legal-claims` outlive a forgetting for their retention, restricted, as special data on it do.
- The record and the exports say which paragraph of Schedule 1 a category rests on, and whether it asks for an appropriate policy document.
- An automated decision gives a `ground` for it only when it decides on special categories of data.
- Transfers are measured from the United Kingdom, with its own adequate countries and safeguards: `idta`, `addendum`, `uk-us-data-bridge`.
- An export has two rights to complain, `complaint-to-controller` and `complaint`.
- `bounda personal-data inventory --law uk-gdpr` and `bounda personal-data export --law uk-gdpr` print them for that law alone.

**An export or a record asked under some of the app's laws has only those in its type.** `exportPersonalData(id, { laws: ["gdpr"] })` in an app under both no longer promises `laws["uk-gdpr"]`, which was `undefined`. `PersonalDataExportUnder`, `PersonalDataExportPartUnder` and `PersonalDataInventoryUnder` name those types, and `ExportPersonalData` and `StreamPersonalData` the two functions.
