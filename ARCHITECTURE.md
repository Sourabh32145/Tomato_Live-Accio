# Architecture

Tomato Live is one Node.js service with three parts running in the same process: the HTTP API, a dispatch worker, and a live-tracking stream. It keeps its source of truth in PostgreSQL and its fast-changing state (rider positions, queues, live routes) in Redis.

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app / simulator]
    R[Restaurant]
    RD[Rider app]
    P[Payment provider]
    B[Browser: /track]
  end

  subgraph Service["Render: one Node process"]
    API[Fastify API<br/>auth, orders, offers, webhook, support]
    W[Dispatch worker<br/>BullMQ, concurrency 10]
    S[Sweeper and reconciler<br/>timers in the same process]
    T[Tracking hub<br/>one shared Redis subscriber]
  end

  subgraph Data["Managed services, Singapore"]
    PG[(Neon PostgreSQL<br/>source of truth)]
    RD2[(Redis Cloud, 30 MB<br/>GEO, queues, pub/sub)]
  end

  LLM[DeepSeek API]

  C -->|orders, status| API
  R -->|ACCEPTED, READY| API
  RD -->|pings every 5 s| API
  RD -->|accept offer| API
  P -->|signed webhook| API
  B -->|SSE /track| T
  C -->|/api/support/ask| API
  API -->|tool-calling| LLM

  API --> PG
  API -->|GEOADD, ZADD| RD2
  API -->|enqueue on READY| RD2
  W --> PG
  W -->|GEOSEARCH| RD2
  S --> PG
  S --> RD2
  T -->|subscribe order:id| RD2
  API -->|publish status and location| RD2
