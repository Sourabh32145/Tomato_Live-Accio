# Tomato Live: order dispatch and live tracking backend

Backend for Tomato's order flow: orders are placed through an idempotent API, paid through a signed webhook, dispatched to the nearest free rider by an async queue worker, and tracked live (SSE) with an ETA. One deployable, clear modules.

Live: https://tomato-live-accio.onrender.com (OpenAPI docs at `/docs`, track demo page at `/track`).

Status: all required features built and tested; documentation and final checks in progress. See the feature status table below.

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

## Endpoints

All JSON. Errors use one format: `{"error": {"code", "message", "details"}}`. Authenticated routes take `Authorization: Bearer <JWT>`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | anyone | `role`: customer, restaurant (needs `lat`, `lng`) or rider (optional `capacity`) |
| POST | `/api/auth/login` | anyone | returns a JWT and `user` with `restaurant_id` or `rider_id` where that applies |
| GET | `/api/restaurants` | any signed-in user | restaurant ids, names and coordinates, to place orders against |
| POST | `/api/orders` | customer | requires `Idempotency-Key`; a replayed key returns the original order. Accepts `quantity`/`amount`/`delivery_lat`/`delivery_lng` as aliases |
| GET | `/api/orders/:id` | owner, restaurant, assigned rider, admin | order with timeline |
| POST | `/api/orders/:id/status` | restaurant, rider, customer, admin | `status`: ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED |
| POST | `/api/payments/webhook` | payment provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.rawBody">`, keyed by `WEBHOOK_SECRET` |
| POST | `/api/riders/:id/location` | the rider | `lat`, `lng` (or `latitude`, `longitude`); send every 5 s |
| GET | `/api/riders/:id/offers` | the rider | live offers: `offer_id`, `order_id`, `expires_at` |
| POST | `/api/riders/:id/offers/:offerId/accept` | the rider | valid for 30 s; late accepts get 409 `OFFER_EXPIRED` |
| GET | `/api/orders/:id/track` | owner, restaurant, assigned rider, admin | SSE stream; see below |
| POST | `/api/support/ask` | any signed-in user | `question`, optional `order_id` |
| GET | `/api/admin/delays` | admin | delay class for each open order |
| GET | `/api/admin/surge` | admin | online riders, waiting orders, surge state |
| POST | `/api/eval/actors` | test hook | only when `EVAL_MODE=true`; creates riders, restaurants and customers with tokens |
| GET | `/health` | anyone | liveness only |

Order JSON always includes `id`, `status` and `total`.

## Realtime (SSE)

`GET /api/orders/:id/track` is a Server-Sent Events stream. Browsers' `EventSource` cannot set headers, so the token may be passed as `?token=<JWT>`.

Events:
- `snapshot`: sent first. Order, restaurant, drop-off, rider id, last position, `eta_seconds`.
- `location`: on every rider ping while the order is assigned. Includes `eta_seconds`.
- `status`: on every order status change.

A heartbeat comment is sent every 15 seconds. ETA is straight-line distance times 1.3 for roads, divided by the rider's smoothed speed (clamped to 10–40 km/h). It covers rider → restaurant → customer before pickup and rider → customer after.

## Test logins

These accounts exist on the live deployment. Password for all of them: `TomatoTest2026!`

| Role | Email | Password |
|---|---|---|
| customer | customer@tomatolive.test | TomatoTest2026! |
| restaurant | restaurant@tomatolive.test | TomatoTest2026! |
| rider | rider@tomatolive.test | TomatoTest2026! |
| admin | admin@tomatolive.test | TomatoTest2026! |

Log in with `POST /api/auth/login` and send the returned `token` as `Authorization: Bearer <token>`.

The admin account cannot be created through the API. It is created by `npm run seed:admin`, which reads `DATABASE_URL` from the environment and does nothing if the account already exists.

For load tests, `POST /api/eval/actors` (with `EVAL_MODE=true`) creates riders, restaurants and customers with their own tokens on demand, and `npm run simulate` uses it.

## How to verify

Everything below runs against the live URL, `https://tomato-live-accio.onrender.com`. Each step shows which requirement it checks.

**1. Browser only (no tools needed).** Open `/docs` in a private window.
- Log in: `POST /api/auth/login` with the customer login from the table above. Copy the `token`, click **Authorize**, and paste it. (M1: auth and roles)
- Try a visibility rule: `GET /api/orders/{id}` with an order id that belongs to someone else returns 404. (M1)
- Create test actors: `POST /api/eval/actors` needs no login and returns riders, restaurants and customers with tokens. (test hook)
- Ask the AI: `POST /api/support/ask` with `{"question": "What are my recent orders?"}`. The response shows `"source": "llm"` and the `tools_used`. (M7)
- Admin views: log in as the admin, then open `GET /api/admin/delays` and `GET /api/admin/surge`. (M7, bonus)

**2. Live tracking in one command.** Needs the webhook secret of the deployment (`whsec_aiopen_r2_test`):

```bash
WEBHOOK_SECRET=whsec_aiopen_r2_test npm run demo -- --url https://tomato-live-accio.onrender.com
```

It places an order, pays it with a signed webhook, accepts and readies it, and assigns a rider (M2, M4, M6). It then prints an order id and a customer token. Open `/track` in a browser, paste them in, and press Track. The status and ETA update as the rider's position changes (M5). Use the printed rider token to move the order to `PICKED_UP` and `DELIVERED`, and watch the status change.

**3. Load test.** This is the simulator from the brief: 100 riders moving, 300 orders over 2 minutes.

```bash
WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate -- --url https://tomato-live-accio.onrender.com --riders 100 --orders 300 --duration 120
```

The summary must show `double_assignments: 0` and `over_capacity: 0`. The exit code is 1 if either is not zero. (M4, G2)

**4. Automated tests.** Run against a local Postgres and Redis (see Setup above). The race tests cover parallel accepts, racing dispatchers, capacity limits, late accepts and parallel order creation. The payment tests cover forged, stale and duplicate webhooks. (G1, M2, M6)

```bash
npm test
```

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
- 23–24 Dec: tracking, ETA, track page and simulator drafted with AI assistance. A capacity leak found by the simulator (DELIVERED not releasing the rider's slot) was traced and fixed by hand, with a regression test.
- 24 Dec: AI support, delay rules, rate limiting, batching and surge drafted with AI assistance. The support answers are checked against database facts in code; the delay rules are plain code, not a model.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, trade-offs (in progress)
