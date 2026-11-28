# Architecture

How the Distributed Wagering Processor keeps money correct under duplicated, out-of-order and
concurrent delivery across several instances, and why it is built this way.

## 1. Overview

```mermaid
flowchart LR
  P[Game providers] -- HTTP --> A1[app-1]
  P -- HTTP --> A2[app-2]
  P -- HTTP --> A3[app-3]
  P -- WagerTransactionRequested --> Q[(wager-transactions.fifo)]
  Q --> A1 & A2 & A3
  Q -. failed .-> DLQ[(wager-transactions-dlq.fifo)]
  A1 & A2 & A3 <--> DB[(PostgreSQL)]
  A1 & A2 & A3 -- outbox publisher --> E[(wager-events.fifo)]
```

Three identical instances run every role: HTTP API, SQS consumer, outbox publisher and
pending-reference worker (`APP_WORKERS`). Running all roles everywhere is deliberate: it proves
that each of them is safe with several copies running at once. PostgreSQL is the only source of
truth; the broker is a transport whose ordering and deduplication are treated as optimisations.

## 2. Structure

Modular monolith, hexagonal inside each module, NestJS feature modules.

```
src/
  shared/        Money, base errors, IntegrationEvent, ports (UnitOfWork, Clock, IdGenerator),
                 infrastructure (database, SQS client, logging, metrics, health, auth)
  modules/
    wagering/    the bounded context: Wallet, WagerTransaction, WalletLedgerEntry, settlement policy,
                 use cases, MikroORM repositories, HTTP controllers, SQS handler, worker
    messaging/   technical: inbox, outbox, SQS consumer runner, outbox publisher (knows no business)
  migrations/    versioned, reversible migrations
  scripts/       migrator and queue bootstrap (one-shot compose services)
```

| Layer | Contains | May import |
|---|---|---|
| `domain` | aggregates, value objects, domain errors, events, settlement policy | its own domain, `shared/domain`, `big.js` |
| `application` | use cases, queries, ports (abstract classes) | `domain`, other modules' `application` |
| `infrastructure` | MikroORM repositories, SQS adapters, workers, telemetry | `application`, `domain` |
| `presentation` | controllers, SQS handler, request contracts (Zod) | `application` |

The rules are enforced by `dependency-cruiser` (`bun run check:deps`), not by convention
([ADR 0001](docs/adr/0001-code-quality-tooling.md)). Use cases have no NestJS decorators; they are
plain classes wired with `useFactory`.

**One bounded context, not two.** Transaction, balance, ledger, inbox and outbox must commit in
the same SQL transaction (§6.5, §11). Splitting wallets and wagering into separate contexts would
force eventual consistency between them, which the challenge rules out. In a larger platform the
wallet would usually be its own service; here that is a conscious simplification.

## 3. Domain model

- **`Money`** — immutable value object over `big.js` in strict mode (a `number` argument throws).
  Input contract: decimal string with exactly two decimals, no sign, no exponent, at most 17
  integer digits (fits `NUMERIC(19,2)`). Invalid input is rejected, never rounded. Operations across
  currencies throw `CurrencyMismatchError`. Serialised as `{ "amount": "25.00", "currency": "BRL" }`.
- **`Wallet`** (aggregate root) — `open`, `rehydrate`, `debit`, `credit`. Each balance change
  returns the `WalletLedgerEntry` that records it, so balance and ledger cannot diverge inside the
  model. `version` starts at 1 (including the `OPENING` credit, as in the §9 example) and increases
  by one only when the balance changes.
- **`WalletLedgerEntry`** — frozen object, `create` checks `balanceBefore ± amount = balanceAfter`,
  positive amount and non-negative balances. Carries `walletVersion`, which numbers the wallet's
  entries without gaps.
- **`WagerTransaction`** (aggregate root) — explicit state machine:

```mermaid
stateDiagram-v2
  [*] --> PENDING: create
  PENDING --> PROCESSED
  PENDING --> REJECTED
  PENDING --> PENDING_REFERENCE
  PENDING --> FAILED
  PENDING_REFERENCE --> PENDING_REFERENCE: rescheduled
  PENDING_REFERENCE --> PROCESSED
  PENDING_REFERENCE --> REJECTED
  PENDING_REFERENCE --> FAILED
  PROCESSED --> [*]
  REJECTED --> [*]
  FAILED --> [*]
```

  Leaving a terminal state throws `InvalidTransactionStateError`; the same table is enforced by a
  database trigger. `PENDING` is the in-memory birth state; in the synchronous path a transaction is
  persisted already settled.
