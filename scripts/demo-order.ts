// One command that shows the whole flow on a running server, ending at a live tracking link:
//   WEBHOOK_SECRET=<secret> npm run demo -- --url https://tomato-live-accio.onrender.com
// It needs EVAL_MODE=true on the server. It places one order, pays it with a signed webhook,
// accepts and readies it, assigns a rider, and keeps the rider pinging so the ETA stays live.
import { randomUUID } from "node:crypto";
import { computeSignature } from "../src/modules/payments/signature.js";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1]! : fallback;
};
const URL_BASE = arg("url", "http://localhost:3000").replace(/\/$/, "");
const KEEP_ALIVE_SECONDS = Number(arg("keep-alive", "300"));
const SECRET = process.env.WEBHOOK_SECRET ?? "";
const CENTRE = { lat: 12.97, lng: 77.59 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(URL_BASE + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json: json as any };
}

async function main() {
  if (!SECRET) {
    console.error("Set WEBHOOK_SECRET (the deployment's value, e.g. whsec_aiopen_r2_test).");
    process.exit(2);
  }

  console.log(`Demo against ${URL_BASE}`);
  const setup = await call("POST", "/api/eval/actors", null, {
    riders: 1, restaurants: 1, customers: 1, near: CENTRE, rider_capacity: 2,
  });
  if (setup.status !== 200) {
    console.error("Could not create test actors. Is EVAL_MODE=true on this server?", setup.status, setup.json);
    process.exit(1);
  }
  const rider = setup.json.riders[0];
  const restaurant = setup.json.restaurants[0];
  const customer = setup.json.customers[0];

  // 1. Place the order.
  const created = await call("POST", "/api/orders", customer.token,
    { restaurant_id: restaurant.id, total: 250, drop_lat: CENTRE.lat + 0.005, drop_lng: CENTRE.lng + 0.005 },
    { "idempotency-key": randomUUID() });
  if (created.status !== 201) throw new Error(`order failed: ${created.status} ${JSON.stringify(created.json)}`);
  const orderId: string = created.json.id;
  console.log(`1. Order placed: ${orderId} (status ${created.json.status})`);

  // 2. Pay with a signed webhook.
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: orderId, amount: 250 } });
  const t = Math.floor(Date.now() / 1000);
  const paid = await fetch(`${URL_BASE}/api/payments/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `t=${t},v1=${computeSignature(SECRET, t, raw)}` },
    body: raw,
  });
  if (paid.status !== 200) throw new Error(`webhook rejected: ${paid.status} (is WEBHOOK_SECRET correct?)`);
  console.log("2. Payment received (signed webhook accepted)");

  // 3. Restaurant accepts and readies the order.
  const accepted = await call("POST", `/api/orders/${orderId}/status`, restaurant.token, { status: "ACCEPTED" });
  const ready = await call("POST", `/api/orders/${orderId}/status`, restaurant.token, { status: "READY" });
  if (accepted.status !== 200 || ready.status !== 200) throw new Error("restaurant could not accept or ready the order");
  console.log("3. Restaurant accepted and marked READY (dispatch starts)");

  // 4. The rider pings and accepts the offer.
  let offer: { offer_id: string } | null = null;
  for (let i = 0; i < 20 && !offer; i++) {
    await call("POST", `/api/riders/${rider.id}/location`, rider.token, { lat: CENTRE.lat, lng: CENTRE.lng });
    const offers = await call("GET", `/api/riders/${rider.id}/offers`, rider.token);
    offer = (offers.json?.offers ?? []).find((o: { order_id: string }) => o.order_id === orderId) ?? null;
    if (!offer) await sleep(2000);
  }
  if (!offer) throw new Error("no rider was offered the order");
  const accept = await call("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
  if (accept.status !== 200) throw new Error(`accept failed: ${accept.status}`);
  console.log("4. Rider assigned (offer accepted)");

  console.log("\n=== Open the live tracking page ===");
  console.log(`Page:        ${URL_BASE}/track`);
  console.log(`Order id:    ${orderId}`);
  console.log(`Customer token (paste into the Access token box):\n${customer.token}\n`);
  console.log("=== Move the order on as the rider (in another terminal) ===");
  console.log(`Rider token:\n${rider.token}\n`);
  console.log(`Rider id: ${rider.id}`);
  console.log(`Picked up: POST ${URL_BASE}/api/orders/${orderId}/status  body {"status":"PICKED_UP"}  (rider token)`);
  console.log(`Delivered: POST ${URL_BASE}/api/orders/${orderId}/status  body {"status":"DELIVERED"}  (rider token)\n`);

  // Keep the rider's position updating, so the ETA on the tracking page stays live.
  console.log(`Keeping the rider online for ${KEEP_ALIVE_SECONDS} seconds (Ctrl+C to stop)...`);
  let lat = CENTRE.lat;
  let lng = CENTRE.lng;
  const until = Date.now() + KEEP_ALIVE_SECONDS * 1000;
  while (Date.now() < until) {
    lat += (Math.random() - 0.5) * 0.0005;
    lng += (Math.random() - 0.5) * 0.0005;
    await call("POST", `/api/riders/${rider.id}/location`, rider.token, { lat, lng });
    await sleep(5000);
  }
  console.log("Done. The order stays in its last status; the rider has stopped pinging.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
