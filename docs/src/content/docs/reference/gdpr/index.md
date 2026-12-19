---
title: The GDPR, article by article
description: Find an article and see what it asks, what Bounda does about it, and what stays yours.
---

This is the General Data Protection Regulation from the side of an app on Bounda. Come here with an
article number, from a person's request, a contract or an audit. To build something, start with the
[personal data](/personal-data/) guides instead.

| Article | It asks | Bounda | Yours |
| --- | --- | --- | --- |
| [5. Principles](/reference/gdpr/principles/#principles-article-5) | Lawful, limited, minimal, accurate, short-lived and secure processing you can account for | Has each category declare its basis, purposes, sources and retention. Seals it, forgets it on time, and records who opened it | What each purpose needs, and the policies |
| [6. Lawful basis](/reference/gdpr/principles/#lawful-basis-article-6) | One of six bases for any processing | Refuses a declared category without one, flags a field in none, and follows it when it forgets | Choosing the right one |
| [7. Consent](/reference/gdpr/principles/#consent-article-7) | Consent you can show, as easy to withdraw as to give | Withdraws it with `forget(person, { categories })` | Asking for it, and recording it |
| [8. A child's consent](/reference/gdpr/principles/#a-childs-consent-article-8) | For an online service offered to a child, consent from whoever holds parental responsibility | Nothing | All of it |
| [9. Special categories](/reference/gdpr/principles/#special-categories-of-data-article-9) | A condition to process health data, beliefs and the like | Refuses a category that holds them without one, and flags a field that looks like one | Whether the condition holds |
| [10. Criminal convictions](/reference/gdpr/principles/#criminal-convictions-and-offences-article-10) | Official authority, or a law, to process them | Has the category name which | The law and its safeguards |
| [12. How to answer](/reference/gdpr/access/#transparency-and-modalities-article-12) | A clear answer, within a month | Makes each request one call, or one command | Knowing who asks, the time limit and the wording |
| [13 and 14. Privacy notice](/reference/gdpr/access/#the-information-to-give-articles-13-and-14) | Telling people what you do with their data | Prints what the app declares, to write it from | The notice |
| [15. Access](/reference/gdpr/access/#access-article-15) | A copy of the person's data, and the facts about it | `exportPersonalData` gives both, and holds back what may quote others | Weighing what it held back |
| [16. Rectification](/reference/gdpr/rights/#rectification-article-16) | Correcting wrong data | `redact` seals the wrong value for good | Recording the right one |
| [17. Erasure](/reference/gdpr/erasure/) | Erasing the person's data | `forget` destroys their keys, tells each recipient, and is applied again after a restore | Deciding that a ground applies, and data outside the store |
| [18. Restriction](/reference/gdpr/rights/#restriction-article-18) | Keeping data without using it | `restrict` refuses what would use it, until you lift it | Deciding that a ground applies |
| [19. Telling recipients](/reference/gdpr/rights/#notification-to-recipients-article-19) | Passing on each correction, erasure and restriction | Tells every recipient, and lists them with `recipientsOf` | What each one does with it |
| [20. Portability](/reference/gdpr/rights/#portability-article-20) | Data in a format the person can take elsewhere | The export is JSON, with its format numbered | Sending it to another controller |
| [21. Objection](/reference/gdpr/rights/#objection-article-21) | Stopping processing the person objects to | Lists the objections they have. Holds the data while you weigh one, and forgets it once you uphold it | Weighing it |
| [22. Automated decisions](/reference/gdpr/rights/#automated-decisions-article-22) | A ground, and a human, for a decision made by a machine alone | Has the app declare each one, and tells the person in their export | The human who reviews it |
| [25. By design and by default](/reference/gdpr/controller/#by-design-and-by-default-article-25) | Protection built in | Defaults to the protective choice | What you collect at all |
| [26, 27 and 28. Controllers and processors](/reference/gdpr/controller/#controllers-and-processors-articles-26-to-28) | Contracts with whoever shares the work | Lists each recipient's kind. Hands a customer's data back, or deletes it | The contracts, and a representative |
| [29. The controller's authority](/reference/gdpr/controller/#the-controllers-authority-article-29) | Working only as the controller instructs | Names who acted on every read and change | Enforcing it |
| [30. Record of processing](/reference/gdpr/controller/#the-record-of-processing-activities-article-30) | A record of what you process | `bounda personal-data inventory` prints it | Names, contacts and measures outside the app |
| [32. Security](/reference/gdpr/controller/#security-article-32) | Encryption, confidentiality, recovery and testing | Encrypts personal fields, but a column you keep in the clear, logs access, restores and proves it in tests | Sign-in, network, hosts and secrets |
| [33 and 34. Breaches](/reference/gdpr/controller/#breaches-articles-33-and-34) | Notice to the authority, within 72 hours where feasible, and to the persons at high risk | Says what was readable and whose data was opened through the app, and replaces leaked keys | Finding it and giving notice |
| [35 and 36. Impact assessment](/reference/gdpr/controller/#impact-assessment-articles-35-and-36) | Assessing high-risk processing | Prints the record it starts from | The assessment |
| [37 to 39. Data protection officer](/reference/gdpr/controller/#data-protection-officer-articles-37-to-39) | An officer, when the law asks for one | Names the special and criminal data, which can call for one on a large scale | Designating them |
| [44 to 49. Transfers](/reference/gdpr/transfers/#transfers-out-of-the-eea-articles-44-to-49) | Something that allows data to leave the European Economic Area | Refuses a recipient, or a store kept apart from `storage`, without it, and keeps what each transfer rested on | The safeguard itself, where `storage` is, and the truth of each location |
| [77. Complaint](/reference/gdpr/transfers/#complaint-to-a-supervisory-authority-article-77) | A complaint to an authority | Lists it among the person's rights | Naming the authority |
| [78, 79 and 82. Remedies](/reference/gdpr/transfers/#judicial-remedies-and-liability-articles-78-79-and-82) | Courts, and compensation | Nothing | All of it |

An article that is not in the table has no entry.

## How to read an entry

- **What it asks** is one sentence, not the text of the law.
- **What Bounda does** is what the code and the database can do, so that a person's request is one
  call, and the answer is what the app declares about their data.
- **What stays yours** is what people decide, write and sign. Bounda is a library: the controller is
  whoever runs the app.

This describes the software. It is not legal advice.

## The one limit

Bounda knows the personal data it is told about. Keep that in mind for every article.

- A field of an event, a command, a process state or a read model is personal data to Bounda once
  you [mark](/personal-data/marking/) it. Every field that can hold text must be marked one way or
  the other before the app compiles.
- Data kept anywhere else is yours to answer for: a port's own store, a log, a file, another
  service.

## The law in your app

- An app says it is under the GDPR with `laws = ["gdpr"]` in
  [`bounda.personal-data.ts`](/personal-data/categories/#the-laws-the-app-is-under). Without that
  file, it is under it too.
- What the regulation says of your data is under `laws.gdpr`, in the exports, the record of
  processing and `recipientsOf`: a basis, and a right, an exemption or a transfer with its article.