- **Settlement policy** (`transaction-settlement.ts`) — a pure function that decides
  *apply / reject(code) / wait for reference* from the transaction, the locked wallet, the resolved
  reference and its existing reversals, and then applies the decision through the aggregates.
  Business rejections are results that get persisted and replayed, not exceptions.
- **Inbox / Outbox messages and `IntegrationEvent`** follow the challenge skeletons. Each event is a
  subclass that fixes `eventType` and `version`; `data` carries `MoneyProps` strings only.

## 4. Persistence and transactions

**ORM: MikroORM 7.** Preferred by the challenge, and it gives `em.transactional()` with an
explicit `IsolationLevel`, `LockMode` and a forked `EntityManager` per unit of work. The domain
never sees it: persistence records are `EntitySchema` definitions (no decorators) in
`infrastructure/persistence`, and mappers rebuild aggregates only through `rehydrate`.

**`Money` mapping.** Amounts are `NUMERIC(19,2)` plus a `char(3)` currency column. MikroORM's
`decimal` type hydrates them as strings, which go straight into `Money.from` — no value ever passes
through a JavaScript `number`.

**Transaction strategy.** A `UnitOfWork` port (`uow.run(work)`) wraps `em.fork().transactional()`
in `READ COMMITTED`. Repositories use the context-bound `EntityManager`, so everything inside one
`run` shares the transaction. Financial writes use `em.insert` / `em.nativeUpdate` instead of
change-tracking flushes: statement order then follows the lock order below, and the version guard
on the wallet update is explicit. Reads that need one snapshot (reconciliation) run in
`REPEATABLE READ, READ ONLY`.

## 5. Concurrency

**Unit of concurrency: the wallet row** ([ADR 0003](docs/adr/0003-wallet-concurrency.md)).

1. Every financial write starts by locking the wallet with `SELECT … FOR UPDATE`
   (`LockMode.PESSIMISTIC_WRITE`). Requests for the same wallet serialise on that row, whichever
   instance receives them; different wallets never wait for each other. There is no global lock.
2. The wallet update carries `WHERE version = :expected` and fails loudly if no row matched — a
   second guard against lost updates.
3. `CHECK (balance >= 0)` and the deferred ledger-consistency triggers are the last line of
   defence (§6).
4. Single lock order everywhere, workers included: inbox row → wallet row → transaction rows →
   inserts (transaction, ledger entry, outbox) → wallet update. This removes deadlock cycles.
5. Session limits: `lock_timeout` 2 s, `statement_timeout` 5 s,
   `idle_in_transaction_session_timeout` 10 s. Deadlock (`40P01`), serialization failure (`40001`)
   and lock timeout (`55P03`) retry the whole unit of work up to three times with jittered backoff
   (`wagering_lock_conflicts_total`, `wagering_retries_total`), then surface as `503`.

Why pessimistic: a hot wallet under optimistic locking turns into a retry storm whose cost grows
with contention; `SERIALIZABLE` adds aborts without adding guarantees here; advisory locks are
invisible to the schema. The price is that one wallet's throughput is bounded by its lock — the
right trade-off for a balance that must never go negative.

**Mandatory scenario (§8)** — balance `100.00`, two concurrent `80.00` bets: the second waits for
the lock, sees `20.00`, and is rejected with `INSUFFICIENT_FUNDS`; one debit entry, final balance
`20.00`. Covered by `test/concurrency` across three instances, ten rounds, with retries.

## 6. Guarantees in the schema

