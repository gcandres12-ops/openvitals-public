// The JSON snapshots the front end reads from meta: home_json (home.py), training_json
// (training.py + readiness.py) and insights_json (insights.py). Pure functions over what
// score.js worked out; same shapes as the Python side.

import { KJ_PER_KCAL, median, pyRound } from "./model.js";
import { dateOf, midnight, shift } from "./tz.js";

const GOOD = 67, LOW = 34;

// ---------------- home.py ----------------
function dial(est) {
  if (!est) return { value: null, ok: false, why: "No data yet" };
  return { value: est.value, ok: est.ok, why: est.why, row: est.row, inputs: est.inputs };
}

/** Days ending today (or yesterday) with at least an hour of heart rate. `held`: {date: seconds}. */
export function streak(held, today, tz, minMinutes = 60) {
  const got = new Set(Object.entries(held).filter(([, s]) => s >= minMinutes * 60).map(([d]) => d));
  let d = got.has(today) ? today : shift(today, -1, tz), n = 0;
  while (got.has(d)) { n++; d = shift(d, -1, tz); }
  return n;
}

/** home.calories */
function calories(body, strainRow, inputs) {
  if (!body) return { value: null, setup: true, why: "Add your body data to estimate it" };
  const e = (inputs || {}).energy || {}, act = e.active_kcal ?? null, kj = strainRow.kilojoule;
  if (kj == null && (inputs || {}).ongoing && e.kcal != null) return { value: pyRound(e.kcal), active: act, setup: false, why: null, so_far: true };
  if (kj == null) return { value: null, setup: false, why: strainRow.energy_why || "Not enough worn time today yet" };
  return { value: pyRound(kj / KJ_PER_KCAL), active: act, setup: false, why: null };
}

export function home(x) {
  const { today, tz, now, est, nights, firstDay, body, u, hrToday, workouts, todayWorkouts, bodyAge, held, hold } = x;
  const out = est.get(today) || {};
  const sl = dial(out.sleep), rc = dial(out.recovery), st = dial(out.strain);
  if (firstDay && today < firstDay) for (const d of [sl, rc, st]) if (d.value == null) d.why = "Starts tomorrow, your first full day worn";
  if (sl.value == null && !nights.get(today)) sl.why = "No night from your band yet";
  const recRow = rc.row || {}, sleepRow = sl.row || {};
  const vit = {
    rhr: { value: recRow.resting_hr ?? null, usual: u.rhr },
    hrv: { value: recRow.hrv_rmssd_ms ?? null, usual: u.hrv, kind: "sdnn" },
    resp_rate: { value: null, why: "Your band doesn't measure breathing rate" },
    skin_temp: null,
    usual_nights: u.nights,
  };
  vit.calories = calories(body, st.row || {}, st.inputs || {});
  if (sl.row) {
    const r = sl.row;
    Object.assign(sl, { asleep_ms: (r.total_in_bed_ms || 0) - (r.total_awake_ms || 0), need_ms: r.need_ms, start: r.start, end: r.end,
      disturbances: r.disturbances, efficiency: r.sleep_efficiency });
  }
  if (rc.value != null) rc.zone = rc.value >= GOOD ? "good" : rc.value < LOW ? "low" : "fair";
  if (rc.value != null && rc.inputs?.basis && !rc.inputs.basis.includes("hrv")) rc.basis_note = "without HRV";   // shown under the dial: no HRV in the night or the morning after
  st.ongoing = !!(st.inputs || {}).ongoing;
  for (const d of [sl, rc, st]) { delete d.row; delete d.inputs; }
  const lastNight = [...nights.values()].sort((a, b) => b.date.localeCompare(a.date))[0];
  const hrs = hrToday.map((r) => r[1]);
  return {
    date: today,
    streak: streak(held, today, tz),
    sleep: sl, recovery: rc, strain: st,
    live: { hr: null, fresh: false },
    today: { min: hrs.length ? Math.min(...hrs) : null, avg: hrs.length ? pyRound(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null,
      max: hrs.length ? Math.max(...hrs) : null, minutes: pyRound((held[today] || 0) / 60) },
    night: lastNight ? { date: lastNight.date, asleep_s: lastNight.asleep_s, rhr: lastNight.rhr, hrv: lastNight.hrv, headline: lastNight.headline, detail: lastNight.detail } : null,
    workouts: workouts.slice(-3).reverse().map((w) => ({ id: w.id, start: w.start, end: w.end, sport_name: w.sport_name, distance_m: w.distance_m,
      kilojoule: w.kilojoule, suffer_score: w.suffer_score, source: w.source, notes: null })),
    today_workouts: todayWorkouts,
    vitals: vit,
    battery: null,
    body_age: bodyAge,
    // for the front end: this site is fed by Apple Health, not a strap on a Mac
    site: { kind: "health", hold_min: Math.round(hold / 60),
      note: "Scores are estimated on this site from your band's Apple Health data (heart rate every few minutes, the band's own sleep), not by the band's maker." },
    computed_at: now,
  };
}

// ---------------- training.py ----------------
const ZONES = [[0.8, "easing", "Easing off"], [1.3, "steady", "Steady"], [1.5, "building", "Building fast"], [Infinity, "spike", "Spike"]];
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const r1 = (v) => pyRound(v, 1);
const FORM = [[-30, "risk", "High risk"], [-10, "optimal", "Building"], [5, "neutral", "Neutral"],
  [25, "fresh", "Fresh"], [Infinity, "transition", "Losing fitness"]];
const GROUPS = ["running", "cycling", "swimming", "gym", "other"];
const CTL_DAYS = 42, ATL_DAYS = 7;

export function sportGroup(sport) {
  const s = (sport || "").toLowerCase();
  if (s.includes("run")) return "running";
  if (s.includes("ride") || s.includes("cycl") || s.includes("bik")) return "cycling";
  if (s.includes("swim")) return "swimming";
  if (["strength", "weight", "gym", "crossfit"].some((k) => s.includes(k))) return "gym";
  return "other";
}

/** Fitness, fatigue and form by day, from the first workout to today (training.pmc). */
export function pmc(rows, today) {
  if (!rows.length) return [];
  const daily = {};
  for (const r of rows) daily[r.day] = (daily[r.day] || 0) + r.load;
  let d = Object.keys(daily).sort()[0], ctl = 0, atl = 0;
  const out = [];
  while (d <= today) {
    const form = ctl - atl;                    // yesterday's values
    const load = daily[d] || 0;
    ctl += (load - ctl) / CTL_DAYS;
    atl += (load - atl) / ATL_DAYS;
    out.push({ day: d, load: r1(load), fitness: r1(ctl), fatigue: r1(atl), form: r1(form) });
    d = addDays(d, 1);
  }
  return out;
}

function groupTotals(rs) {
  const out = Object.fromEntries(GROUPS.map((g) => [g, { load: 0, km: 0, hours: 0, n: 0 }]));
  for (const r of rs) {
    const s = out[r.group];
    s.load += r.load; s.km += (r.distance_m || 0) / 1000; s.hours += r.mins / 60; s.n += 1;
  }
  return Object.fromEntries(Object.entries(out).map(([g, v]) => [g, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, r1(x)]))]));
}

