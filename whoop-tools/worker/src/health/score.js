// Turn the stored Apple Health samples into what the app reads: nights (sleep_night), daily
// Sleep / Recovery / Strain estimates (estimates, version hk-v1), workouts (api_workout) and the
// Home / Training / Insights snapshots in meta. Runs after every ingest and on the cron.

import {
  ENERGY_V1, GATES, MODEL, STRENGTH_RE, USUAL_WINDOW_DAYS, VERSION, bodyAge, bodyProfile, consistency, energy, energyForDay,
  median, personalMaxHr, profileAge, pyRound, recoveryScore, seenMaxHr, sleepBaseline, sleepScore, strainDay, trimp, usual, workoutStrain,
} from "./model.js";
import { home, insights, readiness, training } from "./snapshots.js";
import { dateOf, hourOf, iso, midnight, shift } from "./tz.js";

export const LOOKBACK_DAYS = 70;       // data loaded per run
export const RESCORE_DAYS = 45;        // days whose scores are rebuilt per run (older ones stay as stored)
const JOIN_S = 60 * 60;                // asleep stretches closer than this are one sleep
const WAKEUP_S = 5 * 60;               // awake this long inside the night is a wake-up
const NOON_H = 14;                     // a sleep ending after 14:00 is a nap, not the night
const RHR_WINDOW_S = 30 * 60;          // night resting HR: the calmest 30 minutes asleep...
const RHR_MIN_READINGS = 3;            // ...holding at least this many readings
const ASLEEP = new Set(["asleep", "core", "deep", "rem"]);
const RHR_PLAUSIBLE = [30, 100], HRV_PLAUSIBLE = [8, 250];

export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS sleep_night (date TEXT PRIMARY KEY, onset REAL, wake REAL, asleep_s REAL, awake_s REAL, wakeups INTEGER, rhr REAL, hrv REAL, usual_s REAL, status TEXT, headline TEXT, detail TEXT, segments TEXT, computed_at REAL, trace TEXT)",
  "CREATE TABLE IF NOT EXISTS estimates (date TEXT, kind TEXT, version TEXT, value REAL, ok INTEGER, why TEXT, row TEXT, inputs TEXT, computed_at REAL, PRIMARY KEY (date, kind, version))",
  // the columns index.js reads plus the ones cloud_sync.py adds on the Mac
  "CREATE TABLE IF NOT EXISTS api_workout (id TEXT PRIMARY KEY, start TEXT, end TEXT, sport_name TEXT, score_state TEXT, strain REAL, avg_hr REAL, max_hr REAL, kilojoule REAL, distance_m REAL, zone_raw TEXT, kcal REAL, source TEXT, suffer_score REAL, raw TEXT, notes TEXT)",
  "CREATE TABLE IF NOT EXISTS api_profile (key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)",
];

// ---------------- intervals ----------------
function union(iv) {
  const s = iv.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]), out = [];
  for (const [a, b] of s) {
    if (out.length && a <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], b);
    else out.push([a, b]);
  }
  return out;
}
const clip = (iv, a, b) => iv.map(([s, e]) => [Math.max(s, a), Math.min(e, b)]).filter(([s, e]) => e > s);
const length = (iv) => iv.reduce((t, [s, e]) => t + e - s, 0);
const covers = (iv, t) => iv.some(([s, e]) => s <= t && t < e);

