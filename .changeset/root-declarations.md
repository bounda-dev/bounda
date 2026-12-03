---
"@bounda-dev/cli": minor
"@bounda-dev/core": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
"create-bounda": minor
---

`app/personal-data.ts` becomes `bounda.personal-data.ts` and `app/audit.ts` becomes `bounda.audit.ts`, both at the project root beside `bounda.config.ts`, so `app/` holds only your code. Their exports and checks do not change. They have no `+types` folder: `bounda generate` writes their contracts into `.bounda/types.ts` as the `PersonalData` (`Categories`, `AutomatedDecisions`) and `Audit` (`OnPersonalDataAccess`, `OnHostRejection`) namespaces, imported with `import type { PersonalData } from "./.bounda/types"`, so the audit module gets a generated contract too. The generator no longer reads either file under `app/`: move them to the root. `bounda generate --watch` and the `bounda()` Vite plugin regenerate when either root file is added, changed or removed, and `create-bounda` scaffolds `bounda.personal-data.ts` at the root, with `bounda.*.ts` in `tsconfig.json`.