/** workouts: api_workout rows {start, end, sport_name, suffer_score, distance_m, raw, source}. */
export function training(workouts, today, weeks = 12) {
  const rows = workouts.filter((w) => w.start).map((w) => ({ ...w })).sort((a, b) => a.start.localeCompare(b.start));
  if (!rows.length) return null;
  for (const r of rows) {
    r.group = sportGroup(r.sport_name);
    r.day = r.start.slice(0, 10);
    let mv = null;
    try { mv = JSON.parse(r.raw || "{}").moving_time; } catch { /* ignore */ }
    r.mins = (mv ? Number(mv) : Math.max(0, (Date.parse(r.end) - Date.parse(r.start)) / 1000 || 0)) / 60;
  }
  const perMin = {};
  for (const r of rows) if (r.suffer_score != null && r.mins > 5) (perMin[r.sport_name] ||= []).push(r.suffer_score / r.mins);
  const rate = Object.fromEntries(Object.entries(perMin).filter(([, v]) => v.length >= 3).map(([k, v]) => [k, median(v)]));
  // a sport with no effort of its own borrows the median of all sports
  const every = Object.values(perMin).flat();
  const rateAll = every.length >= 3 ? median(every) : null;
  let estimated = 0;
  for (const r of rows) {
    if (r.suffer_score != null) r.load = Number(r.suffer_score);
    else if (rate[r.sport_name] != null && r.mins > 0) { r.load = rate[r.sport_name] * r.mins; estimated++; }
    else if (rateAll != null && r.mins > 0) { r.load = rateAll * r.mins; estimated++; }
    else r.load = 0.0;
  }
  const window = (days) => { const lo = addDays(today, -(days - 1)); return rows.filter((r) => lo <= r.day && r.day <= today); };
  const sumL = (rs) => rs.reduce((a, r) => a + r.load, 0);
  const acute = sumL(window(7)), chronic = sumL(window(28)) / 4;
  const ratio = chronic > 0 ? acute / chronic : null;
  const zone = ratio != null ? ZONES.find((z) => ratio < z[0]) : null;
  const wd = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7;
  const monday = addDays(today, -wd);
  const wk = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const a = addDays(monday, -7 * i), b = addDays(a, 6);
    const rs = rows.filter((r) => a <= r.day && r.day <= b);
    const by = {};
    for (const r of rs) {
      const s = (by[r.sport_name] ||= { load: 0, km: 0, hours: 0, n: 0 });
      s.load += r.load; s.km += (r.distance_m || 0) / 1000; s.hours += r.mins / 60; s.n += 1;
    }
    wk.push({ week: a, load: r1(sumL(rs)), hours: r1(rs.reduce((x, r) => x + r.mins, 0) / 60),
      sports: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, r1(vv)]))])),
      groups: groupTotals(rs) });
  }
  const thisWeek = rows.filter((r) => monday <= r.day && r.day <= today);
  const sport7 = {};
  for (const r of thisWeek) {
    const s = (sport7[r.sport_name] ||= { km: 0, hours: 0, n: 0 });
    s.km += (r.distance_m || 0) / 1000; s.hours += r.mins / 60; s.n += 1;
  }
  const last = rows.at(-1);
  const curve = pmc(rows, today);
  const now = curve.at(-1) || null, weekAgo = curve.length >= 8 ? curve.at(-8) : null;
  const fz = now ? FORM.find((z) => now.form < z[0]) : null;
  return {
    fitness: now && now.fitness, fatigue: now && now.fatigue, form: now && now.form,
    fitness_7d: now && weekAgo ? r1(now.fitness - weekAgo.fitness) : null,
    form_zone: fz ? fz[1] : null, form_label: fz ? fz[2] : "Not enough data",
    pmc: curve.slice(-90),
    week_groups: groupTotals(thisWeek),
    today, acute: r1(acute), chronic: r1(chronic), ratio: ratio != null ? pyRound(ratio, 2) : null,
    zone: zone ? zone[1] : null, zone_label: zone ? zone[2] : "Not enough data",
    week_start: monday, week_load: r1(sumL(thisWeek)),
    week_avg: wk.length >= 5 ? r1(wk.slice(-5, -1).reduce((a, w) => a + w.load, 0) / 4) : null,
    week_hours: r1(thisWeek.reduce((a, r) => a + r.mins, 0) / 60), week_sessions: thisWeek.length,
    week_sports: Object.fromEntries(Object.entries(sport7).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, r1(vv)]))])),
    weeks: wk,
    last: { start: last.start, sport: last.sport_name, days_ago: Math.round((Date.parse(today) - Date.parse(last.day)) / 864e5) },
    estimated, sessions: rows.length, sources: [...new Set(rows.map((r) => r.source || "whoop"))].sort(),
    // HK: no Strava Relative Effort; a session's load is Edwards TRIMP from its heart rate
    load_method: "trimp",
  };
}

