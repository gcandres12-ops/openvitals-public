// The scoring methods of the Python side (scores.py generic-v1, energy.py, bodyage.py, learn.py,
// training.py, readiness.py), ported as pure functions over plain arrays. Nothing here reads D1:
// score.js loads the data and calls these. Where the inputs are the same, the numbers are the
// same as Python's (test/parity.py checks it). Where an Apple Health tracker gives less, the
// change is marked HK and explained in docs/hlth-phone-site.md.
//
// Heart-rate samples are [ts, hr, cap]: each reading stands for the time back to the previous
// one, at most `cap` seconds. The strap's 1 Hz rows are cap 1 (Python's rule exactly); a
// tracker that writes a reading every few minutes gets cap = HR hold (10 min by default).

export const VERSION = "hk-v1";

// scores.py MODELS["generic-v1"], unchanged (published sources and defaults, nothing fitted to anyone)
export const MODEL = {
  strain: {
    max_hr: null, max_hr_no_age: 180.0, rest_default: 60.0,
    weights: [0.27996, 1.0, 3.82264, 5.87113, 10.08847, 15.32562],
    slope: 0.61956, offset: 4.89692, zone0_share: [0.6074, 0.0327],
  },
  sleep: {
    baseline_h: null, baseline_default_h: 8.0, baseline_min_nights: 14, baseline_range_h: [7.0, 9.0],
    debt_carry: 0.433, blend: null, blend_no_consistency: null, consistency_scale: [1.0, 0.0],
  },
  recovery: {
    with_sleep: [66.0, -2.0, 10.0, 4.0],
    without_sleep: [66.0, -3.0, 10.0],
    // HK: no HRV from the tracker. learn.py's resting-HR-only slope (-8 per spread) around
    // generic-v1's centre (66), plus generic-v1's sleep weight. A default, not a fit.
    no_hrv_with_sleep: [66.0, -8.0, 4.0],
    no_hrv: [66.0, -8.0],
  },
};
export const ENERGY_V1 = { threshold_hrr: 0.35, active_scale: 0.612, rest_factor: 1.0 };
export const GATES = { strain_coverage: 0.85, min_nights: 3, sleep_h: [2.0, 14.0] };
export const KJ_PER_KCAL = 4.184;
const RHR_SPREAD = [2.0, 3.0, 6.0], HRV_SPREAD = [0.10, 0.15, 0.35];
const WINDOW_DAYS = 30;

// ---------------- Python's numbers ----------------
/** Python's round(x, nd): the nearest, ties to even. */
export function pyRound(x, nd = 0) {
  if (x == null || !Number.isFinite(x)) return x;
  // toFixed rounds the exact binary value to nearest (ties away from zero); Python does the same
  // except on an exact tie, which goes to the even digit. Look for a tie in the exact expansion.
  const [ip, fp = ""] = Math.abs(x).toFixed(Math.min(100, nd + 40)).split(".");
  if (/^50*$/.test(fp.slice(nd))) {
    const kept = ip + fp.slice(0, nd);
    if (Number(kept.at(-1)) % 2 === 0) return (x < 0 ? -1 : 1) * Number(`${ip}.${fp.slice(0, nd) || "0"}`);
  }
  return Number(x.toFixed(nd));
}
/** Python's f"{x:.{nd}f}". */
export const pyFixed = (x, nd = 0) => pyRound(x, nd).toFixed(nd);

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b), n = s.length;
  return !n ? null : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
