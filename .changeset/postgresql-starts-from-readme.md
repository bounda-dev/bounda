---
"create-bounda": patch
---

**A new PostgreSQL project starts by following its README.** It needs three databases, and nothing said so: `npm start` asked for `DATABASE_URL`, then failed with `database "app_keys" does not exist`. The project now brings a `compose.yaml` that starts a server with the three, and `.env` holds their addresses, so `docker compose up --wait` before the first start is all it takes. The README and the next steps `create-bounda` prints say so, and the README also says what to do on a server of your own.