| Guarantee | Enforced by |
|---|---|
| One wallet per player and currency | `uq_wallets__player_id_currency` |
| Balance never negative | `ck_wallets__balance_non_negative`, ledger balances `CHECK >= 0` |
| Ledger arithmetic | `ck_wallet_ledger_entries__arithmetic` (`after = before ± amount`), `amount > 0` |
| One ledger entry per transaction and wallet | `uq_wallet_ledger_entries__transaction_wallet` |
| Gapless per-wallet ledger sequence | `uq_wallet_ledger_entries__wallet_version` |
| Balance and ledger always agree | deferred constraint triggers on `wallets` and `wallet_ledger_entries`: at commit the wallet's balance and version equal its last entry, the chain is continuous, and the entry belongs to a `PROCESSED`, balance-moving transaction with the same amount and currency |
| Version moves only with the balance | `trg_wallets__guard_update` |
| Ledger is append-only | triggers reject `UPDATE`, `DELETE`, `TRUNCATE`; the application role has no `UPDATE`/`DELETE` grant |
| Transactions and wallets are never deleted | `BEFORE DELETE` / `TRUNCATE` triggers |
| Idempotency | `uq_wager_transactions__idempotency_key`, `uq_wager_transactions__provider_external` |
| A reference is reverted once per kind | partial unique index `uq_wager_transactions__single_reversal` |
| Valid state transitions, immutable business columns | `trg_wager_transactions__guard_update` |
| `REFUND`/`ROLLBACK` carry a reference; failure code iff `REJECTED`/`FAILED`; terminal ⇔ `processed_at` | `CHECK` constraints |
| Inbox deduplication | primary key `(consumer_name, message_id)` |

Two roles: `wagering` owns the schema and runs migrations; `wagering_app` (used by the service) has
only the grants it needs, at column level for updates (wallet balance/version/updated_at,
transaction state columns, outbox delivery columns). Enumerations are `text + CHECK`, which revert
cleanly in `down` migrations. `test/integration/schema.int.spec.ts` attacks each guarantee with
direct SQL and runs the migrations `up → down → up` on a scratch database.

## 7. Idempotency

([ADR 0004](docs/adr/0004-idempotency-and-inbox.md))

- `Idempotency-Key` is mandatory and is the source of truth. `wager_transactions` itself is the
  idempotency store: no response table, no TTL, no in-memory cache.
- **`payloadHash`** = SHA-256 (hex) of the canonical JSON of the business fields `providerId`,
  `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money`,
  `referenceExternalTransactionId` (omitted when absent). Canonical JSON: object keys sorted
  recursively by code point, `undefined` dropped, no whitespace (`JSON.stringify`). Transport data
  (headers, `messageId`, `occurredAt`) is excluded, so HTTP and SQS produce the same hash.
- Under the wallet lock the use case looks the operation up by key and by
  `(providerId, externalTransactionId)`:
  same key and hash → **replay** (original status, failure code and the balance observed at the
  time, `idempotentReplay: true`, header `Idempotent-Replayed: true`, same HTTP status);
  anything else → **`409 IDEMPOTENCY_CONFLICT`**. A different key for an already-applied provider
  transaction is a conflict, never a second application.
- Races the lock cannot see (same key, different wallet) end in a unique violation; the use case
  retries once in a new transaction, which then returns the replay or the conflict.
- A request identical to one still in flight waits on the wallet lock and is answered as a replay.

## 8. Business rules and interpretations

| Rule | Behaviour |
|---|---|
| `BET` | debit; `INSUFFICIENT_FUNDS` if the balance is short |
| `WIN` | credit; reference to a `BET` of the same round is optional and validated when present |
| `LOSS` | processed without balance change or ledger entry (amount may be `0.00`); optional `BET` reference |
| `REFUND` | credit equal to a `PROCESSED` `BET` |
| `ROLLBACK` | inverse of a `PROCESSED` `BET`, `WIN` or `REFUND`, same amount |
| Reversal that would overdraw | `REVERSAL_WOULD_OVERDRAW` (distinct from `INSUFFICIENT_FUNDS`) |

Interpretations adopted where the challenge is open:

- **Reference coherence.** The reference is looked up by `(providerId, referenceExternalTransactionId)`
  and must match player, wallet, round and currency (`REFERENCE_MISMATCH`), be of an allowed kind
  (`REFERENCE_KIND_NOT_ALLOWED`) and, for reversals, have the same amount
  (`REFERENCE_AMOUNT_MISMATCH`). A `REJECTED`/`FAILED` reference gives `REFERENCE_NOT_PROCESSED`.
