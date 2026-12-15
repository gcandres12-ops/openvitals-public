// Where the inputs are the same, the JavaScript scores must equal the Python ones.
// parity.py runs the Python modules on synthetic strap-style data (1 Hz, cap 1 here) and prints
// inputs and answers; this file recomputes them with health/model.js and compares.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ENERGY_V1, GATES, MODEL, bodyAge, consistency, energy, energyForDay, personalMaxHr, profileAge, recoveryScore, seenMaxHr,
  sleepBaseline, sleepScore, strainDay, usual, workoutStrain, bodyProfile,
} from "../src/health/model.js";
import { training } from "../src/health/snapshots.js";
import { iso, midnight, shift } from "../src/health/tz.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const P = JSON.parse(execFileSync("python3", [here + "parity.py"], { maxBuffer: 64 << 20 }).toString());
const C = P.cases, tz = P.tz;
const hr = P.hr.map(([t, v]) => [t, v, 1]);
const cut = (a, b) => hr.filter(([t]) => t >= a && t < b);
const close = (a, b, eps = 1e-9, what = "") => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const prior = (d) => {
  const lo = shift(d, -30, tz);
  return P.daily_night.filter((r) => r.date < d && r.date >= lo && r.rhr != null).reverse().map((r) => ({ rhr: r.rhr, hrv: r.hrv }));
};
const strainModel = (d) => {
  const [top, src] = personalMaxHr(MODEL.strain, profileAge(P.profile.birth_year, d), seenMaxHr(hr));
  return { ...MODEL.strain, max_hr: top, max_hr_from: src };
};

test("your usual (learn.usual)", () => {
  for (const [d, py] of [[C.strain.date, C.strain.usual], [P.today, C.recovery.usual]]) {
    const u = usual(prior(d));
    for (const k of ["rhr", "hrv", "nights", "source"]) assert.equal(u[k], py[k], k);
    close(u.rhr_spread, py.rhr_spread, 1e-12, "rhr_spread");
    close(u.hrv_spread, py.hrv_spread, 1e-12, "hrv_spread");
  }
});

test("max heart rate and strain for a whole day", () => {
  const S = C.strain, m = strainModel(S.date);
  assert.equal(seenMaxHr(hr), S.seen);
  assert.equal(m.max_hr, S.max_hr);
  assert.equal(m.max_hr_from, S.max_hr_from);
  const js = strainDay(cut(S.a, S.b), S.a, S.b, S.ongoing, S.rest, m, iso);
  assert.deepEqual(js, S.est);
});

test("energy for the day", () => {
  const S = C.strain, [body, missing] = bodyProfile(P.profile);
  const age = Number(S.date.slice(0, 4)) - body.birth_year;
  const e = energy(cut(S.a, S.b), S.a, S.b, S.rest, S.est.inputs.max_hr, body, age, ENERGY_V1);
  for (const k of ["kcal", "resting_kcal", "active_kcal", "recorded_s"]) close(e[k], S.energy[k], 1e-9, k);
  const [kj, inp] = energyForDay(cut(S.a, S.b), body, missing, S.date, S.a, S.b, S.rest, S.est.inputs.max_hr, S.ongoing, ENERGY_V1, GATES.strain_coverage);
  assert.equal(kj, S.energy_kj);
  assert.deepEqual(inp, S.energy_inputs);
});

test("strain of one workout", () => {
  const W = C.workout, m = { ...MODEL.strain, max_hr: W.max_hr };
  assert.deepEqual(workoutStrain(cut(W.a, W.b), W.a, W.b, W.rest, m), W.est);
});

test("sleep need, performance and consistency", () => {
  const S = C.sleep;
  const done = P.nights.filter((n) => n.status === "done");
  const hours = done.filter((n) => n.date < S.date && n.asleep_s > 0).slice(-30).map((n) => n.asleep_s / 3600);
  const [base, from] = sleepBaseline(hours, MODEL.sleep);
  assert.equal(base, S.baseline_h);
  assert.equal(from, S.baseline_from);
  const m = { ...MODEL.sleep, baseline_h: base, baseline_from: from };
  const byDate = new Map(done.map((n) => [n.date, n]));
  const cons = consistency([0, 1, 2, 3].map((i) => byDate.get(shift(S.date, -i, tz))), m);
  close(cons, S.consistency, 1e-12, "consistency");
  const js = sleepScore(byDate.get(S.date), S.prev_strain, S.prev_sleep, m, cons, iso);
  const py = structuredClone(S.est);
  py.row.resp_rate = null;                                   // breathing rate needs beat intervals: not ported
  for (const k of ["coverage", "resp_version", "resp_windows", "resp_windows_tried"]) delete py.inputs[k];
  assert.deepEqual(js, py);
});

test("recovery from the night's resting HR, HRV and sleep", () => {
  const R = C.recovery, u = usual(prior(P.today));
  const night = { resting: R.night.resting, hrv: R.night.rmssd, n_rr: R.night.n_rr, suspect: R.night.suspect, wake: R.wake };
  const js = recoveryScore(night, u, C.sleep.est, MODEL.recovery, iso, GATES.min_rr ?? 200);
  assert.equal(js.value, R.est.value);
  assert.equal(js.ok, R.est.ok);
  assert.deepEqual(js.row, R.est.row);
  assert.equal(js.inputs.basis, R.est.inputs.basis);
});

test("body age", () => {
  const now = P.now, today = P.today, since = shift(today, -14, tz);
  const age = profileAge(P.profile.birth_year, today);
  const [maxHr] = personalMaxHr(MODEL.strain, age, seenMaxHr(hr));
  assert.equal(maxHr, C.bodyage_max_hr);
  const js = bodyAge({
    age, maxHr,
    rhrs: P.daily_night_after.filter((r) => r.date > since && r.date <= today && r.rhr != null).map((r) => r.rhr),
    hrRows: cut(now - 28 * 86400, now),
    nights: P.nights.filter((n) => n.status === "done" && n.date > since && n.date <= today && n.asleep_s > 3 * 3600),
    strengthMin: P.workouts.filter((w) => Date.parse(w.start) / 1000 >= now - 28 * 86400 && /strength|weight|gym|crossfit/i.test(w.sport_name))
      .reduce((t, w) => t + (Date.parse(w.end) - Date.parse(w.start)) / 60000, 0),
    now,
  });
  assert.deepEqual(js, C.bodyage);
});

test("training load (acute:chronic)", () => {
  const { load_method, ...js } = training(P.workouts, P.today);
  assert.equal(load_method, "trimp");
  assert.deepEqual(js, C.training);
});

test("time zone helpers agree with Python's local days", () => {
  assert.equal(shift(P.today, -1, tz), C.strain.date);
  assert.equal(midnight("2026-03-29", tz), Date.parse("2026-03-28T23:00:00Z") / 1000);   // spring forward
  assert.equal(shift("2026-10-25", 1, tz), "2026-10-26");                                // fall back
});
