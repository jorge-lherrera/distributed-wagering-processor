# ADR 0005 — Transactional outbox with a polling publisher

- **Status:** accepted
- **Date:** 2026-11-27

## Context

Events must never be published before the financial transaction commits (§5.4), and no committed
event may be lost, even if the process dies right after the commit (§11). Several publishers run
at the same time.

## Decision

- Events are inserted in `outbox_messages` inside the business transaction.
- Every instance runs a publisher that claims due rows with `FOR UPDATE SKIP LOCKED`, only the
  oldest unpublished row per wallet, sends them with `SendMessageBatch` to `wager-events.fifo`
  (`MessageGroupId = walletId`, `MessageDeduplicationId = eventId`), and marks them published or
  schedules a retry with exponential backoff in the same short transaction.
- Delivery is at least once; consumers deduplicate by `eventId` and use `walletVersion` to detect
  gaps: it grows by exactly one per `WalletBalanceChanged` of a wallet, starting at 1 (or 2 for a
  wallet opened at `0.00`).

## Considered options

| Option | Outcome | Reason |
|---|---|---|
| Publish after commit from the request | Rejected | A crash between commit and send loses the event. |
| CDC (Debezium / logical replication) | Rejected | Extra infrastructure for one table; the polling publisher meets the requirement. |
| `LISTEN/NOTIFY` wake-ups | Deferred | Lower latency, but polling at 250 ms is enough and has fewer moving parts. |

## Consequences

- No event leaves before its commit; none is lost; duplicates carry the same `eventId`.
- Per-wallet order is kept across publishers, at the cost of one event per wallet per claim.
