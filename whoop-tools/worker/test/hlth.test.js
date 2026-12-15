// The HLTH site end to end on a local D1 stand-in: ingest (auth, idempotency), the scores it
// works out from a synthetic week, and the JSON the app's views read. No network, no real data.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/hlth.js";
import { normalise, parseTime, sleepStage } from "../src/health/ingest.js";
import { heartZones } from "../src/health/model.js";
import { midnight } from "../src/health/tz.js";
import { D1 } from "./d1.js";
import { TZ, batch } from "./synth.js";

const TOKEN = "t".repeat(20) + "-synthetic-ingest-token";
const NOW = midnight("2026-12-10", TZ) + 9 * 3600 + 120;      // 09:02 on the last wake day
const ctx = { waitUntil() {} };
let env, realNow;

beforeEach(() => {
  env = { DB: new D1(), INGEST_TOKEN: TOKEN, DASH_PASSWORD: "synthetic-password", SESSION_SECRET: "s".repeat(64), TZ, ASSETS: { fetch: async () => new Response("asset") } };
  if (!realNow) realNow = Date.now;
  Date.now = () => NOW * 1000;
});

const post = (body, headers = {}) => worker.fetch(new Request("https://her.example/api/ingest", {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), env, ctx);
const bearer = { authorization: `Bearer ${TOKEN}` };
async function cookie() {
  const form = new FormData();
  form.set("password", env.DASH_PASSWORD);
  const r = await worker.fetch(new Request("https://her.example/login", { method: "POST", body: form }), env, ctx);
  assert.equal(r.status, 303);
  return r.headers.get("set-cookie").split(";")[0];
}
async function get(path, c) {
  const r = await worker.fetch(new Request(`https://her.example${path}`, { headers: { cookie: c } }), env, ctx);
  return [r.status, await r.json()];
}
const snapshot = () => {
  const q = (sql) => env.DB.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    ble_hr: q("SELECT * FROM ble_hr ORDER BY ts"), hk: q("SELECT * FROM hk_sample ORDER BY kind, start, label, src"),
    w: q("SELECT * FROM hk_workout ORDER BY start"), nights: q("SELECT date, onset, wake, asleep_s, rhr, hrv, segments, trace FROM sleep_night ORDER BY date"),
    est: q("SELECT date, kind, value, ok, why, row, inputs FROM estimates ORDER BY date, kind"),
    aw: q("SELECT * FROM api_workout ORDER BY id"),
    meta: q("SELECT key, value FROM meta WHERE key IN ('home_json','training_json','insights_json') ORDER BY key"),
  };
};

// ---------------- parsing ----------------
test("parses what a Shortcut sends", () => {
  assert.equal(parseTime("2026-12-09T23:05:00+01:00"), Date.parse("2026-12-09T22:05:00Z") / 1000);
  assert.equal(parseTime("2026-12-09 23:05:00 +0100"), Date.parse("2026-12-09T22:05:00Z") / 1000);
  assert.equal(parseTime(1765317900000), 1765317900);
  assert.equal(parseTime("garbage"), null);
  for (const [v, s] of [["Core", "core"], ["Asleep (Deep)", "deep"], ["REM", "rem"], ["In Bed", "inbed"], ["Awake", "awake"], ["Asleep", "asleep"], [4, "deep"], ["0", "inbed"]])
    assert.equal(sleepStage(v), s, String(v));
  const n = normalise({
    hr: "2026-12-09T10:00:00+01:00|2026-12-09T10:00:00+01:00|72 count/min|HLTH\n2026-12-09T10:05:00+01:00||300\nnot a line",
    hrv: [["2026-12-09T03:00:00+01:00", "2026-12-09T03:00:00+01:00", "45,5"]],
    sleep: [{ start: "2026-12-09T01:00:00+01:00", end: "2026-12-09T00:00:00+01:00", value: "Core" }],
    workouts: "2026-12-09T18:00:00+01:00|2026-12-09T18:40:00+01:00|Running|300|5000",
  });
  assert.equal(n.hr.size, 1);                       // 300 bpm and the broken line are dropped
  assert.equal(n.samples[0].value, 45.5);
  assert.equal(n.dropped, 3);                       // the 300, the broken line, the sleep that ends before it starts
  assert.equal(n.workouts[0].distance_m, 5000);
  assert.throws(() => normalise([1, 2]), /JSON object/);
});

