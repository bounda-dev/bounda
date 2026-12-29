# PostgreSQL for development, with the three databases bounda.config.ts asks for, at the addresses
# in .env. `docker compose up --wait` starts it and `docker compose down` stops it; `--volumes`
# deletes the data too.
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: "{{name}}"
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - postgres:/var/lib/postgresql/data
    configs:
      - source: databases
        target: /docker-entrypoint-initdb.d/databases.sql
    healthcheck:
      # Over TCP, which the server answers only once it has created the databases, and in the last
      # of them: a first start cut short leaves a server without them, which has to be deleted.
      test:
        - CMD
        - psql
        - --host=127.0.0.1
        - --username=postgres
        - --dbname={{name}}_ledger
        - --command=SELECT 1
      interval: 1s
      retries: 60

configs:
  databases:
    content: |
      CREATE DATABASE "{{name}}_keys";
      CREATE DATABASE "{{name}}_ledger";

volumes:
  postgres:
    # This project's own: another one created in a folder of the same name has another master key,
    # which does not open what is kept here.
    name: bounda-postgres-{{volumeId}}
