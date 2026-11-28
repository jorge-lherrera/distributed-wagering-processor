# ADR 0003 — Wallet concurrency: pessimistic row lock

- **Status:** accepted
- **Date:** 2026-11-27

## Context

Several instances process operations for the same wallet at the same time (§8). The balance must
never go negative and no update may be lost. A global lock is forbidden (§5.6) and the broker's
ordering cannot be relied on (§5.3).

## Decision

- Every financial write locks its wallet row first (`SELECT … FOR UPDATE`, MikroORM
  `LockMode.PESSIMISTIC_WRITE`) in `READ COMMITTED`, then reads, decides and writes.
- The wallet `UPDATE` also checks `version = expected`; a mismatch aborts the transaction.
- `CHECK (balance >= 0)` and deferred balance/ledger triggers are the final guard.
- One lock order for every flow: inbox → wallet → transactions → inserts → wallet update.
- `lock_timeout` 2 s, `statement_timeout` 5 s, `idle_in_transaction_session_timeout` 10 s;
  SQLSTATE `40P01`, `40001`, `55P03` retry the unit of work up to 3 times with jitter, then `503`.

## Considered options

| Option | Outcome | Reason |
|---|---|---|
| Optimistic locking with retries | Rejected as primary | Under a hot wallet most attempts fail and retry; latency and load grow with contention. Kept as a secondary guard (`version`). |
| Conditional atomic `UPDATE … WHERE balance >= amount` | Rejected as primary | Protects the balance but not the decision as a whole (references, reversals, idempotency) nor the ledger chain. |
| `SERIALIZABLE` | Rejected | More aborts, no extra guarantee once the row is locked. |
| Advisory locks | Rejected | Invisible to the schema and to anyone inspecting locks on the table. |

## Consequences

- Correct with any number of instances; contention is per wallet only.
- One wallet's throughput is bounded by the lock hold time (one short transaction).