// ---------------- auth ----------------
test("ingest needs the bearer token", async () => {
  const b = batch({ days: 2 });
  assert.equal((await post(b)).status, 401);
  assert.equal((await post(b, { authorization: "Bearer wrong-token-of-a-decent-length" })).status, 401);
  assert.equal((await post(b, { authorization: TOKEN })).status, 401);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='hk_sample'").get().n, 0);   // nothing stored
  delete env.INGEST_TOKEN;
  assert.equal((await post(b, bearer)).status, 500);
  env.INGEST_TOKEN = "short";
  assert.equal((await post(b, { authorization: "Bearer short" })).status, 401);  // a weak token is refused outright
});

test("the app's pages need the site password, not the ingest token", async () => {
  const r = await worker.fetch(new Request("https://her.example/api/home", { headers: bearer }), env, ctx);
  assert.equal(r.status, 401);
});

test("a bad body is a 400, and GET is refused", async () => {
  assert.equal((await post("{not json", bearer)).status, 400);
  assert.equal((await post([1, 2], bearer)).status, 400);
  const r = await worker.fetch(new Request("https://her.example/api/ingest", { headers: bearer }), env, ctx);
  assert.equal(r.status, 405);
});

// ---------------- idempotency ----------------
test("sending the same batch twice changes nothing", async () => {
  const b = batch({ days: 7 });
  const r1 = await post(b, bearer);
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.ok(j1.stored.hr > 500 && j1.stored.sleep > 20 && j1.stored.workouts === 2, JSON.stringify(j1.stored));
  const s1 = snapshot();
  assert.equal((await post(b, bearer)).status, 200);
  assert.deepEqual(snapshot(), s1);
});

test("overlapping mornings (36 h each) add only what's new", async () => {
  // the whole week at once, against the same week sent as daily overlapping batches
  const whole = batch({ days: 7 });
  await post(whole, bearer);
  const once = snapshot();
  env.DB = new D1();
  const all = normalise(whole);
  const lastDay = midnight("2026-12-10", TZ);
  for (let k = 6; k >= 0; k--) {
    const until = lastDay - k * 86400 + 9 * 3600, from = k === 6 ? -Infinity : until - 36 * 3600;   // the first run sends all it has
    const cutLines = (txt) => txt.split("\n").filter((l) => { const p = l.split("|"); const s = parseTime(p[0]), e = parseTime(p[1]) ?? s; return e > from && e <= until; }).join("\n");
    const day = {
      hr: whole.hr.filter((x) => { const t = parseTime(x.start); return t > from && t <= until; }),
      sleep: cutLines(whole.sleep), steps: cutLines(whole.steps), active_energy: cutLines(whole.active_energy), workouts: cutLines(whole.workouts),
      hrv: whole.hrv.filter((x) => { const t = parseTime(x[1]); return t > from && t <= until; }),
      rhr: whole.rhr.filter((x) => { const t = parseTime(x.end); return t > from && t <= until; }),
    };
    assert.equal((await post(day, bearer)).status, 200);
  }
  const daily = snapshot();
  for (const k of ["ble_hr", "hk", "w", "nights", "aw"]) assert.deepEqual(daily[k], once[k], k);
  assert.equal(all.hr.size, daily.ble_hr.length);
});