// ---------------- readiness.py ----------------
const MIN_BASELINE = 7;
const flag = (z) => (z >= 0.5 ? "good" : z > -0.5 ? "neutral" : z > -1.0 ? "watch" : "bad");
const TEXT = {
  hrv: { good: "above your usual: well recovered", neutral: "in your normal range", watch: "a little below your usual", bad: "well below your usual: your body is still working" },
  rhr: { good: "at or below your usual", neutral: "in your normal range", watch: "a little high", bad: "clearly above your usual: hard training, illness or a late night can do this" },
};
const signal = (key, label, value, usual, unit, f, detail, extra = {}) => ({ key, label, value, usual, unit, flag: f, detail, ...extra });

/** night: today's {rhr, hrv}; strainOk: {date: strain} of complete days whose estimate passed. */
export function readiness(today, u, night, strainOk, tz) {
  const signals = [];
  const own = u.source === "own" && (u.nights || 0) >= MIN_BASELINE;
  if (night && own) {
    if (night.hrv && night.hrv > 0 && u.hrv && u.hrv > 0) {
      const z = Math.log(night.hrv / u.hrv) / u.hrv_spread, f = flag(z);
      signals.push(signal("hrv", "HRV", pyRound(night.hrv), pyRound(u.hrv), "ms", f, TEXT.hrv[f], { z: pyRound(z, 2) }));
    }
    if (night.rhr && u.rhr) {
      const z = (u.rhr - night.rhr) / u.rhr_spread, f = flag(z);
      signals.push(signal("rhr", "Resting HR", pyRound(night.rhr), pyRound(u.rhr), "bpm", f, TEXT.rhr[f], { z: pyRound(z, 2) }));
    }
  }
  let acwr = null;
  const lo = shift(today, -28, tz), hi = shift(today, -1, tz);
  const days = Object.entries(strainOk).filter(([d, v]) => d >= lo && d <= hi && v != null);
  if (days.length >= 14) {
    const acute = days.filter(([d]) => d >= shift(today, -7, tz)).map(([, v]) => v), chronic = days.map(([, v]) => v);
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    if (acute.length && mean(chronic) > 0) {
      const a = mean(acute), ch = mean(chronic);
      acwr = a / ch;
      const [f, t] = acwr < 0.8 ? ["watch", "lighter than your recent weeks: room to build"] : acwr < 1.3 ? ["good", "in the sweet spot for your recent weeks"]
        : acwr < 1.5 ? ["watch", "building fast: watch for fatigue"] : ["bad", "a spike on your recent weeks: higher injury risk"];
      signals.push(signal("load", "Training load", pyRound(acwr, 2), 1.0, "acute:chronic", f, t, { acute: pyRound(a, 1), chronic: pyRound(ch, 1) }));
    }
  }
  const have = own || acwr != null;
  let level, headline, summary;
  const flags = signals.map((s) => s.flag);
  const bad = flags.filter((f) => f === "bad").length;
  if (!signals.length || !have) [level, headline, summary] = ["learning", "Learning", "A few more nights of your own and readiness will have something to compare with."];
  else if (bad >= 2 || (signals.some((s) => ["hrv", "rhr", "resp"].includes(s.key) && s.flag === "bad") && signals.some((s) => s.key === "load" && s.flag === "bad")))
    [level, headline, summary] = ["rundown", "Run down", "Several signals are down at once. Make today a recovery day and protect tonight's sleep."];
  else if (bad) [level, headline, summary] = ["strained", "Strained", "One signal is flagging. Training is fine if you keep it controlled."];
  else if (flags.filter((f) => f === "good").length >= 2 && !flags.includes("watch")) [level, headline, summary] = ["primed", "Primed", "Your signals line up and your load is supported. A harder session is well backed today."];
  else [level, headline, summary] = ["balanced", "Balanced", "Nothing is flagging. Train by feel."];
  return { date: today, version: "r1", level, headline, summary, signals, acwr: acwr != null ? pyRound(acwr, 2) : null,
    baseline_nights: u.nights || 0, needs_nights: MIN_BASELINE, alerts: [] };
}

