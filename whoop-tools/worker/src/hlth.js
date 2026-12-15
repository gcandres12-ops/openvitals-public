// Vitals for an Apple Health tracker (the HLTH Band 1.0 and the like): the same phone site as
// index.js, fed by an iOS Shortcut instead of a Mac. The Shortcut POSTs Health samples to
// /api/ingest with a bearer token (INGEST_TOKEN); the Worker stores them and works the scores
// out itself (health/score.js), then writes the same tables and snapshots the Mac's
// cloud_sync.py would. A cron reruns the scores so "today" moves on without new data.
//
// Secrets: SESSION_SECRET, DASH_PASSWORD (as index.js), INGEST_TOKEN.  Vars: TZ (IANA zone of
// the person, e.g. "Europe/Madrid"), HR_HOLD_MIN (minutes one heart-rate reading stands for, 10).

import app, { authed } from "./index.js";
import { normalise, store } from "./health/ingest.js";
import { BODY_FIELDS, cleanBody } from "./health/model.js";
import { rescore, ensureSchema } from "./health/score.js";

const MAX_BODY = 8 * 1024 * 1024;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const enc = new TextEncoder();
const slow = () => new Promise((r) => setTimeout(r, 600));

async function digest(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
/** Constant-time check of "Authorization: Bearer <INGEST_TOKEN>". */
export async function tokenOk(req, env) {
  const want = env.INGEST_TOKEN;
  if (!want || want.length < 24) return false;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (!m) return false;
  const [a, b] = await Promise.all([digest(m[1].trim()), digest(want)]);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

async function ingest(req, env) {
  if (req.method !== "POST") return json({ error: "POST a JSON batch" }, 405);
  if (!env.INGEST_TOKEN) return json({ error: "INGEST_TOKEN isn't set on this Worker. Run deploy-hlth.sh, or set it with: npx wrangler secret put INGEST_TOKEN --config hlth/wrangler.jsonc" }, 500);
  if (!(await tokenOk(req, env))) { await slow(); return json({ error: "The token didn't match. In the Shortcut, set the Authorization header to Bearer followed by a space and this site's INGEST_TOKEN." }, 401); }
  if (Number(req.headers.get("content-length") || 0) > MAX_BODY) return json({ error: "batch too large: send fewer days" }, 413);
  const text = await req.text();
  if (text.length > MAX_BODY) return json({ error: "batch too large: send fewer days" }, 413);
  let n;
  try { n = normalise(JSON.parse(text)); } catch (e) { return json({ error: `Couldn't read the batch (${e.message}). In the Shortcut, set Get Contents of URL's Request Body to the Dictionary, sent as JSON.` }, 400); }
  const stored = await store(env.DB, n);
  const scored = await rescore(env);
  return json({ ok: true, stored: stored.counts, span: stored.span, scored });
}

async function body(req, env) {
  if (req.headers.get("x-vitals") !== "1") return json({ error: "missing header" }, 403);
  if (req.method === "GET") {                       // Profile reads it back
    await ensureSchema(env.DB);
    const { results } = await env.DB.prepare(`SELECT key, value FROM api_profile WHERE key IN (${BODY_FIELDS.map(() => "?").join(",")})`).bind(...BODY_FIELDS).all();
    const rows = Object.fromEntries(results.map((r) => [r.key, r.value]));
    const out = {};
    for (const k of BODY_FIELDS) {
      let v = null;
      try { v = rows[k] == null ? null : cleanBody(k, rows[k]); } catch { v = null; }
      out[k] = v == null ? null : k === "sex" ? v : Number(v);
    }
    out.age = out.birth_year ? new Date().getUTCFullYear() - out.birth_year : null;
    out.missing = BODY_FIELDS.filter((k) => out[k] == null);
    out.first_name = (await env.DB.prepare("SELECT value FROM api_profile WHERE key='first_name'").first("value")) || null;
    return json(out);
  }
  let b;
  try { b = await req.json(); } catch { return json({ error: "expected JSON" }, 400); }
  const rows = [];
  try { for (const k of BODY_FIELDS) rows.push([k, cleanBody(k, b[k])]); } catch (e) { return json({ error: e.message }, 400); }
  await ensureSchema(env.DB);
  const stmts = rows.map(([k, v]) => env.DB.prepare("INSERT OR REPLACE INTO api_profile (key, value) VALUES (?, ?)").bind(k, v));
  if ("first_name" in b) {                       // the name in the greeting (dashboard.py does the same)
    const name = String(b.first_name ?? "").split(/\s+/).filter(Boolean).join(" ").slice(0, 40);
    if (/[\u0000-\u001f]/.test(name)) return json({ error: "first_name has characters that can't be shown" }, 400);
    stmts.push(name ? env.DB.prepare("INSERT OR REPLACE INTO api_profile (key, value) VALUES ('first_name', ?)").bind(name)
      : env.DB.prepare("DELETE FROM api_profile WHERE key='first_name'"));
  }
  await env.DB.batch(stmts);
  await rescore(env);
  return json({ ok: true });
}

// The app's resync button: there's no Mac to ask. It reruns the scores on what the phone sent.
async function sync(req, env) {
  const last = await env.DB.prepare("SELECT ts, counts FROM hk_ingest ORDER BY ts DESC LIMIT 1").first().catch(() => null);
  // in her own time zone (vars TZ), the way the rest of her site counts days
  const when = last ? new Intl.DateTimeFormat("en-GB", { timeZone: env.TZ || "UTC", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(last.ts * 1000)) : null;
  const said = when ? `Last data from the iPhone: ${when}.` : "No data from the iPhone yet. Run the Shortcut on the iPhone.";
  if (req.method === "POST") {
    if (req.headers.get("x-vitals") !== "1") return json({ error: "missing header" }, 403);
    await rescore(env);
    return json({ running: false, ok: true, cloud: true, log: ["Scores worked out again from the data already sent.", said], finished: Date.now() / 1000 });
  }
  return json({ running: false, ok: last ? true : null, cloud: true, log: [said], finished: last ? last.ts : null });
}

// the browser tab and Home Screen name: vars SITE_TITLE (HLTH_SITE_TITLE at deploy), else "Vitals"
const siteTitle = (env) => String(env.SITE_TITLE || "Vitals").slice(0, 60);
const escHtml = (v) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** The app page as the strap site ships it, marked as this kind of site: its title, a footer
 *  without the strap, and static/health-site.{css,js}, which reword the strap/Mac/Strava text and
 *  hide the cards that need the strap. */
export function healthPage(html, env) {
  const title = escHtml(siteTitle(env));
  return html
    .replace(/<html([^>]*)>/, '<html$1 data-site="health">')
    .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*/, `$1${title}`)
    .replace(/<p>Personal tracking tool[^<]*<\/p>/, "<p>Personal tracking site. Scores are estimates from published methods, not the band maker's. Not a medical device; don't use it for clinical decisions.</p>")
    .replace("<p>Vitals · local build</p>", "")
    .replace("</head>", '<link rel="stylesheet" href="/static/health-site.css">\n<script src="/static/health-site.js" defer></script>\n</head>');
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api/ingest") return ingest(req, env);
    if (path === "/api/body" || path === "/api/sync") {
      if (!(await authed(req, env))) return json({ error: "sign in" }, 401);
      if (path === "/api/body") return req.method === "POST" || req.method === "GET" ? body(req, env) : json({ error: "GET or POST" }, 405);
      return sync(req, env);
    }
    let res = await app.fetch(req, env, ctx);
    // wrangler dev on http://localhost: a browser drops a Secure cookie there, so sign-in would loop.
    // Only for localhost over plain http; a deployed site is always https and keeps Secure.
    const cookie = res.headers.get("set-cookie");
    if (cookie && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)) {
      res = new Response(res.body, res);
      res.headers.set("set-cookie", cookie.replace(/;\s*Secure/i, ""));
    }
    const type = res.headers.get("content-type") || "";
    if ((path === "/" || path === "/index.html") && type.startsWith("text/html")) {
      return new Response(healthPage(await res.text(), env), { status: res.status, headers: res.headers });
    }
    if (path === "/static/manifest.webmanifest" && res.ok) {
      const m = JSON.parse(await res.text()), name = siteTitle(env);
      Object.assign(m, { name, short_name: name, description: "Your sleep, recovery and strain, from your band through Apple Health.", start_url: "/#home" });
      const h = new Headers(res.headers); h.delete("content-length");
      return new Response(JSON.stringify(m), { status: res.status, headers: h });
    }
    if (path === "/login" && type.startsWith("text/html")) {
      const page = (await res.text()).replace("synced from your strap.", "from your band, through Apple Health.");
      return new Response(page, { status: res.status, headers: res.headers });
    }
    return res;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(rescore(env).catch((e) => console.log("rescore failed:", e.message)));
  },
};
