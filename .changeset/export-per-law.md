---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/react-router": minor
---

**A person's export is asked under laws.** `exportPersonalData` and `streamPersonalData` take `laws`, one or more of the laws the app is under, each once. An app under one law needs none, and naming its law changes nothing; an app under two laws or more has to name them, in the types, where the options become required, and at runtime, where the call is refused with `ValidationError` and recorded as `refused`. The document then says nothing under a law not asked: every `laws` in it holds the laws asked, in the order the app declares them, `stores` lists a store only where one of them counts its place a transfer, and two disclosures to a recipient that differ only in what another law says are told as one. With the GDPR alone, the only law `laws` admits, an export holds what it held.

The access log's record of an export gains `detail.laws`, the laws it was asked under, empty for one refused for its person's id or for its `laws`. `bounda personal-data export` takes `--law`, once for each; `personalDataExportResponse` takes `laws` in its third argument, required under two laws or more; and `expectRestricted` takes `laws` for the export it reads. New types: `PersonalDataExportLaws`, `PersonalDataExportUnderSeveralLaws`, `PersonalDataExportAsk` and, in `@bounda-dev/react-router`, `PersonalDataExportResponseAsk`.
