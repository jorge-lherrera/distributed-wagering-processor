# Distributed Wagering Processor

Financial service that processes wagering transactions (`BET`, `WIN`, `LOSS`, `REFUND`,
`ROLLBACK`) from multiple game providers over HTTP and SQS. It stays correct when messages are
duplicated, delivered out of order or processed concurrently by several instances.

Design decisions, trade-offs and limitations: [`ARCHITECTURE.md`](ARCHITECTURE.md).
Decision records: [`docs/adr/`](docs/adr/).

## Stack

Bun 1.4 · TypeScript 6 (strict) · NestJS 12 · MikroORM 7 · PostgreSQL 18 · SQS on MiniStack ·
Docker Compose · Zod · pino · Prometheus client.

## Requirements

- Docker with Compose v2.
- Bun 1.4.5 (only to run the tests or the service outside Docker).

## Run the stack

```bash
cp .env.example .env
docker compose up -d --build
```

This starts PostgreSQL, MiniStack, a one-shot `migrator`, a one-shot `queues-init` and **three
application instances** that each run the HTTP API, the SQS consumer, the outbox publisher and the
pending-reference worker. MiniStack keeps queues in memory, so it also recreates them itself on
every start (`docker/ministack/ready.d`); a MiniStack restart does not leave the instances without
queues.

| Service | Host address |
|---|---|
| app-1 · app-2 · app-3 | `http://localhost:3001` · `:3002` · `:3003` |
| PostgreSQL | `localhost:5432` (owner `wagering`) |
| MiniStack (SQS) | `http://localhost:4567` |

Every host port is configurable in `.env`.

### Try it

```bash
curl -s -X POST localhost:3001/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

curl -s -X POST localhost:3002/wagering/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123",
       "playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<wallet id>",
       "roundId":"round-987","gameId":"fortune-chimp","kind":"BET",
       "money":{"amount":"25.00","currency":"BRL"}}'

curl -s -X POST localhost:3003/wallets/<wallet id>/reconciliation
curl -s localhost:3001/metrics
```

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/wallets` | Create a wallet (optional `OPENING` credit) |
| `GET` | `/wallets/:walletId` | Wallet balance and version |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=` | Ledger, newest first, opaque cursor |
| `POST` | `/wallets/:walletId/reconciliation` | Stored balance vs. ledger |
| `POST` | `/wagering/transactions` | Submit a transaction (`Idempotency-Key` required) |
| `GET` | `/wagering/transactions/:transactionId` | Transaction by internal id |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Transaction by provider id |
| `GET` | `/health/live` · `/health/ready` | Liveness · readiness (PostgreSQL and SQS) |
| `GET` | `/metrics` | Prometheus metrics |

Status codes and the `failureCode` catalogue are in `ARCHITECTURE.md` §9.

SQS input: queue `wager-transactions.fifo` (DLQ `wager-transactions-dlq.fifo`), message format of
the challenge (`WagerTransactionRequested`). Integration events are published to
`wager-events.fifo`.

## Tests

The integration, concurrency and resilience suites run against **real PostgreSQL and MiniStack**
and start the application as **child processes** (up to three at a time).

```bash
docker compose up -d postgres ministack migrator queues-init

bun install
bun run test:unit          # domain and application, no infrastructure
bun run test:integration   # HTTP, schema, SQS consumer, outbox, pending references
bun run test:concurrency   # races across three instances
bun run test:resilience    # injected crashes, restarts, SIGTERM
bun run test               # everything
```

`bun run test:compose` runs every suite, unit tests included, inside a Linux container. It uses its
own Compose project (`wagering-test`, with its own database, queues and host ports 55432 and
54567), so it can run while the stack above is up. Use it for the `SIGTERM` test, which is skipped
on Windows because POSIX signals are not delivered there.

Suites run from the host share the database with the stack: stop the application services first
(`docker compose stop app-1 app-2 app-3`), or their workers pick up the outbox rows and pending
references the tests are waiting for.

Every suite that touches the database ends by asserting `wallet.balance == balance rebuilt from
the ledger` for every wallet its tests used.

## Quality checks

```bash
bun run check   # tsc --noEmit · oxlint (type-aware) · biome format · dependency-cruiser
```

Git hooks (lefthook) run the same checks on commit and validate Conventional Commits.

## Configuration

All configuration comes from environment variables, validated with Zod at start-up (the process
refuses to start with an invalid value). Defaults live in `src/config/env.ts`; the ones that matter
operationally:

| Variable | Default | Meaning |
|---|---|---|
| `APP_WORKERS` | `consumer,outbox,pending-references` | Background workers run by this instance |
| `DATABASE_LOCK_TIMEOUT_MS` | `2000` | Max wait for a wallet row lock |
| `SQS_MAX_ATTEMPTS` | `5` | Failed processing attempts before the consumer moves a message to the DLQ |
| `SQS_REDRIVE_MAX_RECEIVE_COUNT` | `50` | Broker `RedrivePolicy`, a safety net for messages that kill the process |
| `PENDING_REFERENCE_TTL_MS` | `300000` | How long a transaction waits for its reference |
| `SHUTDOWN_TIMEOUT_MS` | `20000` | Drain budget on `SIGTERM` (below the 30 s compose grace period) |

## Database migrations

```bash
MIGRATIONS_DATABASE_URL=postgres://wagering:wagering@localhost:5432/wagering bun run db:migrate
MIGRATIONS_DATABASE_URL=... bun run db:migrate:down
```

Migrations are versioned TypeScript classes with `up` and `down`, executed by the `migrator`
service before the application starts, never by the application itself.