function dur(s) {
  const t = pyRound(s / 60), h = Math.floor(t / 60), m = t % 60;
  return h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
}
const CLOCKS = new Map();
function clock(t, tz) {   // "07:05" in her time zone, the same text sleep.py writes
  if (!CLOCKS.has(tz)) CLOCKS.set(tz, new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
  return CLOCKS.get(tz).format(new Date(t * 1000));
}
/** sleep.words: the "how you slept" lines. */
export function words(n, tz) {
  const a = n.asleep_s, u = n.usual_s;
  let head = `You slept ${dur(a)}`;
  if (u) { const d = a - u; head += Math.abs(d) < 20 * 60 ? ", about your usual." : `, ${dur(Math.abs(d))} ${d > 0 ? "more" : "less"} than usual.`; }
  else head += ".";
  const w = n.wakeups;
  const woke = !w ? "without waking up" : w === 1 ? "woke up once" : `woke up ${w} times`;
  return [head, `Fell asleep at ${clock(n.onset, tz)}, up at ${clock(n.wake, tz)}, ${woke}.`];
}

/** Calmest RHR_WINDOW_S of readings while asleep: [mean, readings] or null. */
function calmest(hr, asleep) {
  const r = hr.filter(([t]) => covers(asleep, t));
  let best = null, j = 0, tot = 0;
  for (let i = 0; i < r.length; i++) {
    while (j < r.length && r[j][0] < r[i][0] + RHR_WINDOW_S) { tot += r[j][1]; j++; }
    const n = j - i;
    if (n >= RHR_MIN_READINGS && (best == null || tot / n < best)) best = tot / n;
    tot -= r[i][1];
  }
  return best;
}

/** Nights from the band's Sleep Analysis samples: one per wake-up date, the longest sleep ending before 14:00. */
export function buildNights({ sleep, hr, hrv, rhr, tz, now, hold }) {
  const asleepAll = union(sleep.filter((s) => ASLEEP.has(s.label)).map((s) => [s.start, s.end]));
  const groups = [];
  for (const iv of asleepAll) {
    const g = groups.at(-1);
    if (g && iv[0] - g.at(-1)[1] < JOIN_S) g.push(iv); else groups.push([iv]);
  }
  const best = new Map();
  for (const g of groups) {
    const onset = g[0][0], wake = g.at(-1)[1];
    if (hourOf(wake, tz) >= NOON_H) continue;                    // a nap
    const date = dateOf(wake, tz), asleep = length(g);
    if (!best.has(date) || asleep > best.get(date).asleep) best.set(date, { date, onset, wake, asleep, iv: g });
  }
  const out = [];
  for (const b of [...best.values()].sort((x, y) => x.date.localeCompare(y.date))) {
    const { onset, wake } = b;
    const inside = sleep.filter((s) => s.end > onset - 3600 && s.start < wake + 3600);
    const stage = (labels) => union(inside.filter((s) => labels.includes(s.label)).map((s) => [s.start, s.end]));
    const deep = clip(stage(["deep"]), onset, wake), rem = clip(stage(["rem"]), onset, wake), core = clip(stage(["core"]), onset, wake);
    const awakeIv = stage(["awake"]), bed = stage(["inbed"]);
    const hasStages = length(deep) + length(rem) + length(core) > 0;
    // awake gaps inside the night, 5+ minutes
    let wakeups = 0;
    for (let i = 1; i < b.iv.length; i++) if (b.iv[i][0] - b.iv[i - 1][1] >= WAKEUP_S) wakeups++;
    const asleep_s = b.asleep, awake_s = wake - onset - asleep_s;
    const asleepIv = b.iv;
    // resting heart rate and HRV for the night
    let rest = calmest(hr, asleepIv), from = "heart rate asleep";
    if (rest == null) {
      const h = rhr.filter((s) => dateOf(s.start, tz) === b.date).map((s) => s.value);
      if (h.length) { rest = median(h); from = "Health's resting heart rate"; }
    }
    const hv = hrv.filter((s) => s.start >= onset - 1800 && s.start <= wake + 1800).map((s) => s.value);
    let nightHrv = hv.length ? median(hv) : null;
    // none in the night: the first reading of the morning, up to 6 h after waking. Some bands only
    // measure HRV on demand, and a value typed in by hand (the "Log HRV" Shortcut) lands here too.
    if (nightHrv == null) {
      const am = hrv.filter((s) => s.start > wake + 1800 && s.start <= wake + 6 * 3600);
      if (am.length) nightHrv = am.reduce((a, s) => (s.start < a.start ? s : a)).value;
    }
    if (nightHrv != null && !(HRV_PLAUSIBLE[0] <= nightHrv && nightHrv <= HRV_PLAUSIBLE[1])) nightHrv = null;
    // what the app draws: an hour either side as runs of asleep / awake / no data
    const lo = onset - 3600, hi = wake + 3600, segs = [];
    for (let t = lo; t < hi; t += 60) {
      const k = covers(asleepIv, t) ? "s" : (t >= onset && t < wake) || covers(awakeIv, t) || covers(bed, t) ? "a" : "-";
      if (segs.length && segs.at(-1)[2] === k) segs.at(-1)[1] = t + 60; else segs.push([t, t + 60, k]);
    }
    let trace = null;
    if (hasStages) {
      const t0 = onset - 1800, n = Math.ceil((wake + 1800 - t0) / 60), st = [], hrm = [];
      const byMin = new Map();
      for (const [t, v] of hr) if (t >= t0 && t < t0 + n * 60) { const i = Math.floor((t - t0) / 60); (byMin.get(i) || byMin.set(i, []).get(i)).push(v); }
      for (let i = 0; i < n; i++) {
        const t = t0 + i * 60 + 30;
        st.push(covers(deep, t) ? "d" : covers(rem, t) ? "r" : covers(core, t) || covers(asleepIv, t) ? "l"
          : covers(awakeIv, t) || covers(bed, t) || (t >= onset && t < wake) ? "w" : "-");
        const m = byMin.get(i);
        hrm.push(m ? Math.round(median(m)) : null);
      }
      trace = JSON.stringify({ t0, step: 60, hr: hrm, st: st.join(""), sparse: true });
    }
    out.push({
      date: b.date, onset, wake, asleep_s, awake_s, wakeups, rhr: rest, hrv: nightHrv, rhr_from: rest != null ? from : null,
      light_s: hasStages ? length(core) : null, deep_s: hasStages ? length(deep) : null, rem_s: hasStages ? length(rem) : null,
      status: now - wake > 30 * 60 ? "done" : "ongoing", segments: JSON.stringify(segs), trace, computed_at: now,
    });
  }
  // usual time asleep (sleep.usual_s): your last 30 done nights before this one, once there are 3
  for (const n of out) {
    const before = out.filter((x) => x.date < n.date && x.status === "done").slice(-30).map((x) => x.asleep_s);
    n.usual_s = before.length >= 3 ? median(before) : null;
    [n.headline, n.detail] = words(n, tz);
  }
  return out;
}

/** Heart-rate samples cut to [a, b), as [ts, hr, hold]. */
function cut(hr, a, b) {
  let lo = 0, hi = hr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (hr[m][0] < a) lo = m + 1; else hi = m; }
  const out = [];
  for (let i = lo; i < hr.length && hr[i][0] < b; i++) out.push(hr[i]);
  return out;
}

