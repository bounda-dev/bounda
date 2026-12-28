// What people arrive asking, in their words, and the page that answers it.
export const QUESTIONS = [
  ["Does it work with my framework?", "/guides/serving-requests/"],
  ["How do I keep a full history and still delete a customer?", "/guides/history-and-erasure/"],
  ["How do I avoid charging a card twice?", "/guides/calling-the-outside-world/"],
  ["How do I cancel an order nobody pays, without a cron?", "/guides/cancel-unpaid-orders/"],
  ["How do I give each customer a database of their own?", "/guides/one-database-per-tenant/"],
  ["How do I know who changed what, and why?", "/guides/who-changed-what/"],
  ["How do I restore a backup without deleted customers?", "/guides/restore-without-the-deleted/"],
  ["How do I undo a step that already happened?", "/guides/sagas/"],
  ["How do I test a timeout without waiting for it?", "/guides/testing/"],
  ["An event I stored has the wrong shape. Now what?", "/guides/changing-events/"],
  ["A customer asks to be forgotten", "/personal-data/forgetting/"],
  ["My query does not see what I just wrote", "/concepts/read-your-writes/"],
  ["What happens when a handler crashes halfway?", "/concepts/delivery-guarantees/"],
  ["Does it scale, and where does it stop?", "/concepts/how-it-runs/"],
  ["Where would Kafka go?", "/concepts/where-a-broker-goes/"],
  ["What is missing today?", "/reference/limitations/"],
] as const;
