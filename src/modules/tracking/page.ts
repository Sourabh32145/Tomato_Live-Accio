// Small live-tracking page served at GET /track. Plain HTML and JS, no build step.
// It connects to GET /api/orders/:id/track with EventSource and draws the restaurant, the
// customer and the rider on a canvas, with the status and ETA beside it.
export const TRACK_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tomato Live: track an order</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #fafafa; color: #222; }
  header { background: #d9302c; color: #fff; padding: 12px 20px; }
  main { display: grid; grid-template-columns: minmax(280px, 360px) 1fr; gap: 16px; padding: 16px; }
  form, .panel { background: #fff; border-radius: 8px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,.1); }
  label { display: block; font-size: 13px; margin-top: 10px; }
  input { width: 100%; box-sizing: border-box; padding: 8px; margin-top: 4px; border: 1px solid #ccc; border-radius: 4px; }
  button { margin-top: 14px; padding: 9px 14px; background: #d9302c; color: #fff; border: 0; border-radius: 4px; cursor: pointer; }
  .big { font-size: 28px; font-weight: 600; margin: 6px 0; }
  .muted { color: #777; font-size: 13px; }
  canvas { width: 100%; height: 420px; background: #fff; border-radius: 8px; }
  #error { color: #b00020; font-size: 13px; min-height: 18px; }
  @media (max-width: 760px) { main { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header><strong>Tomato Live</strong> · live order tracking</header>
<main>
  <form id="form">
    <label>Order id<input id="orderId" required placeholder="uuid"></label>
    <label>Access token (JWT)<input id="token" required placeholder="paste a customer, restaurant or rider token"></label>
    <button type="submit">Track</button>
    <div id="error"></div>
  </form>
  <section class="panel">
    <div class="muted">Status</div>
    <div class="big" id="status">Not connected</div>
    <div class="muted">ETA</div>
    <div class="big" id="eta">-</div>
    <div class="muted" id="rider">No rider assigned yet</div>
    <canvas id="map" width="900" height="420"></canvas>
    <div class="muted">Blue: rider. Orange: restaurant. Green: customer. The map scales to fit.</div>
  </section>
</main>
<script>
(function () {
  var form = document.getElementById("form");
  var statusEl = document.getElementById("status");
  var etaEl = document.getElementById("eta");
  var riderEl = document.getElementById("rider");
  var errEl = document.getElementById("error");
  var canvas = document.getElementById("map");
  var ctx = canvas.getContext("2d");
  var source = null;
  var points = { restaurant: null, drop: null, rider: null };

  function fmtEta(s) {
    if (s === null || s === undefined) return "-";
    var m = Math.round(s / 60);
    return m <= 0 ? "under 1 min" : m + " min";
  }

  function draw() {
    var w = canvas.width, h = canvas.height, pad = 40;
    ctx.clearRect(0, 0, w, h);
    var pts = [points.restaurant, points.drop, points.rider].filter(Boolean);
    if (pts.length === 0) return;
    var minLat = Math.min.apply(null, pts.map(function (p) { return p.lat; }));
    var maxLat = Math.max.apply(null, pts.map(function (p) { return p.lat; }));
    var minLng = Math.min.apply(null, pts.map(function (p) { return p.lng; }));
    var maxLng = Math.max.apply(null, pts.map(function (p) { return p.lng; }));
    var span = Math.max(maxLat - minLat, maxLng - minLng, 0.002);
    function xy(p) {
      var x = pad + ((p.lng - minLng) / span) * (w - 2 * pad);
      var y = h - pad - ((p.lat - minLat) / span) * (h - 2 * pad);
      return [x, y];
    }
    function dot(p, color, label) {
      if (!p) return;
      var q = xy(p);
      ctx.beginPath(); ctx.arc(q[0], q[1], 9, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill();
      ctx.fillStyle = "#222"; ctx.font = "13px system-ui";
      ctx.fillText(label, q[0] + 12, q[1] + 4);
    }
    dot(points.restaurant, "#f5a623", "Restaurant");
    dot(points.drop, "#2e9e4f", "Customer");
    dot(points.rider, "#2b7de9", "Rider");
  }

  function show(msg) {
    if (msg.status) statusEl.textContent = msg.status;
    if (msg.eta_seconds !== undefined) etaEl.textContent = fmtEta(msg.eta_seconds);
  }

  // Clears the previous order's data so nothing stale stays on screen.
  function reset() {
    points = { restaurant: null, drop: null, rider: null };
    statusEl.textContent = "Connecting...";
    etaEl.textContent = "-";
    riderEl.textContent = "No rider assigned yet";
    draw();
  }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    errEl.textContent = "";
    if (source) { source.close(); source = null; }
    reset();
    var id = document.getElementById("orderId").value.trim();
    var token = document.getElementById("token").value.trim();
    var url = "/api/orders/" + encodeURIComponent(id) + "/track?token=" + encodeURIComponent(token);

    // Check with a normal request first, so a wrong id or token shows the server's reason.
    var check = await fetch(url).catch(function () { return null; });
    if (!check) {
      errEl.textContent = "Could not reach the server.";
      statusEl.textContent = "Not connected";
      return;
    }
    if (!check.ok) {
      var body = await check.json().catch(function () { return null; });
      var reason = body && body.error ? body.error.message : "Request failed";
      errEl.textContent = reason + " (HTTP " + check.status + ")";
      statusEl.textContent = "Not connected";
      return;
    }
    check.body.cancel();

    source = new EventSource(url);
    statusEl.textContent = "Connecting...";

    source.addEventListener("snapshot", function (ev) {
      var m = JSON.parse(ev.data);
      points.restaurant = m.restaurant ? { lat: m.restaurant.lat, lng: m.restaurant.lng } : null;
      points.drop = m.drop;
      points.rider = m.location ? { lat: m.location.lat, lng: m.location.lng } : null;
      statusEl.textContent = m.order.status;
      etaEl.textContent = fmtEta(m.eta_seconds);
      riderEl.textContent = m.rider_id ? "Rider assigned" : "No rider assigned yet";
      draw();
    });
    source.addEventListener("status", function (ev) {
      var m = JSON.parse(ev.data);
      show({ status: m.status });
      // A finished order has no time left, so the last ETA from the rider is cleared.
      if (m.status === "DELIVERED" || m.status === "CANCELLED") etaEl.textContent = "-";
      if (m.rider_id) riderEl.textContent = "Rider assigned";
    });
    source.addEventListener("location", function (ev) {
      var m = JSON.parse(ev.data);
      points.rider = { lat: m.lat, lng: m.lng };
      show({ status: m.status, eta_seconds: m.eta_seconds });
      draw();
    });
    source.onerror = function () {
      // The browser retries on its own while the stream is open. CLOSED means it has given up.
      if (source.readyState === EventSource.CLOSED) {
        errEl.textContent = "Connection closed. Check the order id and token, then press Track again.";
        statusEl.textContent = "Disconnected";
      } else {
        errEl.textContent = "Connection dropped, reconnecting...";
      }
    };
  });
})();
</script>
</body>
</html>
`;