/** Seconds of heart rate held per local day: each reading back to the previous, at most `hold`. */
function heldByDay(hr, tz) {
  const out = {};
  let prev = null;
  for (const [ts, , cap] of hr) {
    const dt = prev == null ? cap : Math.min(ts - prev, cap);
    const d = dateOf(ts, tz);
    out[d] = (out[d] || 0) + dt;
    prev = ts;
  }
  return out;
}

const SPORT = [[/run|jog/i, "running"], [/cycl|bik|ride/i, "cycling"], [/swim/i, "swimming"], [/walk|hik/i, "walking"],
  [/strength|weight|functional|core training/i, "strength training"], [/yoga/i, "yoga"], [/pilates/i, "pilates"]];
const sportName = (t) => (SPORT.find(([re]) => re.test(t)) || [null, String(t).toLowerCase()])[1];

/** Everything above, for `now`. Pure: `data` is what load() read from D1. */
export function compute(data, { now, tz, hold }) {
  const today = dateOf(now, tz);
  const hr = data.hr.map(([t, v]) => [t, v, hold]);
  const [body, missing] = bodyProfile(data.profile);
  const age = profileAge(data.profile.birth_year, today);
  const seen = seenMaxHr(hr);
  const nightsList = buildNights({ sleep: data.sleep, hr, hrv: data.hrv, rhr: data.rhr, tz, now, hold });
  const nights = new Map(nightsList.map((n) => [n.date, n]));
  const done = (d) => { const n = nights.get(d); return n && n.status === "done" ? n : null; };
  const firstHr = data.firstHr ?? (hr[0] && hr[0][0]);
  let firstDay = null;
  if (firstHr) { const d = dateOf(firstHr, tz); firstDay = firstHr - midnight(d, tz) > 4 * 3600 ? shift(d, 1, tz) : d; }

  const priorFor = (d) => {
    const lo = dateOf(midnight(d, tz) - USUAL_WINDOW_DAYS * 86400, tz);
    return nightsList.filter((n) => n.date < d && n.date >= lo && n.status === "done" && n.rhr != null
      && n.rhr >= RHR_PLAUSIBLE[0] && n.rhr <= RHR_PLAUSIBLE[1]).reverse().map((n) => ({ rhr: n.rhr, hrv: n.hrv }));
  };
  const strainModel = (d) => {
    const [top, src] = personalMaxHr(MODEL.strain, profileAge(data.profile.birth_year, d), seen);
    return { ...MODEL.strain, max_hr: top, max_hr_from: src };
  };
  const sleepModel = (d) => {
    const hours = nightsList.filter((n) => n.date < d && n.status === "done" && n.asleep_s > 0).slice(-30).map((n) => n.asleep_s / 3600);
    const [base, src] = sleepBaseline(hours, MODEL.sleep);
    return { ...MODEL.sleep, baseline_h: base, baseline_from: src };
  };
  const windowOf = (d) => {
    const s0 = done(d), s1 = done(shift(d, 1, tz));
    const a = s0 ? s0.onset : midnight(d, tz) + 4 * 3600, b = s1 ? s1.onset : midnight(shift(d, 1, tz), tz) + 4 * 3600;
    return [a, Math.min(b, now), b > now];
  };

  // ---- daily estimates, oldest first: sleep needs the day before's strain and shortfall
  const est = new Map();
  const startDate = [firstDay, shift(today, -(RESCORE_DAYS - 1), tz)].filter(Boolean).sort().at(-1);
  const dates = [];
  for (let d = startDate; d && d <= today; d = shift(d, 1, tz)) dates.push(d);
  const prevStored = data.prevEst || {};
  for (const d of dates) {
    const u = usual(priorFor(d));
    const rest = u.rhr || MODEL.strain.rest_default;
    const ms = strainModel(d), msl = sleepModel(d);
    const p = est.get(shift(d, -1, tz)) || (d === startDate ? prevStored : {});
    const prevStrain = p.strain && p.strain.ok ? p.strain.value : null;
    const prevSleep = p.sleep && p.sleep.ok ? p.sleep : null;
    const n = done(d);
    const cons = consistency([0, 1, 2, 3].map((i) => done(shift(d, -i, tz))), msl);
    const sl = n ? sleepScore(n, prevStrain, prevSleep, msl, cons, iso, { source: "band sleep record", stages: n.light_s != null }) : null;
    const rc = n && n.rhr != null ? recoveryScore({ resting: n.rhr, hrv: n.hrv, wake: n.wake, from: n.rhr_from,
      suspect: !(RHR_PLAUSIBLE[0] <= n.rhr && n.rhr <= RHR_PLAUSIBLE[1]) }, u, sl, MODEL.recovery, iso) : null;
    const [a, b, ongoing] = windowOf(d);
    const rows = cut(hr, a, b);
    const st = strainDay(rows, a, b, ongoing, rest, ms, iso);
    if (st) {
      st.inputs.hold_s = hold;
      st.inputs.readings = rows.length;
      const [kj, inp] = energyForDay(rows, body, missing, d, a, b, rest, st.inputs.max_hr, ongoing, ENERGY_V1, GATES.strain_coverage);
      st.row.kilojoule = kj;
      st.row.energy_why = kj == null ? inp.why ?? null : null;
      st.inputs.energy = { ...inp, version: "energy_v1" };
    }
    est.set(d, { sleep: sl, recovery: rc, strain: st, u });
  }

  // ---- workouts (scores.fill_manual: strain, heart rate and energy from the readings during it)
  const seenW = new Map();
  for (const w of [...data.workouts].sort((x, y) => (y.kcal != null) - (x.kcal != null))) {
    const key = `${Math.round(w.start / 60)}|${sportName(w.type)}`;        // the same workout from two sources
    if (!seenW.has(key)) seenW.set(key, w);
  }
  const workouts = [...seenW.values()].sort((x, y) => x.start - y.start).map((w) => {
    const d = dateOf(w.start, tz), u = usual(priorFor(d)), ms = strainModel(d);
    const rest = u.rhr || MODEL.strain.rest_default;
    const rows = cut(hr, w.start, Math.min(w.end, now));
    const ws = workoutStrain(rows, w.start, Math.min(w.end, now), rest, ms);
    const tr = trimpZones(rows, w.start, Math.min(w.end, now), ms.max_hr);
    let kj = null, kjFrom = null;
    if (body && ws) { kj = pyRound(energy(rows, w.start, w.end, rest, ms.max_hr, body, Number(d.slice(0, 4)) - body.birth_year, ENERGY_V1).kcal * 4.184, 1); kjFrom = "heart rate"; }
    else if (w.kcal != null) { kj = pyRound(w.kcal * 4.184, 1); kjFrom = "Apple Health"; }
    return {
      id: `hk-${Math.round(w.start)}-${sportName(w.type).replace(/\W+/g, "-")}`, start: iso(w.start), end: iso(w.end), sport_name: sportName(w.type),
      score_state: "SCORED", strain: ws ? ws.strain : null, avg_hr: ws ? ws.avg_hr : null, max_hr: ws ? ws.max_hr : null, kilojoule: kj,
      distance_m: w.distance_m, zone_raw: tr.zones ? JSON.stringify({ workout_zones: tr.zones }) : null, kcal: kj != null ? pyRound(kj / 4.184) : null,
      source: "health", suffer_score: tr.load, raw: JSON.stringify({ name: w.type, kcal_from: kjFrom, health_kcal: w.kcal }), notes: null,
      name: w.type, secs: Math.round(w.end - w.start), recorded_min: ws ? ws.recorded_min : null,
    };
  });

  // ---- snapshots
  const tE = est.get(today) || {};
  const u = tE.u || usual(priorFor(today));
  const midToday = midnight(today, tz);
  const hrToday = cut(hr, midToday, now + 1);
  const held = heldByDay(hr, tz);
  const todayWorkouts = workouts.filter((w) => dateOf(Date.parse(w.start) / 1000, tz) === today).map((w) => ({
    id: w.id, start: w.start, end: w.end, sport_name: w.sport_name, name: w.name, distance_m: w.distance_m, source: w.source, secs: w.secs,
    strain: w.strain, avg_hr: w.avg_hr, max_hr: w.max_hr, recorded_min: w.recorded_min,
  }));
  const ms = strainModel(today);
  const nowNights = nightsList.filter((n) => n.status === "done" && n.date > shift(today, -14, tz) && n.date <= today && n.asleep_s > 3 * 3600);
  const ba = bodyAge({
    age: data.profile.birth_year ? (() => { const y = Math.trunc(Number(data.profile.birth_year)); const t = Number(today.slice(0, 4)); return y >= 1900 && y <= t - 10 ? t - y : null; })() : null,
    maxHr: ms.max_hr,
    rhrs: nightsList.filter((n) => n.date > shift(today, -14, tz) && n.date <= today && n.rhr != null).map((n) => n.rhr),
    hrRows: cut(hr, now - 28 * 86400, now), nights: nowNights,
    strengthMin: workouts.filter((w) => Date.parse(w.start) / 1000 >= now - 28 * 86400 && STRENGTH_RE.test(w.sport_name)).reduce((t, w) => t + w.secs / 60, 0),
    now,
  });
  const homeJson = home({ today, tz, now, est, nights, firstDay, body, u, hrToday, workouts, todayWorkouts, bodyAge: ba, held, hold });
  homeJson.name = data.profile.first_name || null;            // home.py: for "Good afternoon, <name>"
  const strainOk = {};
  for (const [d, e] of est) if (e.strain && e.strain.ok) strainOk[d] = e.strain.value;
  const trainingJson = { load: training(workouts, today), readiness: readiness(today, u, nights.get(today) || null, strainOk, tz) };
  const insightsJson = insights({ today, tz, est, workouts, firstHr, held });
  return { today, dates, nights: nightsList, est, workouts, home: homeJson, training: trainingJson, insights: insightsJson, lastHr: hr.length ? hr.at(-1)[0] : null };
}