- **Double reversal.** Rule 4 forbids reverting a reference twice with the same kind (also in the
  schema). Additionally, a `REFUND` and a `ROLLBACK` cannot both be effective on the same `BET`:
  that would be a double credit (§3). A reversal stops being effective once it is itself rolled
  back. → `REFERENCE_ALREADY_REVERSED`.
- **Missing reference in the payload** of `REFUND`/`ROLLBACK`, a reference on a `BET`, an `OPENING`
  submitted from outside, a zero amount on a balance-moving kind: invalid payload (`400`, or DLQ on
  SQS), nothing persisted — `WagerTransaction.create` validates them.
- **Unknown wallet:** `404` (DLQ on SQS), nothing persisted. **Wallet of another player:**
  persisted as `REJECTED` / `WALLET_PLAYER_MISMATCH`, without exposing that wallet's balance.
- **Currency different from the wallet's:** `REJECTED` / `CURRENCY_MISMATCH`. The model is
  multi-currency; a player may hold one wallet per currency.
- **`OPENING`:** internal kind created with the wallet when the initial balance is positive, with
  provider `internal`, external id `opening:<walletId>`, round `wallet-opening`, game `wallet`.
  It emits `WagerTransactionProcessed` and `WalletBalanceChanged`.
- **Replay of a pending transaction** returns its current state: still `202` while pending, the
  terminal result (and the balance observed when it was applied) once resolved.
- **`FAILED`** is reserved for a persisted transaction that cannot complete for a permanent,
  non-business reason. No current flow produces it: infrastructure errors roll the transaction back
  and are retried, and an unresolved reference ends as `REJECTED` at its TTL.
- **Reconciliation** never modifies data. It reads balance and ledger in one `REPEATABLE READ`
  snapshot; a divergence is logged at error level, counted in
  `wagering_reconciliation_divergences_total` and returned with `consistent: false`.

## 9. HTTP contract

| Situation | Status | Body |
|---|---|---|
| Wallet created | `201` | `{ id, playerId, balance, version }` |
| Transaction applied (`PROCESSED`) | `201` | `{ transactionId, status, balance, idempotentReplay }` |
| Accepted, waiting for reference (`PENDING_REFERENCE`) | `202` | same shape |
| Business rejection (`REJECTED`) | `422` | same shape + `failureCode` |
| Replay | status of the original | original body with `idempotentReplay: true` |
| Invalid payload, missing `Idempotency-Key`, bad cursor | `400` | problem details |
| Unknown wallet or transaction | `404` | problem details |
| Idempotency conflict, duplicate wallet | `409` | problem details |
| Transient infrastructure failure (database down, lock contention) | `503` + `Retry-After` | problem details |
| Unexpected error | `500` | problem details without internals |

Errors use RFC 9457 `application/problem+json` with a stable `code` and the `correlationId`.
A provider can decide mechanically: `2xx`/`422` are final, `503` is retried with the same key,
`400`/`409` need a corrected request.

**`failureCode` catalogue** (stable, never renamed): `INSUFFICIENT_FUNDS`,
`REVERSAL_WOULD_OVERDRAW`, `CURRENCY_MISMATCH`, `WALLET_PLAYER_MISMATCH`, `REFERENCE_NOT_FOUND`,
`REFERENCE_NOT_PROCESSED`, `REFERENCE_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`,
`REFERENCE_AMOUNT_MISMATCH`, `REFERENCE_ALREADY_REVERSED`, `PROCESSING_FAILED` (reserved for
`FAILED`).