// ---------------- scores and views ----------------
test("a synthetic week fills Home, Sleep, Activity and Trends", async () => {
  const r = await post(batch({ days: 7 }), bearer);
  const res = await r.json();
  assert.ok(res.scored.days >= 7, JSON.stringify(res.scored));
  const c = await cookie();

  // Home before body data: dials, vitals, a call to add body data for calories
  let [st, h] = await get("/api/home", c);
  assert.equal(st, 200);
  assert.equal(h.date, "2026-12-10");
  assert.ok(h.sleep.value > 0 && h.sleep.ok, JSON.stringify(h.sleep));
  assert.ok(h.sleep.asleep_ms > 5 * 36e5 && h.sleep.need_ms > 7 * 36e5);
  assert.ok(h.recovery.value >= 1 && h.recovery.value <= 99, JSON.stringify(h.recovery));
  assert.ok(["good", "fair", "low"].includes(h.recovery.zone));
  assert.equal(h.strain.ongoing, true);                          // 09:02: the day is still going
  assert.ok(h.vitals.rhr.value > 40 && h.vitals.rhr.usual > 40);
  assert.equal(h.vitals.hrv.kind, "sdnn");
  assert.equal(h.vitals.resp_rate.value, null);
  assert.equal(h.vitals.calories.setup, true);
  assert.equal(h.body_age.ready, false);
  assert.match(h.site.note, /Apple Health/);
  assert.ok(h.streak >= 5, `streak ${h.streak}`);

  // body data from the app's dialog, then calories and body age
  const rb = await worker.fetch(new Request("https://her.example/api/body", { method: "POST", headers: { cookie: c, "x-vitals": "1", "content-type": "application/json" },
    body: JSON.stringify({ first_name: "  Sam  ", sex: "female", weight_kg: "58", height_cm: "165", birth_year: "1996" }) }), env, ctx);
  assert.equal(rb.status, 200);
  [, h] = await get("/api/home", c);
  assert.ok(h.vitals.calories.value > 0 && h.vitals.calories.so_far, JSON.stringify(h.vitals.calories));
  assert.equal(h.body_age.ready, true, JSON.stringify(h.body_age));
  assert.equal(h.body_age.factors.length, 5);
  assert.equal(h.name, "Sam");                                   // the greeting's name
  // Profile reads it back (signed in, with the app's header)
  const bodyGet = (headers) => worker.fetch(new Request("https://her.example/api/body", { headers }), env, ctx);
  assert.equal((await bodyGet({ "x-vitals": "1" })).status, 401);
  const bg = await (await bodyGet({ cookie: c, "x-vitals": "1" })).json();
  assert.deepEqual([bg.first_name, bg.sex, bg.weight_kg, bg.height_cm, bg.birth_year, bg.missing], ["Sam", "female", 58, 165, 1996, []]);
  assert.equal(bg.age, new Date().getUTCFullYear() - 1996);

  // summary: what Sleep, Activity and Trends draw
  const [, s] = await get("/api/summary", c);
  assert.ok(s.nights.length >= 7);
  const n = s.nights[0];
  const tr = JSON.parse(n.trace);
  assert.match(tr.st, /d/); assert.match(tr.st, /r/); assert.match(tr.st, /l/);
  assert.ok(n.headline.startsWith("You slept"));
  assert.ok(s.estimates.sleep.length >= 6, "sleep scores for Trends");
  assert.ok(s.estimates.recovery.length >= 3, "recovery once 3 nights are known");
  assert.ok(s.estimates.sleep[0].total_sws_ms > 0 && s.estimates.sleep[0].total_rem_ms > 0, "the band's stages");
  assert.ok(s.estimates.cycle.length >= 4, "whole days of strain");
  assert.ok(s.estimates.cycle.every((x) => x.kilojoule > 0), "energy on scored days");
  const held = s.estimates.held.find((x) => x.kind === "strain" && /heart rate recorded for/.test(x.why));
  assert.ok(held, "the day with the band off 4 h is held back, with why: " + JSON.stringify(s.estimates.held));
  const run = s.workout.find((w) => w.sport_name === "running");
  assert.ok(run && run.strain > 5 && run.avg_hr > 130 && run.workout_zones && run.kcal > 0, JSON.stringify(run));
  assert.equal(run.distance_m, 7200);
  assert.ok(s.today_hr.length > 0);

  // the night without HRV is scored from resting heart rate and sleep, and says so
  const noHrv = env.DB.db.prepare("SELECT inputs FROM estimates WHERE kind='recovery' AND ok=1").all().map((r) => JSON.parse(r.inputs).basis);
  assert.ok(noHrv.includes("rhr+sleep") && noHrv.includes("hrv+rhr+sleep"), noHrv.join(","));

  // Activity's training card and Insights
  const [, t] = await get("/api/training", c);
  assert.equal(t.load.sessions, 2);
  assert.equal(t.load.load_method, "trimp");
  assert.ok(t.load.week_load > 0);
  assert.equal(t.readiness.level, "learning");
  const [, ins] = await get("/api/insights", c);
  assert.ok(ins.days.length >= 7 && ins.workouts.length === 2);

  // the resync button reruns the scores and says where data comes from
  const sy = await worker.fetch(new Request("https://her.example/api/sync", { method: "POST", headers: { cookie: c, "x-vitals": "1" } }), env, ctx);
  assert.match((await sy.json()).log.join(" "), /iPhone/);
});

