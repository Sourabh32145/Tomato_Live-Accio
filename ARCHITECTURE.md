# Architecture

Status: placeholder. Full diagram, data model and trade-offs are completed on Day 6.

Planned sections:

1. Components: Order API, dispatch worker (BullMQ), rider location ingestion, realtime gateway (SSE), payment webhook, AI support.
2. Data model: Postgres as source of truth; Redis for GEO, pub/sub and queues.
3. Dispatch safety: conditional updates in one transaction, partial unique index on pending offers, capacity CHECK constraint.
4. Trade-offs and what would change at higher scale.
