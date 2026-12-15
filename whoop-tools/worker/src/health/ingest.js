// POST /api/ingest: Apple Health samples from an iOS Shortcut, stored idempotently in D1.
//
// Body (JSON). Every key is optional; each holds either an array or newline-separated text lines,
// because a Shortcut builds text far more easily than JSON arrays:
//   {
//     "v": 1,
//     "hr":            [{"start": ISO, "end": ISO, "value": 72, "source": "HLTH"}, ...]   bpm
//     "sleep":         "2026-12-14T23:10:00+01:00|2026-12-15T00:40:00+01:00|Core|HLTH\n..."   value = stage
//     "hrv":           ...  ms (SDNN)          "rhr":   ... bpm (Health's resting heart rate)
//     "steps":         ...  count              "active_energy": ... kcal
//     "workouts":      "start|end|type|kcal|distance_m|source" lines, or objects with those keys
//   }
// A line is start|end|value[|source] (tab or ; also work). An array item can be an object
// {start, end, value, source} or an array [start, end, value, source].
// Re-sending the same samples changes nothing: every table's primary key is the sample itself.

const KINDS = { hr: [25, 250], hrv: [1, 500], rhr: [25, 150], steps: [0, 100000], active_energy: [0, 10000] };
const MAX_SAMPLES = 60000;
const MAX_SPAN_S = 24 * 3600;

export const SCHEMA = [
  // every Health sample except heart rate (which goes to ble_hr, the table the app's heart views read)
  "CREATE TABLE IF NOT EXISTS hk_sample (kind TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, label TEXT NOT NULL DEFAULT '', value REAL, src TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, start, end, label, src))",
  "CREATE TABLE IF NOT EXISTS hk_workout (start REAL NOT NULL, end REAL NOT NULL, type TEXT NOT NULL, kcal REAL, distance_m REAL, src TEXT NOT NULL DEFAULT '', PRIMARY KEY (start, type, src))",
  "CREATE TABLE IF NOT EXISTS hk_ingest (ts REAL PRIMARY KEY, counts TEXT)",
  "CREATE TABLE IF NOT EXISTS ble_hr (ts REAL PRIMARY KEY, hr INTEGER, rr_ms TEXT)",
];

/** Epoch seconds from an ISO string (Shortcuts' "ISO 8601" format), epoch s/ms, or null. */
export function parseTime(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v > 1e12 ? v / 1000 : v;
  let s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return n > 1e12 ? n / 1000 : n; }
  // "2026-12-14 23:05:00 +0100" -> "2026-12-14T23:05:00+01:00"
  s = s.replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(:\d{2}(\.\d+)?)?)\s*/, "$1T$2").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const t = Date.parse(s);
  return Number.isFinite(t) ? t / 1000 : null;
}

/** A number from 72, "72", "72 count/min", "72,5". */
export function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v == null) return null;
  const m = /-?\d+(?:[.,]\d+)?/.exec(String(v));
  return m ? Number(m[0].replace(",", ".")) : null;
}

/** Sleep Analysis value -> inbed | asleep | core | deep | rem | awake (HealthKit's category values too). */
export function sleepStage(v) {
  const n = typeof v === "number" ? v : /^\s*\d\s*$/.test(String(v ?? "")) ? Number(v) : null;
  if (n != null) return ["inbed", "asleep", "awake", "core", "deep", "rem"][n] ?? null;
  const s = String(v ?? "").toLowerCase();
  if (/deep/.test(s)) return "deep";
  if (/\brem\b/.test(s)) return "rem";
  if (/core|light/.test(s)) return "core";
  if (/awake|wake/.test(s)) return "awake";
  if (/in ?bed/.test(s)) return "inbed";
  if (/asleep|sleep|unspecified/.test(s)) return "asleep";
  return null;
}

function rows(x) {
  if (x == null) return [];
  if (typeof x === "string") return x.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/\s*[|\t;]\s*/));
  if (Array.isArray(x)) return x;
  return [];
}
const field = (r, i, ...keys) => (Array.isArray(r) ? r[i] : keys.map((k) => r?.[k]).find((v) => v != null));

