---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

**A transfer out of the European Economic Area is declared as the GDPR tells them apart: by country when an adequacy decision covers it whole, and by the decision's own name when it covers some recipients alone.** An app had to write `safeguard: "adequacy"` for Switzerland, where the decision leaves nothing to state, and could write it for Japan and the Republic of Korea, whose decisions leave recipients out. Now `country`, or a store's `location`, says which safeguard is taken, and the types and the start refuse any other, saying what to write.

What to change in an app, in each `recipient` and each store, `masterKey`, `defineKeyWrapper`, `defineTenantKeyStore`, `defineForgetLedger` or keeper that declares a `safeguard`:

1. In Andorra, Argentina, Brazil, the Faroe Islands, Guernsey, Israel, the Isle of Man, Jersey, New Zealand, Switzerland, the United Kingdom or Uruguay, remove `safeguard`, whichever it is. The transfer is still in the record of processing and the exports, as `adequacy`.
2. In the United States, `safeguard: "adequacy"` with `adequacyScope: "data-privacy-framework"` becomes `safeguard: "data-privacy-framework"`.
3. In Canada, `safeguard: "adequacy"` with `adequacyScope: "pipeda"` becomes `safeguard: "pipeda"`.
4. In Japan, `safeguard: "adequacy"` becomes `safeguard: "appi"` once you verified that the recipient is a business operator subject to the APPI and that its purposes are none of those article 1(2) of Implementing Decision (EU) 2019/419 leaves out; otherwise, a safeguard of articles 46 to 49.
5. In the Republic of Korea, `safeguard: "adequacy"` becomes `safeguard: "pipa"` once you verified the same of article 1(2) of Implementing Decision (EU) 2022/254; otherwise, a safeguard of articles 46 to 49.
6. On a store in the European Economic Area under a `storage` outside it, remove `safeguard`: it is no transfer out of the area, and the record and the exports no longer list one.

Standard contractual clauses and the other safeguards of articles 46 to 49 stay as they are in the United States, Canada, Japan, the Republic of Korea and every country without a decision.

- `ADEQUATE_COUNTRIES` holds the countries a decision covers whole, and `PARTIAL_ADEQUACY` the other four, each with the `safeguard` that names it in place of `scope`. `TransferSafeguard` and `StoreSafeguard` gain `data-privacy-framework`, `pipeda`, `appi` and `pipa`, and lose `adequacy`, which only a recorded transfer has.
- The types `AdequacyScope` and `AdequacyScopeOf` are gone; `PartialSafeguard` and `PartialAdequacyDecision` are new. `AdequateLocation` is every location that takes no safeguard, and no longer those of the four countries.
- The `partialAdequacy` of a transfer has no `scope`: its `safeguard` says it.
- A transfer recorded before, in a database or a forget ledger, keeps the `adequacy` it was recorded with. One made from now on under the decision's own name is recorded beside it, as any transfer that changes is.
- The reference says what each partial decision leaves out, with its article or recital, and what the decisions for the Faroe Islands, Brazil and Israel do not cover.