```

## Components

| Part | Where | What it does |
|---|---|---|
| HTTP API | `src/app.ts`, `src/modules/*/routes.ts` | Validation, auth, one error format, OpenAPI at `/docs` |
| Orders | `src/modules/orders` | State machine, idempotent creation, visibility rules, timeline |
| Payments | `src/modules/payments` | HMAC check on the raw body, 5 minute replay window, dedupe by event id |
| Rider locations | `src/modules/riders/locationStore.ts` | Pings write only to Redis: a GEO set and a last-seen sorted set |
| Dispatch | `src/modules/dispatch` | Queue job per READY order; nearest-rider search; offers with a 30 second expiry |
| Batching and surge | `dispatch/batching.ts`, `dispatch/surge.ts` | Rank riders already carrying a compatible order first; raise multiplier when orders wait |
| Tracking | `src/modules/tracking` | Route cache in Redis, ETA on each ping, SSE stream per watcher |
| AI support | `src/modules/support` | Tool calls against the same visibility checks; template fallback |
| Rate limiting | `src/app.ts` | Per caller (token hash, or IP), counted in Redis. The app trusts `X-Forwarded-For` (`trustProxy`) so the IP is the real client behind Render's proxy |

## Data model

PostgreSQL holds everything that must survive a restart or be audited.

```mermaid
erDiagram
  users ||--o| restaurants : "owns"
  users ||--o| riders : "is"
  users ||--o{ orders : "places"
  restaurants ||--o{ orders : "receives"
  riders ||--o{ orders : "carries"
  orders ||--o{ order_events : "timeline"
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : "receives"
  orders ||--o{ payment_events : "paid by"
  users ||--o{ idempotency_keys : "owns"
  orders ||--o{ idempotency_keys : "created by"
```

Key rules in the schema, not only in code:
- `riders` has `CHECK (active_orders BETWEEN 0 AND capacity)`, so a rider can never be over-assigned, even if application code is wrong.
- `offers` has a partial unique index on `(order_id) WHERE status = 'PENDING'`, so only one live offer per order exists at a time, even with parallel workers.
- `offers` is unique on `(order_id, rider_id)`, so a rider is never offered the same order twice.
- `idempotency_keys` is keyed by `(customer_id, key)`, so a retry can't create a second order.
- `payment_events.id` is the provider's event id, so a repeated webhook is recorded once.
- `order_events` is append-only and is the source for tracking history, AI answers and delay classes.

Redis holds only short-lived state:

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO set | rider positions for nearest-rider search |
| `riders:seen` | sorted set | last ping time; anything older than 60 s is offline |
| `order:{id}:route` | hash | cached status, rider, restaurant and drop-off, so pings need no SQL |
| `rider:{id}:orders` | set | the rider's orders that are not yet delivered |
| `rider:{id}:pos` | hash | last position and smoothed speed |
| `order:{id}` | pub/sub channel | status and location events for watchers |
| `dispatch` | BullMQ queue | dispatch and offer-timeout jobs |

## Main flows

**Placing and paying.** `POST /api/orders` checks the `Idempotency-Key` in the same transaction as the insert. The payment webhook is verified against the raw request bytes, then recorded and applied in one transaction. The order moves to ACCEPTED only after payment (unless `AUTO_ACCEPT_ON_PAYMENT` is set).

**Dispatch.** Setting an order to READY adds a job to the queue and returns immediately. The worker searches nearby riders, widening from 3 km to 5 km and 8 km. It locks each candidate rider's row, checks capacity including pending offers, and inserts one offer that expires in 30 seconds. An accept is a single transaction with three conditional updates: the offer must still be PENDING and unexpired, the order must still be READY and unassigned, and the rider must have a free slot. Any zero-row result rolls everything back.

**Offer expiry and recovery.** A delayed job expires each offer at 30 seconds and re-dispatches the order. A reconciler runs every 15 seconds: it expires overdue offers, and re-queues READY orders that have no rider and no live offer, if they became READY in the last 30 minutes. This covers a crash between saving the order and enqueuing the job. Each order has at most one dispatch job at a time (its BullMQ job id is fixed per order), and finished jobs are removed, so repeated reconciler passes do not pile up duplicate retries.

**Tracking.** A rider ping writes to Redis only. It updates the position and speed, then publishes a location event, with the ETA, to each live order that rider carries. The SSE endpoint subscribes first, then sends a snapshot, and buffers anything published during that moment so no event is lost.

## Trade-offs and limits

- **One process for API, worker and sweepers.** Simple to deploy and reason about, and one free instance is enough for the load we tested. The cost: API traffic and dispatch compete for the same CPU. The instance has a 0.15 CPU limit, so under heavy load dispatch latency rises first. Splitting the worker into its own service is the first step if that becomes a problem.
- **Redis Cloud free tier (30 MB, no persistence, no TLS, `noeviction`).** Rider positions and queued jobs would be lost on a Redis restart. Recovery relies on two things: riders re-send positions every 5 seconds, and the reconciler re-queues READY orders from Postgres. The connection is not encrypted, so it runs over the public internet in plain text. This is acceptable for a demo with test data and would not be for production; the fix is a paid tier with TLS and persistence.
- **Neon free tier.** The database can auto-suspend when idle, so the first request after a quiet period is slower. Health checks do not touch the database, so they don't wake it.
- **No reservation of a rider before payment.** Dispatch runs only on READY orders, which are paid and accepted, so no rider is held for an unpaid order.
- **Stale unassigned orders stop being re-dispatched after 30 minutes.** A READY order with no rider is re-queued by the reconciler only while it is less than 30 minutes old (`STALE_AFTER_MINUTES`). Older ones stay READY in Postgres and are visible to ops, and the restaurant can still cancel them. The live database showed that unlimited retries of old orders starved the queue. A real service would cancel or escalate these; this build only stops retrying them.
- **Batching is a preference, not a route.** Compatible riders are ranked first, but ETAs for the second order are computed from the rider's position to each drop-off in turn, not as an optimised route.
- **Surge is one multiplier.** It is recorded on each order and widens the search, but it does not change prices. The value is cached for five seconds per process, so it can lag briefly.
- **Rate limits are per process when Redis is not configured.** With Redis (as deployed), the counters are shared.
- **AI answers are checked, not trusted.** Status and ETA always come from the database. A model answer that names a different status is discarded. If the model fails or takes more than 8 seconds, a template answer is returned.
- **`orders.delay_reason` is unused.** Delay classes are computed from the timeline when they are read, so they are always current and never stale.

## Security

- Passwords are hashed with bcrypt (cost 10). Tokens are HS256 JWTs with `sub` and `role`.
- Every order read goes through one visibility check: customers see their own orders, restaurants their own, riders their assignments, and admins everything. Anyone else gets 404, the same as for a missing order.
- The payment webhook is checked against the raw body before any parsing, using a constant-time comparison.
- Secrets come from environment variables only. `.env` is ignored by git.