/** The body normalised to {hr, samples, workouts, dropped}. Throws on a body that isn't usable at all. */
export function normalise(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected a JSON object");
  const out = { hr: new Map(), samples: [], workouts: [], dropped: 0 };
  let n = 0;
  const count = () => { if (++n > MAX_SAMPLES) throw new Error(`more than ${MAX_SAMPLES} samples in one batch: send fewer days`); };
  for (const kind of ["hr", "hrv", "rhr", "steps", "active_energy", "sleep"]) {
    for (const r of rows(body[kind])) {
      count();
      const start = parseTime(field(r, 0, "start", "startDate", "date"));
      const end = parseTime(field(r, 1, "end", "endDate")) ?? start;
      const raw = field(r, 2, "value", "qty", "stage");
      const src = String(field(r, 3, "source", "src") ?? "").slice(0, 80);
      if (start == null || end < start || end - start > MAX_SPAN_S) { out.dropped++; continue; }
      if (kind === "sleep") {
        const stage = sleepStage(raw);
        if (!stage || end <= start) { out.dropped++; continue; }
        out.samples.push({ kind, start, end, label: stage, value: null, src });
        continue;
      }
      const v = parseNum(raw);
      const [lo, hi] = KINDS[kind];
      if (v == null || v < lo || v > hi) { out.dropped++; continue; }
      if (kind === "hr") out.hr.set(Math.round(start), Math.round(v));      // one reading per second
      else out.samples.push({ kind, start, end, label: "", value: v, src });
    }
  }
  for (const r of rows(body.workouts)) {
    count();
    const start = parseTime(field(r, 0, "start", "startDate"));
    const end = parseTime(field(r, 1, "end", "endDate"));
    const type = String(field(r, 2, "type", "activity", "name") ?? "").trim().slice(0, 60) || "Workout";
    if (start == null || end == null || end <= start || end - start > MAX_SPAN_S) { out.dropped++; continue; }
    const kcal = parseNum(field(r, 3, "kcal", "energy", "calories"));
    const dist = parseNum(field(r, 4, "distance_m", "distance"));
    out.workouts.push({ start, end, type, kcal: kcal != null && kcal >= 0 && kcal < 20000 ? kcal : null,
      distance_m: dist != null && dist >= 0 && dist < 1e6 ? dist : null, src: String(field(r, 5, "source", "src") ?? "").slice(0, 80) });
  }
  return out;
}

// D1 binds at most 100 values per statement.
function inserts(DB, sql, cols, list) {
  const per = Math.floor(100 / cols);
  const out = [];
  for (let i = 0; i < list.length; i += per) {
    const part = list.slice(i, i + per);
    out.push(DB.prepare(`${sql} VALUES ${part.map(() => `(${Array(cols).fill("?").join(",")})`).join(",")}`).bind(...part.flat()));
  }
  return out;
}

export async function ensureSchema(DB) {
  await DB.batch(SCHEMA.map((q) => DB.prepare(q)));
}

/** Store a normalised batch. Returns counts and the time span it covers. */
export async function store(DB, n, now = Date.now() / 1000) {
  await ensureSchema(DB);
  const hr = [...n.hr.entries()];
  const stmts = [
    ...inserts(DB, "INSERT OR REPLACE INTO ble_hr (ts, hr, rr_ms)", 3, hr.map(([ts, v]) => [ts, v, null])),
    ...inserts(DB, "INSERT OR REPLACE INTO hk_sample (kind, start, end, label, value, src)", 6, n.samples.map((s) => [s.kind, s.start, s.end, s.label, s.value, s.src])),
    ...inserts(DB, "INSERT OR REPLACE INTO hk_workout (start, end, type, kcal, distance_m, src)", 6, n.workouts.map((w) => [w.start, w.end, w.type, w.kcal, w.distance_m, w.src])),
  ];
  for (let i = 0; i < stmts.length; i += 200) await DB.batch(stmts.slice(i, i + 200));
  const counts = { hr: hr.length, workouts: n.workouts.length, dropped: n.dropped };
  for (const s of n.samples) counts[s.kind] = (counts[s.kind] || 0) + 1;
  let from = Infinity, to = -Infinity;
  for (const [t] of hr) { from = Math.min(from, t); to = Math.max(to, t); }
  for (const s of [...n.samples, ...n.workouts]) { from = Math.min(from, s.start); to = Math.max(to, s.end); }
  const span = to >= from ? { from, to } : null;
  await DB.prepare("INSERT OR REPLACE INTO hk_ingest (ts, counts) VALUES (?, ?)").bind(now, JSON.stringify(counts)).run();
  return { counts, span };
}