test("the cron reruns the scores without new data", async () => {
  await post(batch({ days: 3 }), bearer);
  const before = env.DB.db.prepare("SELECT value FROM meta WHERE key='last_cloud_sync'").get().value;
  Date.now = () => (NOW + 3600) * 1000;
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.notEqual(env.DB.db.prepare("SELECT value FROM meta WHERE key='last_cloud_sync'").get().value, before);
});

test("sparse readings hold up to the hold, then count as a gap", () => {
  const a = 0, rows = [];
  for (let t = 0; t < 3600; t += 300) rows.push([t, 60, 600]);           // every 5 min: all of the hour
  for (let t = 7200; t < 10800; t += 1800) rows.push([t, 60, 600]);     // every 30 min: 10 of each 30
  const z = heartZones(rows, a, 50, 190);
  assert.equal(z.recorded_s, 1 + 11 * 300 + 600 + 600);
});

test.after(() => { if (realNow) Date.now = realNow; });

test("HRV: the night's readings, else the first one of the morning", async () => {
  const { buildNights } = await import("../src/health/score.js");
  const day = midnight("2026-12-15", TZ), onset = day - 2 * 3600, wake = day + 7 * 3600;
  const sleep = [{ start: onset, end: wake, label: "asleep", value: 1 }];
  const hr = [];
  for (let t = onset; t < wake; t += 300) hr.push([t, 52, 600]);
  const at = (t, v) => ({ start: t, end: t, value: v });
  const night = (hrv) => buildNights({ sleep, hr, hrv, rhr: [], tz: TZ, now: wake + 8 * 3600, hold: 600 })[0].hrv;
  assert.equal(night([at(onset + 3600, 40), at(onset + 7200, 50), at(wake + 2 * 3600, 90)]), 45);   // night wins
  assert.equal(night([at(wake + 2 * 3600, 61), at(wake + 3 * 3600, 70)]), 61);                    // first morning reading
  assert.equal(night([at(wake + 7 * 3600, 61)]), null);                                           // afternoon: not last night's
});

test("her page: title from SITE_TITLE, marked as a health site, no strap footer", async () => {
  const { healthPage } = await import("../src/hlth.js");
  const html = `<html lang="en"><head><meta name="apple-mobile-web-app-title" content="Vitals"><title>Vitals · WHOOP local</title></head>
<body><footer><p>Personal tracking tool built on a reverse-engineered strap protocol and the WHOOP API. Not a medical device.</p><p>Vitals · local build</p></footer></body></html>`;
  const page = healthPage(html, { SITE_TITLE: "Sam · Vitals" });
  assert.match(page, /<html lang="en" data-site="health">/);
  assert.match(page, /<title>Sam · Vitals<\/title>/);
  assert.match(page, /apple-mobile-web-app-title" content="Sam · Vitals"/);
  assert.match(page, /health-site\.css/);
  assert.match(page, /health-site\.js/);
  assert.doesNotMatch(page, /WHOOP|strap/);
  assert.match(healthPage(html, {}), /<title>Vitals<\/title>/);
  assert.match(healthPage(html, { SITE_TITLE: '<b>"x"' }), /<title>&lt;b&gt;&quot;x&quot;<\/title>/);
});
