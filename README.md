# Tomato Live: order dispatch and live tracking backend

Backend for Tomato's order flow: orders are placed through an idempotent API, paid through a signed webhook, dispatched to the nearest free rider by an async queue worker, and tracked live (SSE) with an ETA. One deployable, clear modules.

Status: work in progress (Day 1 of the build window). See the feature status table below.

## Setup

Requirements: Node.js 22+, PostgreSQL 16, Redis 7 (or `docker compose up -d postgres redis`).

```bash
cp .env.example .env        # fill in values; never commit .env
npm ci
npm run migrate             # applies src/db/migrations/*.sql
npm run dev                 # http://localhost:3000  (OpenAPI docs at /docs)
```

Tests:

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato_test TEST_REDIS_URL=redis://localhost:6379/15 npm test
```

Integration tests truncate `TEST_DATABASE_URL` and flush `TEST_REDIS_URL`, so point them at dedicated databases. They refuse hosted (neon.tech) URLs.

## Environment

See `.env.example`. Key variables: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (16+ chars), `WEBHOOK_SECRET`, `EVAL_MODE` (enables the test hook `POST /api/eval/actors`), `DEEPSEEK_API_KEY`.

## Test logins

Filled in once the deployment is live (Day 6): test accounts for customer, restaurant, rider and admin, with passwords.

## Feature status

| Area | Status |
|---|---|
| M1 Auth, roles, validation, errors | Done: register, login, role guards, one error format |
| M2 State machine and idempotency | Done: legal transitions, role rules, cancellation, `Idempotency-Key` on order creation |
| M3 Rider locations | Done: Redis GEO pings, 60 second offline detection, sweeper |
| M4 Dispatch | Done: BullMQ queue, nearest-rider search with widening radius, 30 second offers, accept, timeout, reconciler |
| M5 Live tracking (SSE) | Done: `GET /api/orders/:id/track` (snapshot, location with ETA, status), `/track` demo page |
| M6 Payments webhook | Done: HMAC verification, 5 minute replay window, idempotent by event id |
| M7 AI support | Done: `POST /api/support/ask` (DeepSeek tool calls, grounded answers, template fallback), rule-based delay classes at `GET /api/admin/delays` |
| Test hooks (`/api/eval/actors`) | Done (behind `EVAL_MODE`) |
| G1 Race tests | Done: parallel accepts, racing dispatchers, capacity, expiry, accept vs timeout, parallel creates |
| G2 Simulator | Done: `npm run simulate`; clean runs of 200 and 300 orders with 100 riders, locally and on the live server |
| Bonus: rate limiting | Done: per-caller limit, Redis-backed, 429 in the standard error format |
| Bonus: batching, surge | Done: riders already carrying a compatible order are offered first; surge multiplier and wider search when orders outnumber riders (`GET /api/admin/surge`) |

## AI usage log

- 21 Dec: scaffolding and auth drafted with AI assistance; migration, auth flow and tests checked by hand.
- 22 Dec: order, payment and eval modules drafted with AI assistance; the race, replay and forged-webhook tests were run and checked by hand.
- 23 Dec: location store and dispatch drafted with AI assistance; the concurrency tests were run against real Postgres and Redis, and one test expectation was corrected by hand after a failing run.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, trade-offs (to be completed Day 6)