/** TRIMP plus seconds per zone (50-60 % ... 90-100 % of max), for the app's zone bars. */
function trimpZones(rows, a, b, maxHr) {
  const load = trimp(rows, a, b, maxHr);
  if (load == null) return { load: null, zones: null };
  const z = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let prev = null;
  for (const [ts, h, cap] of rows) {
    const dt = prev == null ? Math.min(cap, ts - a + 1) : Math.min(ts - prev, cap);
    prev = ts;
    const p = h / maxHr;
    if (p >= 0.5) z[Math.min(5, Math.floor((p - 0.5) * 10) + 1)] += dt;
  }
  for (const k of Object.keys(z)) z[k] = Math.round(z[k]);
  return { load, zones: z };
}

// ---------------- D1 ----------------
export async function ensureSchema(DB) {
  await DB.batch(SCHEMA.map((q) => DB.prepare(q)));
}

export async function load(DB, now, tz) {
  const since = now - LOOKBACK_DAYS * 86400;
  const [hr, samples, wk, prof, first] = await DB.batch([
    DB.prepare("SELECT ts, hr FROM ble_hr WHERE ts >= ? AND hr > 0 ORDER BY ts").bind(since),
    DB.prepare("SELECT kind, start, end, label, value FROM hk_sample WHERE kind IN ('sleep','hrv','rhr') AND end >= ? ORDER BY start").bind(since),
    DB.prepare("SELECT start, end, type, kcal, distance_m, src FROM hk_workout WHERE end >= ? ORDER BY start").bind(since),
    DB.prepare("SELECT key, value FROM api_profile"),
    DB.prepare("SELECT MIN(ts) t FROM ble_hr WHERE hr > 0"),
  ]);
  const s = samples.results;
  const data = {
    hr: hr.results.map((r) => [r.ts, r.hr]),
    sleep: s.filter((r) => r.kind === "sleep"), hrv: s.filter((r) => r.kind === "hrv"), rhr: s.filter((r) => r.kind === "rhr"),
    workouts: wk.results, profile: Object.fromEntries(prof.results.map((r) => [r.key, r.value])), firstHr: first.results[0]?.t ?? null,
  };
  // the stored scores of the day before the rebuilt ones (sleep debt and strain carry over)
  const before = shift(dateOf(now, tz), -RESCORE_DAYS, tz);
  const prev = await DB.prepare("SELECT kind, value, ok, row, inputs FROM estimates WHERE date = ? AND version = ?").bind(before, VERSION).all();
  data.prevEst = {};
  for (const r of prev.results) {
    try { data.prevEst[r.kind] = { value: r.value, ok: !!r.ok, row: JSON.parse(r.row), inputs: JSON.parse(r.inputs) }; } catch { /* ignore */ }
  }
  return data;
}

