// Load simulator (G2). Drives the public API the way the organisers' load test will:
//   npm run simulate -- --url http://localhost:3000 --riders 100 --orders 200 --duration 120
// Needs EVAL_MODE=true on the target server and the same WEBHOOK_SECRET (or --webhook-secret).
// Riders ping every 5 s along a random walk, accept offers, pick up and deliver.
// Exit code is 1 if any double assignment, over-capacity, or unexpected server error is seen.
import { randomUUID } from "node:crypto";
import { computeSignature } from "../src/modules/payments/signature.js";

interface Args {
  url: string;
  riders: number;
  orders: number;
  durationSec: number;
  capacity: number;
  webhookSecret: string;
}

interface Actor {
  id: string;
  token: string;
}

interface Reply {
  status: number;
  json: any;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string, fallback: string) => {
    const i = argv.indexOf(`--${name}`);
    return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
  };
  return {
    url: get("url", "http://localhost:3000").replace(/\/$/, ""),
    riders: Number(get("riders", "100")),
    orders: Number(get("orders", "200")),
    durationSec: Number(get("duration", "120")),
    capacity: Number(get("capacity", "2")),
    webhookSecret: get("webhook-secret", process.env.WEBHOOK_SECRET ?? ""),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min: number, max: number) => min + Math.random() * (max - min);

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.webhookSecret) {
    console.error("Set WEBHOOK_SECRET in the environment or pass --webhook-secret.");
    process.exit(2);
  }
  const { url } = args;

  const stats = {
    created: 0,
    paid: 0,
    ready: 0,
    assigned: 0,
    delivered: 0,
    unassigned: 0,
    conflicts: 0,
    failures: 0,
    rateLimited: 0,
    serverErrors: 0,
    networkErrors: 0,
    doubleAssignments: 0,
    overCapacity: 0,
  };

  async function call(method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    let res: Response;
    try {
      res = await fetch(url + path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      // A dropped connection is counted and the run goes on; it is not a server answer.
      stats.networkErrors++;
      return { status: 0, json: null };
    }
    if (res.status === 429) stats.rateLimited++;
    if (res.status >= 500) stats.serverErrors++;
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  // Actors near one random spot per run, so stale data from earlier runs cannot compete.
  const centre = { lat: rand(-60, 60), lng: rand(-170, 170) };
  const customersCount = Math.min(args.orders, 50);
  const setup = await call("POST", "/api/eval/actors", null, {
    riders: args.riders,
    restaurants: 10,
    customers: customersCount,
    near: centre,
    rider_capacity: args.capacity,
  });
  if (setup.status !== 200) {
    console.error(`Could not create actors (is EVAL_MODE=true on ${url}?):`, setup.status, setup.json);
    process.exit(2);
  }
  const riders: (Actor & { lat: number; lng: number; active: number })[] = setup.json.riders.map(
    (r: Actor) => ({ ...r, lat: centre.lat + rand(-0.01, 0.01), lng: centre.lng + rand(-0.01, 0.01), active: 0 }),
  );
  const restaurants: Actor[] = setup.json.restaurants;
  const customers: Actor[] = setup.json.customers;

  const latencies: number[] = [];
  const readyAt = new Map<string, number>();
  const acceptedBy = new Map<string, Set<string>>();
  const deliveredIds = new Set<string>();
  let ordersDone = 0;
  let stopRiders = false;
  const fulfilments: Promise<void>[] = [];

  async function fulfil(rider: (typeof riders)[number], orderId: string) {
    await sleep(rand(1000, 3000));
    const pick = await call("POST", `/api/orders/${orderId}/status`, rider.token, { status: "PICKED_UP" });
    if (pick.status !== 200) {
      stats.failures++;
      return;
    }
    await sleep(rand(1000, 3000));
    const done = await call("POST", `/api/orders/${orderId}/status`, rider.token, { status: "DELIVERED" });
    if (done.status === 200) {
      stats.delivered++;
      deliveredIds.add(orderId);
    } else {
      stats.failures++;
    }
    rider.active--;
  }

  async function riderLoop(rider: (typeof riders)[number]) {
    while (!stopRiders) {
      const tick = Date.now();
      rider.lat += rand(-0.0005, 0.0005);
      rider.lng += rand(-0.0005, 0.0005);
      await call("POST", `/api/riders/${rider.id}/location`, rider.token, { lat: rider.lat, lng: rider.lng });

      const offers = await call("GET", `/api/riders/${rider.id}/offers`, rider.token);
      for (const offer of offers.json?.offers ?? []) {
        const accepted = await call("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
        if (accepted.status !== 200) {
          stats.conflicts++;
          continue;
        }
        const orderId: string = accepted.json.order_id;
        stats.assigned++;
        const riders = acceptedBy.get(orderId) ?? new Set<string>();
        riders.add(rider.id);
        acceptedBy.set(orderId, riders);
        if (riders.size > 1) stats.doubleAssignments++;
        rider.active++;
        if (rider.active > args.capacity) stats.overCapacity++;
        const start = readyAt.get(orderId);
        if (start !== undefined) latencies.push(Date.now() - start);
        fulfilments.push(fulfil(rider, orderId));
      }

      const wait = 5000 - (Date.now() - tick);
      if (wait > 0) await sleep(wait);
    }
  }

  async function runOrder(i: number) {
    const customer = customers[i % customers.length]!;
    const restaurant = restaurants[i % restaurants.length]!;
    const total = 100 + (i % 5) * 50;
    const drop = { drop_lat: centre.lat + rand(-0.005, 0.005), drop_lng: centre.lng + rand(-0.005, 0.005) };

    const create = await call(
      "POST",
      "/api/orders",
      customer.token,
      { restaurant_id: restaurant.id, total, ...drop },
      { "idempotency-key": randomUUID() },
    );
    if (create.status !== 201) {
      stats.failures++;
      return;
    }
    const orderId: string = create.json.id;
    stats.created++;

    const event = { id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: orderId, amount: total } };
    const raw = JSON.stringify(event);
    const t = Math.floor(Date.now() / 1000);
    // The body must be the exact bytes that were signed, so it is sent as a raw string.
    const webhookRes = await fetch(`${url}/api/payments/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature": `t=${t},v1=${computeSignature(args.webhookSecret, t, raw)}` },
      body: raw,
    }).catch(() => {
      stats.networkErrors++;
      return null;
    });
    if (!webhookRes || webhookRes.status !== 200) {
      stats.failures++;
      return;
    }
    stats.paid++;

    const accept = await call("POST", `/api/orders/${orderId}/status`, restaurant.token, { status: "ACCEPTED" });
    const ready = accept.status === 200 ? await call("POST", `/api/orders/${orderId}/status`, restaurant.token, { status: "READY" }) : null;
    if (!ready || ready.status !== 200) {
      stats.failures++;
      return;
    }
    readyAt.set(orderId, Date.now());
    stats.ready++;

    // Wait for delivery, or give up after 3 minutes and count it as unassigned.
    const deadline = Date.now() + 180_000;
    while (!deliveredIds.has(orderId) && Date.now() < deadline) await sleep(1000);
    if (!deliveredIds.has(orderId)) stats.unassigned++;
    ordersDone++;
  }

  console.log(`Simulating ${args.orders} orders, ${args.riders} riders against ${url} (spread over ${args.durationSec}s)`);
  const started = Date.now();
  const riderLoops = riders.map((r) => riderLoop(r));
  const orderRuns: Promise<void>[] = [];
  const gap = (args.durationSec * 1000) / args.orders;
  for (let i = 0; i < args.orders; i++) {
    orderRuns.push(runOrder(i));
    await sleep(gap);
  }
  await Promise.all(orderRuns);
  stopRiders = true;
  await Promise.all(riderLoops);
  await Promise.allSettled(fulfilments);

  const sorted = [...latencies].sort((a, b) => a - b);
  const report = {
    url,
    elapsed_s: Math.round((Date.now() - started) / 1000),
    orders: args.orders,
    riders: args.riders,
    created: stats.created,
    paid: stats.paid,
    ready: stats.ready,
    assigned: stats.assigned,
    delivered: stats.delivered,
    unassigned: stats.unassigned,
    accept_conflicts: stats.conflicts,
    failures: stats.failures,
    rate_limited_429: stats.rateLimited,
    server_errors_5xx: stats.serverErrors,
    network_errors: stats.networkErrors,
    assign_latency_ms: {
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p99: percentile(sorted, 99),
      samples: sorted.length,
    },
    double_assignments: stats.doubleAssignments,
    over_capacity: stats.overCapacity,
  };
  console.log(JSON.stringify(report, null, 2));

  const bad = stats.doubleAssignments > 0 || stats.overCapacity > 0 || stats.serverErrors > 0;
  if (bad) console.error("FAILED: double assignment, over capacity or server error seen.");
  process.exit(bad ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
