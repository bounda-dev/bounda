---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
---

**An app under two privacy laws or more says what differs between them, and Bounda keeps to all of them at once.** Name them in `laws`, as `["gdpr", "lgpd"]`. An app under one law writes each value alone, and needs none of this.

```ts
invoices: {
  basis: { gdpr: "legal-obligation", otherwise: "contract" },
  retention: "6y",
  purposes: ["Keep the invoices tax law requires"],
  holds: ["identifiers", "purchases"],
  sources: ["data-subject"],
},
```

- **A value alone, or one per law.** A category's `basis`, `special`, `criminal` and `erasureExemption`, a decision's `ground`, and the `kind` and `safeguard` of a recipient or a store can be given under each law's name, with `otherwise` for those not named. What rests on a rule or a contract of one law, such as `legal-obligation`, an exemption or a safeguard, is always given under its name. The types and the start refuse the rest, and say what to write.
- **Forgetting.** What one law requires kept is kept. Anything else outlives a forgetting only when every law lets it. A category one law requires kept while another has it end is refused: declare two.
- **Adding a law** can end what the app kept past a forgetting. That waits until you accept it, as any change that destroys data.
- **Exports.** `exportPersonalData`, `streamPersonalData`, `personalDataExportResponse` and `expectRestricted` take `laws`, required under two laws or more: `app.exportPersonalData(id, { laws: ["lgpd"] })`. The document says nothing of a law not asked. So does `bounda personal-data export --law lgpd`.
- **On the command line,** `bounda personal-data inventory` prints one whole record per law, and `bounda status` and `bounda recipients` say what each law says of a recipient. `--law` picks some.
- **Where a store is kept** is judged under every law of the app, and a refusal names the law: `readModels.search, under gdpr, keeps its data in "us" without a safeguard`.

See [the laws the app is under](https://docs.bounda.dev/personal-data/categories/#the-laws-the-app-is-under).
