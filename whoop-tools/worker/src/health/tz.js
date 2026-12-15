// Local calendar days in one time zone (IANA name, e.g. "Europe/Madrid"), the Worker being in UTC.
// The same calls the Python side makes with time.localtime / time.mktime.

const FMT = new Map();
function parts(t, tz) {
  let f = FMT.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    FMT.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(t * 1000))) if (p.type !== "literal") o[p.type] = Number(p.value);
  return o;
}

/** Seconds to add to UTC to get local wall time at instant t. */
export function offset(t, tz) {
  const p = parts(t, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - Math.floor(t);
}

/** YYYY-MM-DD of instant t (epoch seconds) in tz. */
export function dateOf(t, tz) {
  const p = parts(t, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Hours since local midnight at instant t. */
export function hourOf(t, tz) {
  const p = parts(t, tz);
  return p.hour + p.minute / 60 + p.second / 3600;
}

/** Epoch seconds of local midnight starting `date` (YYYY-MM-DD) in tz. */
export function midnight(date, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d) / 1000;
  let t = wall - offset(wall, tz);
  t = wall - offset(t, tz);          // a second pass settles a DST change near midnight
  return t;
}

/** `date` moved by `days` (noon, so DST changes can't skip a day). */
export function shift(date, days, tz) {
  return dateOf(midnight(date, tz) + days * 86400 + 43200, tz);
}

/** ISO-8601 UTC, the way the Python side writes it. */
export function iso(t) {
  return t ? new Date(Math.floor(t) * 1000).toISOString().replace(/\.\d{3}Z$/, ".000Z") : null;
}
