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
TEST_DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato_test npm test
```

Integration tests truncate `TEST_DATABASE_URL`, so point it at a dedicated database. They refuse hosted (neon.tech) URLs.

## Environment

See `.env.example`. Key variables: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (16+ chars), `WEBHOOK_SECRET`, `EVAL_MODE` (enables the test hook `POST /api/eval/actors`), `DEEPSEEK_API_KEY`.

## Test logins

Filled in once the deployment is live (Day 6): test accounts for customer, restaurant, rider and admin, with passwords.

## Feature status

| Area | Status |
|---|---|
| M1 Auth, roles, validation, errors | Done: register, login, role guards, one error format |
| M2 State machine and idempotency | Done: legal transitions, role rules, cancellation, `Idempotency-Key` on order creation |
| M3 Rider locations | Not started |
| M4 Dispatch | Not started |
| M5 Live tracking (SSE) | Not started |
| M6 Payments webhook | Done: HMAC verification, 5 minute replay window, idempotent by event id |
| M7 AI support | Not started |
| Test hooks (`/api/eval/actors`) | Done (behind `EVAL_MODE`) |
| G1 Race tests | Not started |
| G2 Simulator | Not started |
| Bonus: batching, surge, rate limiting | Not started |

## AI usage log

- 21 Dec: scaffolding and auth drafted with AI assistance; migration, auth flow and tests checked by hand.
- 22 Dec: order, payment and eval modules drafted with AI assistance; the race, replay and forged-webhook tests were run and checked by hand.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, trade-offs (to be completed Day 6)
