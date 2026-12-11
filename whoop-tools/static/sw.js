/* Vitals offline: the phone site opens with your last data when there is no connection.
   Served at /sw.js (scope /) by the worker; registered by index.html on https only.
   - the page and its data (/api/...): the network first, the last good copy when offline,
     marked with an x-vitals-cached header (the time it was saved) so the app can say so;
   - the static files (versioned ?v=): the cached copy at once, refreshed in the background;
   - signing out (/logout) or a sign-in page clears every saved copy. */
const STATIC = "vitals-static-v1", DATA = "vitals-data-v1";
// saved under the path alone (the summary's ?since= changes every day); the workout graph keeps its query
const BY_PATH = new Set(["/api/summary", "/api/home", "/api/insights", "/api/training", "/api/sync"]);
const SAVE = new Set([...BY_PATH, "/api/workout_hr"]);

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(STATIC).then((c) => c.addAll(["/static/chart.umd.js", "/static/brand/vitals-v.svg"]).catch(() => {})));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== STATIC && k !== DATA).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const wipe = () => Promise.all([caches.delete(STATIC), caches.delete(DATA)]);

async function stamp(res) {
  const h = new Headers(res.headers);
  h.set("x-vitals-cached", String(Date.now()));
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: h });
}

async function networkFirst(req, key) {
  try {
    const res = await fetch(req);
    // a redirect to the sign-in page is not data: never keep it
    if (res.ok && !res.redirected) (await caches.open(DATA)).put(key, await stamp(res.clone()));
    else if (res.status === 401 || (res.redirected && new URL(res.url).pathname === "/login")) await wipe();
    return res;
  } catch (err) {
    const hit = await (await caches.open(DATA)).match(key);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  const p = url.pathname;
  if (p === "/logout" || p === "/login") { e.waitUntil(wipe()); return; }
  if (req.mode === "navigate" && p === "/") { e.respondWith(networkFirst(req, "/")); return; }
  if (SAVE.has(p)) { e.respondWith(networkFirst(req, BY_PATH.has(p) ? p : url.pathname + url.search)); return; }
  if (p.startsWith("/static/") && p !== "/static/sw.js") {
    e.respondWith(caches.open(STATIC).then(async (c) => {
      const hit = await c.match(req);
      const net = fetch(req).then((res) => { if (res.ok && !res.redirected) c.put(req, res.clone()); return res; });
      if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
      return net;
    }));
  }
});