**API error codes:** `INVALID_PAYLOAD`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_CURSOR`,
`WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND`, `IDEMPOTENCY_CONFLICT`, `WALLET_ALREADY_EXISTS`,
`SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`.

**Ledger cursor:** base64url of `{"v": <walletVersion>}`; pages go newest first with
`wallet_version < cursor`. Versions are immutable and dense, so pages stay stable while new
entries arrive. `limit` 1–100, default 50.

## 10. SQS processing

([ADR 0004](docs/adr/0004-idempotency-and-inbox.md))

- The handler validates the message (Zod), builds the same command as HTTP and calls the **same
  use case**, adding an inbox receipt.
- **Inbox:** the first statement of the transaction is
  `INSERT … ON CONFLICT (consumer_name, message_id) DO NOTHING`. If the row exists the message is
  a duplicate and is acknowledged without effect; the same `messageId` with a different payload
  hash goes to the DLQ (`inbox_payload_conflict`). Because the inbox row commits with the
  financial effect, a crash before commit leaves no trace and the redelivery applies it once.
  The inbox deduplicates *messages*; the idempotency key deduplicates *operations* (same operation
  in two messages, or via HTTP and SQS).
- **Ack after commit:** `DeleteMessage` is called only after the transaction commits. A crash in
  between causes a redelivery that hits the inbox.
- **Error classes:**
  business rejection → persisted result, ack;
  permanent (invalid JSON or contract, unknown wallet, idempotency or inbox conflict) → DLQ
  immediately, with a `deadLetterReason` attribute;
  transient (anything else: database down, lock contention) → `ChangeMessageVisibility` with
  backoff `min(2^receiveCount, 60)` s; after `SQS_MAX_RECEIVE_COUNT` (5) deliveries → DLQ
  (`max-attempts-exceeded`). The queue's `RedrivePolicy` (6 receives) is a safety net.
- **FIFO:** `MessageGroupId = walletId`. When a message is retried, the rest of its group in the
  same batch is released, so order is kept as much as the broker allows. Correctness does not depend
  on it: out-of-order references are handled by the pending-reference flow and the database.
- **Shutdown (`SIGTERM`):** consumers stop polling, the in-flight message finishes, received but
  unprocessed messages get their visibility reset to 0, then the SQS client and the pool close. The
  drain budget (20 s) is below the compose grace period (30 s).

## 11. Transactional outbox

([ADR 0005](docs/adr/0005-transactional-outbox.md))

- Events are rows of `outbox_messages`, inserted in the same transaction as the financial change.
  Nothing is sent to the broker from the request path, so no event can leave before its commit.
- **Publisher** (every instance): a short transaction claims up to 10 due rows with
  `FOR UPDATE SKIP LOCKED`, taking only the **oldest pending row of each wallet** (no earlier
  unpublished row for the same `aggregate_id`). It sends them with `SendMessageBatch`, then marks
  them published or schedules a retry (`attempts`, `next_attempt_at`, 1 s doubling up to 60 s,
  `last_error`) in a single `UPDATE … FROM (VALUES …)` for the whole batch, and commits. Events
  are never discarded.
- **At least once:** a crash after sending and before marking resends the same rows with the same
  `eventId`. `MessageDeduplicationId = eventId` removes most duplicates in the broker; consumers
  must deduplicate by `eventId` and can detect gaps with `walletVersion`. Several publishers never
  send the same row at the same time (row locks) and never reorder a wallet's events (oldest-first
  claim).
- Event destination: `wager-events.fifo`, an addition to the queues named in the challenge,
  `MessageGroupId = walletId`. The `aggregateId` of every event is the wallet id: it is the ordering
  and consistency boundary.
- Events: `WagerTransactionProcessed` (including `LOSS` and `OPENING`), `WagerTransactionRejected`,
  `WalletBalanceChanged` (only when the balance changes), `WagerTransactionPendingReference`.

## 12. Out-of-order references

- A transaction whose reference is missing (or still pending) is stored as `PENDING_REFERENCE`
  with `next_attempt_at`, and `WagerTransactionPendingReference` is emitted. HTTP answers `202`.
- The **pending-reference worker** (every instance) claims due rows with a single
  `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED) RETURNING`, moving `next_attempt_at` 30 s ahead
  as a lease. Each claim is resolved in its own transaction that **locks the wallet first** and
  re-reads the transaction, so it follows the global lock order and cannot race the request path.
- Backoff: 1 s doubling up to 60 s, never past the deadline. **TTL: 5 minutes** from creation, then
  `REJECTED` / `REFERENCE_NOT_FOUND` with `WagerTransactionRejected`. Five minutes covers the
  queue's own retry budget (5 deliveries with backoff up to 60 s) with room to spare, while keeping
  a provider's round open for a bounded time. Configurable via `PENDING_REFERENCE_*`.

## 13. Observability

- **Logs:** JSON on stdout with pino. HTTP logs carry `correlationId` (from `X-Correlation-Id`,
  or generated and returned in the response header); request and response bodies, `Authorization`
  and cookies are never logged. Use cases and workers log `transactionId`, `walletId`,
  `providerId`, `messageId` and failure codes, never amounts or full payloads. The correlation id
  travels into events as `correlationId`/`causationId` (SQS uses the `messageId`).
- **Metrics** (`GET /metrics`, Prometheus): `wagering_transactions_total{kind,status,channel}`,
  `wagering_rejections_total{failure_code}`, `wagering_duplicates_total{layer}`,
  `wagering_retries_total{operation,reason}`, `wagering_dlq_messages_total{reason}`,
  `wagering_lock_conflicts_total{sqlstate}`, `wagering_outbox_lag_seconds`,
  `wagering_outbox_pending_messages`, `wagering_outbox_published_total`,
  `wagering_processing_duration_seconds{channel,kind}`,
  `wagering_reconciliation_divergences_total`.
- **Health:** `/health/live` (process only) and `/health/ready` (PostgreSQL ping and SQS
  `GetQueueAttributes`, 1.5 s timeout each). Both open, as required.

## 14. Authentication

Not implemented, as allowed by §2 ([ADR 0006](docs/adr/0006-authentication-extension-point.md)).
The extension point is in place: a global `ProviderAuthGuard` that skips health and metrics and
delegates to the `ProviderIdentity` port, bound today to `AnonymousProviderIdentity`.
Intended design: Keycloak in the compose stack, one confidential client per provider using the
client-credentials grant, JWT validation against the realm's JWKS (`jose`), and a check that the
token's provider claim equals the `providerId` of the payload. SQS messages stay a trusted internal
channel, but their `providerId` is still validated by the domain rules.

## 15. Testing

| Suite | Command | Against |
|---|---|---|
| Unit | `bun run test:unit` | domain and application, no infrastructure |
| Integration | `bun run test:integration` | real PostgreSQL + MiniStack, service as child process |
| Concurrency | `bun run test:concurrency` | three instances in parallel |
| Resilience | `bun run test:resilience` | injected crashes, kills, restarts, `SIGTERM` |

Mapping to §13: same bet ×50 in parallel, the 80/80 scenario, distinct wallets in parallel and a
hot wallet across three instances (`test/concurrency`); worker killed after commit and before ack,
crash before commit, publisher killed after sending, instances killed and restarted mid-traffic,
graceful `SIGTERM` (`test/resilience`); inbox and redelivery, retry and DLQ (`sqs-consumer`);
three concurrent publishers and broker outage (`outbox`); reversal before its reference over HTTP
and SQS, TTL expiry and three concurrent workers (`pending-references`); constraints, privileges
and reversible migrations (`schema`). Crashes are injected with `FAULT_INJECTION=true` and
`FAULT_POINTS` (`process-transaction:before-commit`, `consumer:after-commit-before-ack`,
`outbox:after-publish-before-mark`), which call `process.exit(137)` at that exact point; the
injector is a no-op otherwise.

Every database test ends with the invariant `wallet.balance == ledger balance` (and
`balance >= 0`) for the wallets it touched. Parallelism is real (concurrent HTTP requests and
processes); waits poll for a condition instead of sleeping for a fixed time.

## 16. Trade-offs and limitations

- **Hot-wallet throughput** is bounded by one row lock: requests for the same wallet are processed
  one at a time. Different wallets scale with instances and the connection pool.
- **Outbox ordering vs. throughput:** one pending event per wallet per claim keeps per-wallet order
  with several publishers, at the cost of draining a single busy wallet's backlog one event per
  round trip.
- **MiniStack is an emulator.** FIFO deduplication, group locking, visibility changes and receive
  counts were verified against it; behaviour of real SQS under load was not.
- **The inbox grows without bound;** production would add a retention job (rows older than the
  broker's retention period can be removed safely).
- **`REFUND` + `ROLLBACK` on the same `BET`** is prevented by the application under the wallet
  lock; the schema only enforces the same-kind rule.
- **Single currency exercised.** Flows run in `BRL`; multi-currency is modelled and the mismatch
  rejection is tested, but no currency conversion exists.
- **No partial reversals**, as stated in the challenge.
- **Load test** not included.
