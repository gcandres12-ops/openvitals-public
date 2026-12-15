// Synthetic Apple Health samples for an HLTH-style band: a week of nights with stages, heart
// rate every ~5 minutes (denser in a workout), a 4-hour gap with the band off, nightly SDNN
// except one night, daily resting heart rate, steps, active energy and two workouts.
// Every number is made up (seeded), nothing comes from a real person.
//
//   node test/synth.js [YYYY-MM-DD wake day] [days] > batch.json

import { midnight, offset } from "../src/health/tz.js";

export const TZ = "Europe/Madrid";

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
/** ISO 8601 with the local offset, as a Shortcut writes dates ("2026-12-09T23:05:00+01:00"). */
export function localIso(t, tz = TZ) {
  const off = offset(t, tz), w = new Date((Math.floor(t) + off) * 1000).toISOString().slice(0, 19);
  const sign = off >= 0 ? "+" : "-", a = Math.abs(off);
  return `${w}${sign}${String(Math.floor(a / 3600)).padStart(2, "0")}:${String(Math.floor((a % 3600) / 60)).padStart(2, "0")}`;
}

/** A batch covering `days` nights, the last one waking on `lastDay`; readings up to `until` (epoch s). */
export function makeBatch({ lastDay = "2026-12-10", days = 7, until = null, seed = 11, tz = TZ } = {}) {
  const r = rng(seed);
  const day0 = midnight(lastDay, tz) - (days - 1) * 86400;
  const end = until ?? midnight(lastDay, tz) + 9 * 3600;           // the Shortcut runs at 09:00
  const start = day0 - 30 * 3600;                                    // from the evening before the first night
  const nights = [], sleep = [], hrv = [], rhr = [], hr = [], steps = [], energy = [], workouts = [];
  for (let i = 0; i < days; i++) {
    const m = day0 + i * 86400;                                     // local midnight of the wake day
    const bed = m - 3600 * (1.2 - r() * 0.6), onset = bed + 600 + r() * 900;
    const wake = m + 3600 * (6.6 + r() * 1.0);
    if (wake > end) continue;
    nights.push({ onset, wake });
    sleep.push(`${localIso(bed, tz)}|${localIso(wake + 600, tz)}|In Bed|iPhone`);
    // 90-minute cycles of core, deep, core, REM, with a short wake-up now and then
    let t = onset, c = 0;
    while (t < wake) {
      const seq = c < 2 ? [["Core", 25], ["Deep", 30], ["Core", 15], ["REM", 20]] : [["Core", 40], ["Deep", 10], ["REM", 30], ["Core", 10]];
      for (const [st, mins] of seq) {
        const e = Math.min(wake, t + mins * 60 * (0.8 + r() * 0.4));
        if (e > t) sleep.push(`${localIso(t, tz)}|${localIso(e, tz)}|${st}|HLTH`);
        t = e;
        if (t >= wake) break;
      }
      if (t < wake && r() < 0.5) { const e = Math.min(wake, t + 360 + r() * 300); sleep.push(`${localIso(t, tz)}|${localIso(e, tz)}|Awake|HLTH`); t = e; }
      c++;
    }
    if (i !== days - 3) for (let k = 0; k < 3; k++) {                  // one night without HRV
      const ts = onset + (k + 1) * (wake - onset) / 4;
      hrv.push([localIso(ts, tz), localIso(ts, tz), Math.round(42 + r() * 18), "HLTH"]);
    }
    rhr.push({ start: localIso(m + 8 * 3600, tz), end: localIso(m + 8 * 3600, tz), value: Math.round(55 + r() * 5), source: "HLTH" });
  }
  // the run the day before the last wake, a strength session three days earlier
  const run = [midnight(lastDay, tz) - 6 * 3600, midnight(lastDay, tz) - 6 * 3600 + 45 * 60];
  const gym = [midnight(lastDay, tz) - 3 * 86400 - 5 * 3600, midnight(lastDay, tz) - 3 * 86400 - 5 * 3600 + 50 * 60];
  if (run[1] <= end) workouts.push(`${localIso(run[0], tz)}|${localIso(run[1], tz)}|Running|412|7200|HLTH`);
  if (gym[1] <= end) workouts.push({ start: localIso(gym[0], tz), end: localIso(gym[1], tz), type: "Traditional Strength Training", kcal: 210, source: "HLTH" });
  // the band off for 4 hours one afternoon
  const off = [midnight(lastDay, tz) - 2 * 86400 + 13 * 3600, midnight(lastDay, tz) - 2 * 86400 + 17 * 3600];
  const asleep = (t) => nights.some((n) => n.onset <= t && t < n.wake);
  for (let t = start; t < end;) {
    const inRun = t >= run[0] && t < run[1], inGym = t >= gym[0] && t < gym[1];
    if (!(t >= off[0] && t < off[1])) {
      const v = inRun ? 145 + 20 * Math.sin((t - run[0]) / 500) + r() * 6 : inGym ? 105 + r() * 30
        : asleep(t) ? 54 + r() * 8 : 72 + r() * 18 + (r() < 0.05 ? 25 : 0);
      hr.push({ start: localIso(t, tz), end: localIso(t, tz), value: `${Math.round(v)} count/min`, source: "HLTH" });
    }
    t += inRun || inGym ? 60 : 300 + Math.round((r() - 0.5) * 40);
  }
  for (let t = Math.ceil(start / 3600) * 3600; t + 3600 <= end; t += 3600) {
    const awake = !asleep(t + 1800);
    steps.push(`${localIso(t, tz)}|${localIso(t + 3600, tz)}|${awake ? Math.round(200 + r() * 900) : 0}|iPhone`);
    energy.push(`${localIso(t, tz)}|${localIso(t + 3600, tz)}|${awake ? (10 + r() * 40).toFixed(1) : "0"}|HLTH`);
  }
  return {
    v: 1, tz,
    hr,                                   // objects
    sleep: sleep.join("\n"),              // text lines, as the Shortcut sends them
    hrv,                                  // arrays
    rhr,
    steps: steps.join("\n"),
    active_energy: energy.join("\n"),
    workouts,                             // a text line and an object
  };
}

/** The batch as the Worker takes it (the object workouts folded into the text lines). */
export function batch(opts) {
  const b = makeBatch(opts);
  b.workouts = b.workouts.map((w) => (typeof w === "string" ? w : `${w.start}|${w.end}|${w.type}|${w.kcal}||${w.source}`)).join("\n");
  return b;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(JSON.stringify(batch({ lastDay: process.argv[2] || undefined, days: Number(process.argv[3] || 7) })));
}
