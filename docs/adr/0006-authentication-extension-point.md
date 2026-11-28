# ADR 0006 — Authentication left as an extension point

- **Status:** accepted
- **Date:** 2026-11-27

## Context

§2 makes authentication optional, worth no points, and asks for an external identity provider if
implemented. Time is better spent on correctness, concurrency and idempotency.

## Decision

- No identity provider in this delivery.
- A global `ProviderAuthGuard` delegates to the `ProviderIdentity` port, bound to
  `AnonymousProviderIdentity`; health and metrics are always open.
- Target design: Keycloak in compose, one confidential client per provider (client credentials),
  JWT validated against the realm JWKS with `jose`, and the authenticated provider must equal the
  payload's `providerId` (otherwise `403`). SQS remains a trusted internal channel.

## Consequences

- The API is open in this delivery; enabling authentication means binding a real
  `ProviderIdentity` and rejecting anonymous requests in the guard, with no change to use cases.