// ---------------- insights.py ----------------
export function insights({ today, tz, est, workouts, firstHr, held }) {
  const days = {};
  const put = (d, kv) => { if (!d) return; const row = (days[d] ||= {}); for (const [k, v] of Object.entries(kv)) if (v != null) row[k] = v; };
  for (const [d, e] of [...est.entries()].sort()) {
    if (e.recovery) put(d, { recovery: e.recovery.ok ? e.recovery.value : null, hrv: e.recovery.row?.hrv_rmssd_ms, rhr: e.recovery.row?.resting_hr });
    if (e.sleep && e.sleep.ok) put(d, { sleep: e.sleep.value });
    if (e.strain && (e.strain.ok || d === today)) put(d, { strain: e.strain.value, strain_partial: e.strain.ok ? null : true });
  }
  for (const v of Object.values(days)) for (const k of ["recovery", "sleep", "hrv", "rhr", "strain"]) if (v[k] != null) v[k] = pyRound(Number(v[k]), 1);
  const work = workouts.map((w) => {
    let z = null;
    try { const wz = JSON.parse(w.zone_raw || "null")?.workout_zones; if (wz) z = [1, 2, 3, 4, 5].map((k) => Math.round(wz[k] || 0)); } catch { /* ignore */ }
    const secs = Math.max(0, Math.round((Date.parse(w.end) - Date.parse(w.start)) / 1000));
    const cal = w.kcal ?? (w.kilojoule != null ? w.kilojoule / KJ_PER_KCAL : null);
    return { id: w.id, d: dateOf(Date.parse(w.start) / 1000, tz), start: w.start, sport: w.sport_name, secs, dist: w.distance_m ? Math.round(w.distance_m) : null,
      avg_hr: w.avg_hr ? Math.round(w.avg_hr) : null, max_hr: w.max_hr ? Math.round(w.max_hr) : null, kcal: cal ? Math.round(cal) : null,
      elev: null, strain: w.strain, zones: z, name: w.name || null };
  });
  for (const w of work) {
    const row = (days[w.d] ||= {});
    row.train_s = (row.train_s || 0) + (w.secs || 0);
    row.sessions = (row.sessions || 0) + 1;
  }
  return {
    date: today, first_strap_day: firstHr ? dateOf(firstHr, tz) : null, streak: streak(held, today, tz),
    days: Object.keys(days).sort().map((d) => ({ d, ...days[d] })), workouts: work,
  };
}

export { midnight };