function inserts(DB, sql, cols, list) {
  const per = Math.floor(100 / cols), out = [];
  for (let i = 0; i < list.length; i += per) {
    const part = list.slice(i, i + per);
    out.push(DB.prepare(`${sql} VALUES ${part.map(() => `(${Array(cols).fill("?").join(",")})`).join(",")}`).bind(...part.flat()));
  }
  return out;
}

/** Rescore and write. Returns a short report. */
export async function rescore(env, now = Date.now() / 1000) {
  const tz = env.TZ || "UTC";
  const hold = Math.max(60, Math.min(30 * 60, Number(env.HR_HOLD_MIN || 10) * 60));
  const DB = env.DB;
  await ensureSchema(DB);
  const t0 = Date.now();
  const data = await load(DB, now, tz);
  const r = compute(data, { now, tz, hold });
  const first = r.dates[0];
  const estRows = [];
  for (const [d, e] of r.est) for (const kind of ["sleep", "recovery", "strain"]) {
    const x = e[kind];
    if (x) estRows.push([d, kind, VERSION, x.value, x.ok ? 1 : 0, x.why, JSON.stringify(x.row), JSON.stringify(x.inputs), now]);
  }
  const nightCols = ["date", "onset", "wake", "asleep_s", "awake_s", "wakeups", "rhr", "hrv", "usual_s", "status", "headline", "detail", "segments", "computed_at", "trace"];
  const wCols = ["id", "start", "end", "sport_name", "score_state", "strain", "avg_hr", "max_hr", "kilojoule", "distance_m", "zone_raw", "kcal", "source", "suffer_score", "raw", "notes"];
  const lookback = dateOf(now - LOOKBACK_DAYS * 86400, tz);
  const meta = [
    ["home_json", JSON.stringify(r.home)], ["training_json", JSON.stringify(r.training)], ["insights_json", JSON.stringify(r.insights)],
    ["scores_version", VERSION], ["last_cloud_sync", String(now)], ["site_kind", "health"],
    ...(r.lastHr ? [["last_ble_sync", String(r.lastHr)]] : []),
  ];
  const stmts = [
    ...(first ? [DB.prepare("DELETE FROM estimates WHERE version = ? AND date >= ?").bind(VERSION, first)] : []),
    DB.prepare("DELETE FROM sleep_night WHERE date >= ?").bind(lookback),
    DB.prepare("DELETE FROM api_workout WHERE source = 'health' AND end >= ?").bind(iso(now - LOOKBACK_DAYS * 86400)),
    ...inserts(DB, "INSERT OR REPLACE INTO estimates (date, kind, version, value, ok, why, row, inputs, computed_at)", 9, estRows),
    ...inserts(DB, `INSERT OR REPLACE INTO sleep_night (${nightCols.join(",")})`, nightCols.length, r.nights.map((n) => nightCols.map((k) => n[k] ?? null))),
    ...inserts(DB, `INSERT OR REPLACE INTO api_workout (${wCols.join(",")})`, wCols.length, r.workouts.map((w) => wCols.map((k) => w[k] ?? null))),
    ...inserts(DB, "INSERT OR REPLACE INTO meta (key, value)", 2, meta),
  ];
  await DB.batch(stmts);              // one transaction: the app never sees half a rescore
  return { today: r.today, days: r.dates.length, nights: r.nights.length, workouts: r.workouts.length, ms: Date.now() - t0 };
}
