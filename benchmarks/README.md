# Benchmarks

How long Bounda takes to rebuild a read model from the first event: what an app waits for when it
asks a new question of its whole history.

```bash
pnpm build && pnpm generate
pnpm bench:rebuild                                     # 100,000 events, SQLite and PostgreSQL
pnpm bench:rebuild --events 1000000 --out result.json
pnpm bench:rebuild --adapter sqlite --read-model returns --runs 3
```

It prints the median, the fastest and the slowest run of each read model on each adapter; `--out`
writes them as JSON with every run, the machine and the commit. PostgreSQL needs Docker.

## What is measured

One call to `rebuildReadModel`, as `bounda rebuild` makes it, from the call to the new table in
place: opening the database, reading every event, projecting it and the swap. Starting Node and
loading the app are left out. Each run on a database is a new process. After each run the read
model is asked what it holds, and a wrong answer fails the benchmark.

Every option is at its default. The four read models cost different things:

| Read model | What it is |
|---|---|
| `orderSummary` | one row an order, which six types of event update |
| `orderRecipients` | the same, with whose the order is and the address, sealed under their key |
| `salesByDay` | a few hundred rows, each read and written again by many events |
| `returns` | one type of event in ten, about one event in a hundred |

## The history

A shop's year: orders placed, paid, packed, shipped, delivered, cancelled and returned, notes on
them, and the stock and prices of its products. Two thousand orders are under way at once, so
their events are interleaved. `src/dataset.ts` draws it from a fixed seed, so the same number of
events gives the same history anywhere; on PostgreSQL, neighbouring events of different streams
may change places. The app writes it, one command an event, which takes far longer than the
measurements: about 40 minutes for a million events on SQLite.

So each history is written once and kept: in `data/`, and for PostgreSQL in the Docker volume
`bounda-benchmarks`. A change to the domain or to the dataset writes another. To free the space,
remove both together: `rm -r benchmarks/data` and `docker volume rm bounda-benchmarks`.

## In memory

`--adapter memory` measures the adapter tests run on. It looks through the whole table for each
`update`, so the two read models of orders slow down with the square of their rows: keep it to
tens of thousands of events. Every run is in one process, which holds the history.

## Comparing two versions

Run both on the same machine, one after the other, with nothing else running. A difference smaller
than the one between the fastest and the slowest run of either says nothing.
