---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
---

Record every transfer a recipient received a person's data under (article 15(2)), and check every anchor the docs link to.

- A disclosure is told apart by the person, the port, the recipient's name, kind and country, the transfer and the category. A later disclosure of a category to a recipient under another identity or transfer (another country, another safeguard, an adequacy decision adopted since) is recorded beside the first, from its own first time, where it only moved the first one's last time: `recipientsOf`, `bounda recipients <person>`, the person's export and the tenant's export list each transfer, and a forgetting counts the person under each.
- The forget ledger keeps such a disclosure under an entry of its own: a disclosure's entry id takes in the recipient's identity and the transfer, and a restore that lost a later transfer records it again beside the one the store kept.
- `bounda_disclosures` keys a disclosure by its identity and transfer too, and keeps `''` for no transfer in place of `NULL`. The storage's fourteenth version on SQLite (libSQL and the Durable Object included) and its fifteenth on PostgreSQL take the rows kept before in, each as it was.
- The docs pack checks the destination of reference-style link definitions (footnotes aside), HTML `href`s and `src`s, and inline destinations in angle brackets as it does an inline link's, leaves links in inline code alone, reads setext headings and headings indented, in blockquotes or in list items as CommonMark does, and refuses a relative link, which the site resolves against the page's own path.