export function spread(xs, floor, def, ceil) {
  if (xs.length < 5) return def;
  const m = median(xs);
  return Math.min(ceil, Math.max(floor, 1.4826 * median(xs.map((x) => Math.abs(x - m)))));
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// ---------------- your usual (learn.usual) ----------------
/** `prior`: your nights before today, newest first, as {rhr, hrv}; only the last 30 days. */
export function usual(prior) {
  const own = prior.filter((r) => r.rhr != null);
  const spreads = { rhr_spread: RHR_SPREAD[1], hrv_spread: HRV_SPREAD[1] };
  if (own.length >= GATES.min_nights) {
    const rhr = own.map((r) => r.rhr), hrv = own.map((r) => r.hrv).filter((x) => x && x > 0);
    if (rhr.length >= 5) spreads.rhr_spread = spread(rhr, ...RHR_SPREAD);
    if (hrv.length >= 5) spreads.hrv_spread = spread(hrv.map(Math.log), ...HRV_SPREAD);
    return { rhr: median(rhr), hrv: median(hrv), nights: own.length, source: "own", then: null, ...spreads };
  }
  return { rhr: null, hrv: null, nights: own.length, source: null, then: null, ...spreads };
}
export const USUAL_WINDOW_DAYS = WINDOW_DAYS;

// ---------------- strain ----------------
export function strainMap(load, m) {
  if (load <= 0) return 0.0;
  return 21 * (Math.atan(m.slope * (Math.log(load) - m.offset)) / Math.PI + 0.5);
}
export const needFromStrain = (s) => 1.7 / (1 + Math.exp((17 - s) / 3.5));

/** scores.heart_zones over rows already cut to [a, b). */
export function heartZones(rows, a, rest, top) {
  const mins = [0, 0, 0, 0, 0, 0];
  let rec = 0, tot = 0, hi = 0, prev = null, run = [], max = null;
  const span = Math.max(1.0, top - rest);
  for (const [ts, hr, cap] of rows) {
    const dt = prev == null ? Math.min(cap, ts - a + 1) : Math.min(ts - prev, cap);
    const dense = cap === 1 || (prev != null && ts - prev <= 2);
    prev = ts;
    const v = (hr - rest) / span;
    const z = v < 0.5 ? 0 : Math.min(5, Math.floor((v - 0.5) * 10) + 1);
    mins[z] += dt / 60;
    rec += dt;
    tot += hr * dt;
    run = hr >= top && dense ? [...run, hr] : [];
    if (run.length >= 10) hi = Math.max(hi, Math.min(...run));
    max = max == null ? hr : Math.max(max, hr);
  }
  return { mins, recorded_s: rec, avg: rec ? tot / rec : null, max, sustained_over_max: hi || null };
}

function zoneLoad(m, z, below) {
  const w = m.weights, [p0, p1] = m.zone0_share;
  const share = Math.min(1.0, Math.max(0.0, p0 + p1 * ((z.avg || 70) - 70)));
  let load = 0;
  for (let i = 1; i < 6; i++) load += w[i] * z.mins[i];
  return load + w[0] * below * share;
}

/** scores.strain for the day window [a, b) (rows cut to it). */
export function strainDay(rows, a, b, ongoing, rest, m, iso) {
  if (b <= a) return null;
  let top = m.max_hr;
  let z = heartZones(rows, a, rest, top);
  if (z.sustained_over_max) { top = z.sustained_over_max; z = heartZones(rows, a, rest, top); }
  const span_min = (b - a) / 60;
  const below = span_min - sum(z.mins.slice(1));
  const load = zoneLoad(m, z, below);
  const cover = z.recorded_s / (b - a);
  const value = pyRound(strainMap(load, m), 1);
  let ok = true, why = null;
  if (ongoing) { ok = false; why = "the day isn't over yet (the Today page shows it as it happens)"; }
  else if (cover < GATES.strain_coverage) { ok = false; why = `heart rate recorded for ${pyFixed(cover * 100)}% of the day (needs ${pyFixed(GATES.strain_coverage * 100)}%)`; }
  const row = { start: iso(a), end: ongoing ? null : iso(b), strain: value, avg_hr: z.avg ? pyRound(z.avg) : null, max_hr: z.max,
    kilojoule: null, zones_min: z.mins.map((x) => pyRound(x, 1)) };
  return { value, ok, why, row, inputs: { rest, max_hr: top, coverage: pyRound(cover, 3), load: pyRound(load, 1), from_workouts_min: 0.0, ongoing,
    ...(m.max_hr_from ? { max_hr_from: m.max_hr_from } : {}) } };
}

/** scores.workout_strain: null when under half of [a, b) has heart rate. */
export function workoutStrain(rows, a, b, rest, m) {
  if (b - a < 60) return null;
  const z = heartZones(rows, a, rest, m.max_hr);
  if (z.recorded_s < 0.5 * (b - a)) return null;
  return { strain: pyRound(strainMap(zoneLoad(m, z, z.mins[0]), m), 1), avg_hr: z.avg ? pyRound(z.avg) : null, max_hr: z.max,
    recorded_min: pyRound(z.recorded_s / 60) };
}

/** Edwards TRIMP (1993): minutes at 50-60 % of max heart rate x1 ... 90-100 % x5. HK: the training
 *  load of a workout without Strava's Relative Effort. null when under half of it has heart rate. */
export function trimp(rows, a, b, maxHr) {
  let prev = null, rec = 0, load = 0;
  for (const [ts, hr, cap] of rows) {
    const dt = prev == null ? Math.min(cap, ts - a + 1) : Math.min(ts - prev, cap);
    prev = ts;
    rec += dt;
    const p = hr / maxHr;
    if (p >= 0.5) load += Math.min(5, Math.floor((p - 0.5) * 10) + 1) * dt / 60;
  }
  return b > a && rec >= 0.5 * (b - a) ? pyRound(load, 1) : null;
}

/** scores.personal_max_hr: (max HR, where it came from). */
export function personalMaxHr(m, age, seen) {
  let base, src;
  if (age) { base = 208 - 0.7 * age; src = `208 - 0.7 x age ${pyFixed(age)} (Tanaka)`; }
  else { base = m.max_hr_no_age; src = "180, Tanaka at 40 (no age in the profile)"; }
  if (seen && seen > base) return [seen, "the highest rate the strap has seen you hold for 10 s"];
  return [pyRound(base, 1), src];
}

/** scores.seen_max_hr over all rows [ts, hr]: the lowest beat of the best 10 s run (readings <= 2 s apart). */
export function seenMaxHr(rows) {
  let run = [], prev = null, best = null;
  for (const [ts, hr] of rows) {
    if (hr > 230 || (prev != null && ts - prev > 2)) run = [];
    if (hr <= 230) {
      run = [...run, hr].slice(-10);
      if (run.length === 10) { const lo = Math.min(...run); best = best == null ? lo : Math.max(best, lo); }
    }
    prev = ts;
  }
  return best;
}

/** scores.profile_age from the birth year. */
export function profileAge(birthYear, today) {
  if (!birthYear) return null;
  const a = Number(today.slice(0, 4)) - Math.trunc(Number(birthYear));
  return a >= 10 && a <= 100 ? a : null;
}

// ---------------- energy (energy.py) ----------------
export const bmr = (sex, w, h, age) => 10 * w + 6.25 * h - 5 * age + (sex === "male" ? 5 : -161);
export function keytel(sex, hr, w, age) {
  const kj = sex === "male" ? -55.0969 + 0.6309 * hr + 0.1988 * w + 0.2017 * age : -20.4022 + 0.4472 * hr - 0.1263 * w + 0.074 * age;
  return kj / KJ_PER_KCAL;
}
export function rateKcalMin(hr, rest, top, body, age, m) {
  const base = bmr(body.sex, body.weight_kg, body.height_cm, age) / 1440;
  const restRate = m.rest_factor * base;
  if (hr == null || top <= rest || (hr - rest) / (top - rest) < m.threshold_hrr) return [restRate, 0.0];
  return [restRate, m.active_scale * Math.max(0.0, keytel(body.sex, hr, body.weight_kg, age) - base)];
}
export function energy(rows, a, b, rest, top, body, age, m) {
  if (b <= a) return { kcal: 0, resting_kcal: 0, active_kcal: 0, recorded_s: 0 };
  const [restRate] = rateKcalMin(null, rest, top, body, age, m);
  let active = 0, rec = 0, prev = null;
  const cache = new Map();
  for (const [ts, hr, cap] of rows) {
    const dt = prev == null ? Math.min(cap, ts - a + 1) : Math.min(ts - prev, cap);
    prev = ts;
    rec += dt;
    if (!cache.has(hr)) cache.set(hr, rateKcalMin(hr, rest, top, body, age, m)[1]);
    active += cache.get(hr) * dt / 60;
  }
  const resting = restRate * (b - a) / 60;
  return { kcal: resting + active, resting_kcal: resting, active_kcal: active, recorded_s: rec };
}

export const BODY_FIELDS = ["sex", "weight_kg", "height_cm", "birth_year"];
const RANGES = { weight_kg: [25, 300], height_cm: [100, 250], birth_year: [1900, 2100] };
/** energy._clean: the stored text of one body value, or throws with a plain message. */
export function cleanBody(key, value) {
  let v = String(value ?? "").trim().toLowerCase();
  if (key === "sex") {
    v = { m: "male", f: "female" }[v] || v;
    if (v !== "male" && v !== "female") throw new Error("sex must be male or female");
    return v;
  }
  if (!RANGES[key]) throw new Error(`unknown key ${key}`);
  const x = Number(v);
  const [lo, hi] = RANGES[key];
  if (!Number.isFinite(x) || x < lo || x > hi) throw new Error(`${key} must be between ${lo} and ${hi}`);
  return key === "birth_year" ? String(Math.trunc(x)) : String(x);
}
/** energy.profile: [body or null, missing keys] from api_profile key/values. */
export function bodyProfile(kv) {
  const body = {}, missing = [];
  for (const k of BODY_FIELDS) {
    try { const v = cleanBody(k, kv[k]); body[k] = k === "sex" ? v : Number(v); } catch { missing.push(k); }
  }
  return [missing.length ? null : body, missing];
}
export const ageOn = (body, date) => Number(date.slice(0, 4)) - body.birth_year;

/** energy.for_day: [kilojoule or null, inputs]. */
export function energyForDay(rows, body, missing, date, a, b, rest, top, ongoing, m, gate) {
  if (!body) return [null, { why: "needs your body data: " + missing.join(", ") }];
  const e = energy(rows, a, b, rest, top, body, ageOn(body, date), m);
  const cover = b > a ? e.recorded_s / (b - a) : 0.0;
  const inputs = { kcal: pyRound(e.kcal), active_kcal: pyRound(e.active_kcal), coverage: pyRound(cover, 3) };
  if (ongoing) return [null, { ...inputs, why: "the day isn't over yet" }];
  if (cover < gate) return [null, { ...inputs, why: `heart rate recorded for ${pyFixed(cover * 100)}% of the day (needs ${pyFixed(gate * 100)}%)` }];
  return [pyRound(e.kcal * KJ_PER_KCAL, 1), inputs];
}

// ---------------- sleep (scores.sleep, generic-v1) ----------------
/** scores.personal_sleep_baseline: `hours` = asleep hours of your last 30 done nights before today. */
export function sleepBaseline(hours, m) {
  const [lo, hi] = GATES.sleep_h;
  const h = hours.filter((x) => lo <= x && x <= hi);
  const need = m.baseline_min_nights;
  if (h.length < need) return [m.baseline_default_h, `default ${m.baseline_default_h} h until ${need} nights (${h.length} so far)`];
  const [a, b] = m.baseline_range_h, med = median(h), v = Math.min(b, Math.max(a, med));
  return [pyRound(v, 2), `your median of ${h.length} nights` + (v === med ? "" : ` (${pyFixed(med, 1)} h, kept within ${a}-${b} h)`)];
}

/** scores.consistency: nights = the last 4 nights ({onset, wake}), this morning's first. */
export function consistency(nights, m) {
  if (nights.length < 4 || !nights.every(Boolean)) return null;
  const end = nights[0].wake, spans = nights.map((n) => [n.onset, n.wake]);
  let same = 0, total = 0;
  for (let k = 0; k < 1440; k += 5) {
    const states = [0, 1, 2, 3].map((d) => spans.some(([s, e]) => s <= end - (d + 1) * 86400 + k * 60 && end - (d + 1) * 86400 + k * 60 < e));
    same += states.every((x) => x === states[0]) ? 1 : 0;
    total += 1;
  }
  const [a, b] = m.consistency_scale;
  return Math.max(0.0, Math.min(100.0, a * 100 * same / total + b));
}

/** scores.sleep for one night {onset, wake, asleep_s, awake_s, wakeups, light_s?, deep_s?, rem_s?}. */
export function sleepScore(n, prevStrain, prevSleep, m, cons, iso, extra = {}) {
  if (!n) return null;
  const inBed = n.wake - n.onset;
  if (inBed <= 0) return null;
  const asleepH = (n.asleep_s || 0) / 3600;
  const debt = prevSleep ? prevSleep.inputs.shortfall_h * m.debt_carry : 0.0;
  const sNeed = needFromStrain(prevStrain != null ? prevStrain : 10.0);
  const need = m.baseline_h + sNeed + debt - 0.0;
  if (need <= 0) return null;
  const hoursPct = Math.min(100.0, 100 * asleepH / need);
  const eff = 100 * (n.asleep_s || 0) / inBed;
  const perf = pyRound(Math.max(0.0, Math.min(100.0, hoursPct)));
  const [lo, hi] = GATES.sleep_h;
  let ok = true, why = null;
  if (!(lo <= asleepH && asleepH <= hi)) { ok = false; why = `${pyFixed(asleepH, 1)} h asleep is outside ${lo}-${hi} h: likely a detection problem`; }
  const ms = (s) => (s == null ? null : Math.trunc(s * 1000));
  const row = { start: iso(n.onset), end: iso(n.wake), sleep_perf: perf, sleep_efficiency: pyRound(eff, 1),
    sleep_consistency: cons != null ? pyRound(cons) : null, resp_rate: null,
    total_in_bed_ms: Math.trunc(inBed * 1000), total_awake_ms: Math.trunc((n.awake_s || 0) * 1000),
    total_light_ms: ms(n.light_s), total_sws_ms: ms(n.deep_s), total_rem_ms: ms(n.rem_s),
    disturbances: n.wakeups, need_ms: Math.trunc(need * 3600e3) };
  return { value: perf, ok, why, row, inputs: { asleep_h: pyRound(asleepH, 2), need_h: pyRound(need, 2), need_strain_h: pyRound(sNeed, 2),
    debt_h: pyRound(debt, 2), shortfall_h: pyRound(Math.max(0.0, need - asleepH), 2), prev_strain: prevStrain, basis: "hours vs need",
    ...(m.baseline_from ? { baseline_h: m.baseline_h, baseline_from: m.baseline_from } : {}), ...extra } };
}

// ---------------- recovery (scores.recovery, generic-v1) ----------------
/** night: {resting, hrv, suspect, wake, n_rr?}; hrv may be null (HK: then resting HR and sleep only). */
export function recoveryScore(night, u, sleepEst, m, iso, minRr = null) {
  if (!night || night.resting == null) return null;
  let ok = true, why = null;
  if (night.suspect) { ok = false; why = "the night's resting heart rate is outside what a heart does: a bad reading"; }
  else if (u.source !== "own") { ok = false; why = `learning your usual: ${u.nights} of ${GATES.min_nights} nights`; }
  else if (minRr != null && (!night.hrv || (night.n_rr || 0) < minRr)) { ok = false; why = `only ${night.n_rr || 0} clean beat pairs overnight (needs ${minRr})`; }
  let value = null, basis = null;
  const sleepOk = sleepEst && sleepEst.ok;
  if (u.rhr && night.hrv && night.hrv > 0 && u.hrv && u.hrv > 0) {
    const zr = (night.resting - u.rhr) / u.rhr_spread, zh = Math.log(night.hrv / u.hrv) / u.hrv_spread;
    if (sleepOk) { const [a, b, w, s] = m.with_sleep; value = a + b * zr + w * zh + s * (sleepEst.value - 80) / 10; basis = "hrv+rhr+sleep"; }
    else { const [a, b, w] = m.without_sleep; value = a + b * zr + w * zh; basis = "hrv+rhr"; }
  } else if (u.rhr && minRr == null) {                    // HK: no HRV
    const zr = (night.resting - u.rhr) / u.rhr_spread;
    if (sleepOk) { const [a, b, s] = m.no_hrv_with_sleep; value = a + b * zr + s * (sleepEst.value - 80) / 10; basis = "rhr+sleep"; }
    else { const [a, b] = m.no_hrv; value = a + b * zr; basis = "rhr"; }
  }
  if (value != null) value = pyRound(Math.min(99.0, Math.max(1.0, value)));
  else if (ok) { ok = false; why = "no baseline to compare with"; }
  const row = { created_at: iso(night.wake), recovery_score: value, hrv_rmssd_ms: night.hrv ? pyRound(night.hrv, 1) : null,
    resting_hr: pyRound(night.resting, 1), spo2: null, skin_temp_c: null };
  return { value, ok: ok && value != null, why, row, inputs: { basis, n_rr: night.n_rr ?? null, usual_rhr: u.rhr, usual_hrv: u.hrv, usual_source: u.source,
    ...(night.from ? { night_from: night.from } : {}) } };
}

// ---------------- body age (bodyage.py) ----------------
const YEARS_PER_LN_HR = 8 / Math.log(2), BA_CAP = 4.5, BA_WINDOW = 28;
const interp = (x, pts) => {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    if (x <= x1) return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
  }
  return pts.at(-1)[1];
};
export const baYears = (hr) => Math.max(-BA_CAP, Math.min(BA_CAP, YEARS_PER_LN_HR * Math.log(hr)));
export const hrRhr = (rhr) => 1.09 ** ((Math.max(45.0, rhr) - 70.0) / 10.0);
export const hrActivity = (mins) => interp(mins, [[0, 1.0], [75, 0.8], [150, 0.69], [300, 0.63], [450, 0.61]]) / 0.69;
export const hrSleep = (h) => (h < 6.5 ? interp(h, [[5.5, 1.12], [6.5, 1.0]]) : h > 8.5 ? interp(h, [[8.5, 1.0], [9.5, 1.3]]) : 1.0);
export const hrRegularity = (sd) => interp(sd, [[30, 0.9], [60, 1.0], [120, 1.25]]);
export const hrStrength = (m) => interp(m, [[0, 1.0], [30, 0.83]]);

