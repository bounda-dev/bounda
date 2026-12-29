# The master key every person's key is wrapped under, so a copy of the database opens none of
# their data without it: 32 random bytes in base64, generated for this project. Keep it secret
# and out of version control. https://docs.bounda.dev/personal-data/keys/
BOUNDA_MASTER_KEY={{masterKey}}

# The three databases of compose.yaml, for development. What each is for is in .env.example.
DATABASE_URL=postgres://postgres:postgres@localhost:5432/{{name}}
TENANT_KEYS_URL=postgres://postgres:postgres@localhost:5432/{{name}}_keys
FORGET_LEDGER_URL=postgres://postgres:postgres@localhost:5432/{{name}}_ledger
