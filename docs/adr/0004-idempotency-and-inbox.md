# ADR 0004 — Persistent idempotency and inbox

- **Status:** accepted
- **Date:** 2026-11-27

## Context

Delivery is at-least-once over HTTP and SQS. The same operation may arrive many times, through
either channel, and concurrently. In-memory deduplication is forbidden (§5.2).

## Decision

- `wager_transactions` is the idempotency store: unique `(provider_id, idempotency_key)` (keys are
  scoped per provider) and unique `(provider_id, external_transaction_id)`. The stored row (status, failure code, observed balance)
  is enough to rebuild the original response, so there is no response cache and no TTL.
- `payload_hash` = SHA-256 hex of the canonical JSON (keys sorted recursively, `undefined` dropped)
  of the business fields only. Same key + same hash → replay; otherwise → conflict.
- SQS adds an inbox keyed by `(consumer_name, message_id)`, inserted with
  `ON CONFLICT DO NOTHING` as the first statement of the same transaction as the financial effect.
- The two layers are complementary: the inbox deduplicates messages, the key deduplicates
  operations.

## Consequences

- Duplicates are resolved by PostgreSQL even across instances and channels.
- A unique-violation race (same key on two different wallets) is resolved by retrying once in a new
  transaction, which returns the replay or the conflict; a second race answers `503` so the
  provider retries with the same key.
- Retries of SQS messages are bounded by real failed attempts, counted per
  `(consumer_name, message_id)` in `message_delivery_failures`, not by the broker's receive count.
- The inbox table needs a retention job in production.