/** bodyage._activity over rows [ts, hr, cap] of the last 28 days. */
export function activity(rows, maxHr) {
  let mod = 0, vig = 0, prev = null;
  const days = new Set();
  for (const r of rows) {
    if (prev) {
      const step = Math.min(r[0] - prev[0], prev[2]);
      if (prev[1] >= 0.77 * maxHr) vig += step;
      else if (prev[1] >= 0.64 * maxHr) mod += step;
    }
    days.add(Math.floor(r[0] / 86400));
    prev = r;
  }
  return [(mod + 2 * vig) / 60 / (BA_WINDOW / 7), mod / 60, vig / 60, days.size];
}

const fmtHm = (h) => { const m = pyRound(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };

/** bodyage.compute. rhrs: night resting HRs of the last 14 days; nights: done nights of the last
 *  14 days with > 3 h asleep, oldest first; strengthMin: minutes of strength workouts in 28 days. */
export function bodyAge({ age, maxHr, rhrs, hrRows, nights, strengthMin, now }) {
  if (!age) return { ready: false, why: "Add your year of birth in your body data to get a body age." };
  const f = [];
  const add = (key, name, ok, hr = null, value = null, sub = null, learning = null) =>
    f.push({ key, name, ok, years: ok ? pyRound(baYears(hr), 1) : null, value, sub, learning: ok ? null : learning });
  if (rhrs.length >= 3) {
    const rhr = median(rhrs);
    add("rhr", "Resting heart rate", true, hrRhr(rhr), `${pyFixed(rhr)} bpm`, `median of ${rhrs.length} nights · typical adult 70`);
  } else add("rhr", "Resting heart rate", false, null, null, null, `${rhrs.length} of 3 nights`);
  const [week, mod, vig] = activity(hrRows, maxHr);
  add("activity", "Activity", true, hrActivity(week), `${pyFixed(week)} min/week`,
    `moderate ${pyFixed(mod / (BA_WINDOW / 7))} + vigorous ${pyFixed(vig / (BA_WINDOW / 7))} (counts double) · guideline 150`);
  if (nights.length >= 5) {
    const hrs = sum(nights.map((n) => n.asleep_s)) / nights.length / 3600;
    add("sleep", "Sleep", true, hrSleep(hrs), `${fmtHm(hrs)} a night`, `average of ${nights.length} nights · 6 h 30–8 h 30 asleep is ideal`);
  } else add("sleep", "Sleep", false, null, null, null, `${nights.length} of 5 nights`);
  if (nights.length >= 7) {
    const mids = nights.map((n) => ((((n.onset + n.wake) / 2) % 86400) / 86400) * 2 * Math.PI);
    const sx = sum(mids.map(Math.cos)) / mids.length, sy = sum(mids.map(Math.sin)) / mids.length;
    const r = Math.min(0.999999, Math.hypot(sx, sy));
    const sd = Math.sqrt(-2 * Math.log(r)) / (2 * Math.PI) * 1440;
    add("regularity", "Sleep regularity", true, hrRegularity(sd), `±${pyFixed(sd)} min`, "how much your mid-sleep time moves · typical adult ±60");
  } else add("regularity", "Sleep regularity", false, null, null, null, `${nights.length} of 7 nights`);
  const sw = strengthMin / (BA_WINDOW / 7);
  add("strength", "Strength training", true, hrStrength(sw), `${pyFixed(sw)} min/week`, "gym sessions you log · 30+ min a week counts fully");
  const ready = f.filter((x) => x.ok);
  if (ready.length < 3 || !ready.some((x) => x.key === "rhr")) return { ready: false, age, factors: f, why: "Learning: needs 3 nights of resting heart rate first." };
  const delta = pyRound(sum(ready.map((x) => x.years)), 1);
  return { ready: true, age, body_age: pyRound(age + delta, 1), delta, factors: f, learning: f.filter((x) => !x.ok).map((x) => x.name), computed_at: now };
}
export const STRENGTH_RE = /strength|weight|gym|crossfit/i;
