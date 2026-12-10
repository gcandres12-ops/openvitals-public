/* Insights: Overview (year heatmap, this week vs last), Workouts, Analytics, Profile.
   Reads /api/insights once (days + workouts) and slices it by range here, so changing a range
   or a custom date needs no new request. Missing days stay empty: nothing is filled in. */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const root = document.documentElement;
  const tok = (n) => getComputedStyle(root).getPropertyValue(n).trim();
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmt = (v, d = 0) => (v == null || Number.isNaN(v) ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const DAY = 86400000;
  const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const at = (s) => new Date(s + "T12:00");
  const addDays = (s, n) => ymd(+at(s) + n * DAY);
  const dShort = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
  const dYear = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
  const dMonth = new Intl.DateTimeFormat(undefined, { month: "short" });
  const dLong = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
  const hm = (s) => { if (!s) return "0 m"; const m = Math.round(s / 60); return m < 60 ? `${m} m` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`; };
  const km = (m) => (m ? fmt(m / 1000, m < 10000 ? 1 : 0) : "—");
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const sum = (a) => a.reduce((x, y) => x + (y || 0), 0);
  const SPORT = { Run: "Run", TrailRun: "Trail run", VirtualRun: "Treadmill", Ride: "Ride", VirtualRide: "Indoor ride", Walk: "Walk", Hike: "Hike", Swim: "Swim", WeightTraining: "Strength" };
  const sportName = (s) => SPORT[s] || String(s || "Workout").replace(/([a-z])([A-Z])/g, "$1 $2");
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  let D = null, byDay = new Map(), loaded = false, lastPanel = null;
  const st = { heat: null, wRange: "30", wSport: "all", aRange: "30", aFrom: null, aTo: null, pRange: "all" };
  const charts = {};

  /* ───────── small builders ───────── */
  const seg = (name, opts, cur, label) => `<fieldset class="seg ins__seg"><legend class="sr-only">${label}</legend>${opts.map(([v, t]) =>
    `<input type="radio" name="${name}" id="${name}-${v}" value="${v}"${String(v) === String(cur) ? " checked" : ""}><label for="${name}-${v}">${t}</label>`).join("")}</fieldset>`;
  const tile = (label, value, unit = "", sub = "") =>
    `<div class="tile"><dt>${label}</dt><dd><span class="tile__num">${value}</span>${unit && value !== "—" ? `<small>${unit}</small>` : ""}</dd>${sub ? `<p class="tile__sub">${sub}</p>` : ""}</div>`;
  const card = (title, body, extra = "", cls = "") =>
    `<article class="card ins__card ${cls}"><header class="card__head"><h2 class="card__title">${title}</h2>${extra}</header>${body}</article>`;
  const empty = (t) => `<p class="ins__empty">${t}</p>`;

  /* ───────── data helpers ───────── */
  const days = (from, to) => D.days.filter((d) => d.d >= from && d.d <= to);
  const works = (from, to, sport = "all") => D.workouts.filter((w) => w.d && w.d >= from && w.d <= to && (sport === "all" || group(w.sport) === sport));
  const group = (s) => (/Run$/.test(s) || s === "Run" ? "Run" : /Ride$/.test(s) ? "Ride" : "Other");
  const vals = (rows, k) => rows.map((r) => r[k]).filter((v) => v != null);
  const firstDay = () => [D.days[0]?.d, D.workouts.find((w) => w.d)?.d].filter(Boolean).sort()[0] || D.date;
  const mondayOf = (s) => addDays(s, -((at(s).getDay() + 6) % 7));
  function range(key) {
    const to = D.date;
    if (key === "all") return [firstDay(), to];
    if (key === "week") return [mondayOf(to), to];             // weeks start on Monday
    return [addDays(to, -(+key - 1)), to];
  }
  const recZone = (v) => (v >= 67 ? "good" : v >= 34 ? "fair" : "low");

  /* ───────── Overview ───────── */
  const HEAT = {
    recovery: { label: "Recovery", key: "recovery", level: (v) => recZone(v), key4: [["low", "0–33%"], ["fair", "34–66%"], ["good", "67–100%"]], text: (v) => `${fmt(v)}% recovery` },
    strain: { label: "Strain", key: "strain", level: (v) => (v < 8 ? 1 : v < 12 ? 2 : v < 16 ? 3 : 4), key4: [[1, "< 8"], [2, "8–12"], [3, "12–16"], [4, "16+"]], text: (v) => `${fmt(v, 1)} strain` },
    sleep: { label: "Sleep", key: "sleep", level: (v) => (v < 50 ? 1 : v < 70 ? 2 : v < 85 ? 3 : 4), key4: [[1, "< 50%"], [2, "50–70%"], [3, "70–85%"], [4, "85%+"]], text: (v) => `${fmt(v)}% sleep` },
    training: { label: "Training", key: "train_s", level: (v) => (v < 1800 ? 1 : v < 3600 ? 2 : v < 5400 ? 3 : 4), key4: [[1, "< 30 m"], [2, "30–60 m"], [3, "1–1.5 h"], [4, "1.5 h+"]], text: (v) => `${hm(v)} training` },
  };
  function heatmap(metric) {
    const M = HEAT[metric];
    const end = at(D.date);
    const start = new Date(+end - 52 * 7 * DAY);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));            // back to Monday
    const cols = [], months = [];
    let lastMonth = -1;
    for (let w = 0, t = +start; t <= +end; w++) {
      const col = [];
      for (let i = 0; i < 7; i++, t += DAY) {
        const k = ymd(t);
        if (t > +end) { col.push(`<i class="hm__cell" data-out></i>`); continue; }
        const v = byDay.get(k)?.[M.key];
        const d = new Date(t);
        if (i === 0 && d.getMonth() !== lastMonth) { months.push(`<span style="grid-column:${w + 1}">${dMonth.format(d)}</span>`); lastMonth = d.getMonth(); }
        const tip = `${dLong.format(d)}: ${v == null ? "no data" : M.text(v)}`;
        col.push(`<i class="hm__cell" data-m="${metric}"${v == null ? "" : ` data-l="${M.level(v)}"`} title="${esc(tip)}"></i>`);
      }
      cols.push(`<span class="hm__col">${col.join("")}</span>`);
    }
    const n = D.days.filter((d) => d[M.key] != null && d.d > ymd(+start)).length;
    return `<div class="hm" role="img" aria-label="${M.label} for each day of the last year: ${n} days with data">
        <div class="hm__scroll"><div class="hm__grid" style="--weeks:${cols.length}">
          <div class="hm__months" aria-hidden="true">${months.join("")}</div>
          <div class="hm__days" aria-hidden="true"><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span><span></span></div>
          <div class="hm__cols">${cols.join("")}</div>
        </div></div>
        <p class="hm__key"><span>${n} ${n === 1 ? "day" : "days"} with ${M.label.toLowerCase()}</span><span class="hm__legend">${M.key4.map(([l, t]) => `<span><i class="hm__cell" data-m="${metric}" data-l="${l}"></i>${t}</span>`).join("")}</span></p>
      </div>`;
  }
  function weekCompare() {
    const thisMon = mondayOf(D.date), lastMon = addDays(thisMon, -7);
    const A = days(thisMon, D.date), B = days(lastMon, addDays(thisMon, -1));
    const wa = works(thisMon, D.date), wb = works(lastMon, addDays(thisMon, -1));
    const row = (label, a, b, f, unit, better = 1) => {
      const d = a != null && b != null ? a - b : null;
      const dir = d == null || Math.abs(d) < 1e-9 ? "flat" : (d > 0) === (better > 0) ? "up" : "down";
      const delta = d == null ? "no data to compare" : `${d > 0 ? "+" : d < 0 ? "−" : "±"}${f(Math.abs(d))}${unit} vs last week`;
      return `<div class="tile ins__cmp" data-dir="${better ? dir : "flat"}"><dt>${label}</dt><dd><span class="tile__num">${a == null ? "—" : f(a)}</span>${a == null || !unit.trim() ? "" : `<small>${unit.trim()}</small>`}</dd><p class="tile__sub">${delta}</p></div>`;
    };
    return `<dl class="tiles ins__tiles">
      ${row("Avg strain", avg(vals(A, "strain")), avg(vals(B, "strain")), (v) => fmt(v, 1), "", 0)}
      ${row("Avg recovery", avg(vals(A, "recovery")), avg(vals(B, "recovery")), (v) => fmt(v), "%", 1)}
      ${row("Avg sleep", avg(vals(A, "sleep")), avg(vals(B, "sleep")), (v) => fmt(v), "%", 1)}
      ${row("Training", sum(wa.map((w) => w.secs)) / 3600, sum(wb.map((w) => w.secs)) / 3600, (v) => fmt(v, 1), " h", 0)}
      ${row("Sessions", wa.length, wb.length, (v) => fmt(v), "", 0)}
      ${row("Distance", sum(wa.map((w) => w.dist)) / 1000, sum(wb.map((w) => w.dist)) / 1000, (v) => fmt(v, 1), " km", 0)}
    </dl>`;
  }
  function overview() {
    if (!st.heat) st.heat = D.days.some((d) => d.recovery != null) ? "recovery" : "training";
    const latest = [...D.workouts].reverse().slice(0, 4);
    return card("Last 12 months", heatmap(st.heat), seg("heat", Object.entries(HEAT).map(([k, v]) => [k, v.label]), st.heat, "Heatmap metric"), "ins__card--wide")
      + `<div class="ins__grid">`
      + card("This week vs last", weekCompare(), `<span class="ins__note">Monday to today</span>`)
      + card("Latest workouts", latest.length ? `<ul class="ins__list">${latest.map(workoutRow).join("")}</ul>` : empty("No workouts yet."), `<a class="home__more" href="#insights/workouts">All workouts</a>`)
      + `</div>`;
  }

  /* ───────── Workouts ───────── */
  function workoutRow(w) {
    const bits = [hm(w.secs), w.dist ? `${km(w.dist)} km` : null, w.avg_hr ? `${w.avg_hr} bpm` : null].filter(Boolean).join(" · ");
    return `<li class="ins__row"><span class="ins__sport" data-g="${group(w.sport)}">${esc(sportName(w.sport))}</span>
      <span class="ins__what"><b>${esc(w.name || sportName(w.sport))}</b><small>${w.d ? dLong.format(at(w.d)) : ""}</small></span>
      <span class="ins__val">${bits}</span></li>`;
  }
  function zonesCard(list) {
    const z = [0, 0, 0, 0, 0];
    list.forEach((w) => w.zones && w.zones.forEach((s, i) => { z[i] += s; }));
    const tot = sum(z);
    if (!tot) return empty("No heart-rate zones in this range.");
    const names = ["Zone 1 · easy", "Zone 2 · aerobic", "Zone 3 · tempo", "Zone 4 · threshold", "Zone 5 · max"];
    return `<ul class="ins__zones">${z.map((s, i) => `<li><span class="ins__zname">${names[i]}</span>
      <span class="ins__zbar"><span class="zo-seg-${i + 1}" style="width:${(s / Math.max(...z) * 100).toFixed(1)}%"></span></span>
      <span class="ins__zval">${hm(s)}<small>${fmt(s / tot * 100)}%</small></span></li>`).join("")}</ul>
      <p class="ins__fine">${list.filter((w) => w.zones).length} of ${list.length} workouts had heart rate.</p>`;
  }
  function records(list) {
    const top = (k, f) => { const w = list.filter((x) => x[k]).sort((a, b) => b[k] - a[k])[0]; return w ? { w, v: f(w[k]) } : null; };
    const runs = list.filter((w) => group(w.sport) === "Run"), rides = list.filter((w) => group(w.sport) === "Ride");
    const pick = (l, k, f) => { const w = l.filter((x) => x[k]).sort((a, b) => b[k] - a[k])[0]; return w ? { w, v: f(w[k]) } : null; };
    const items = [
      ["Longest run", pick(runs, "dist", (v) => `${km(v)} km`)],
      ["Longest ride", pick(rides, "dist", (v) => `${km(v)} km`)],
      ["Longest session", top("secs", hm)],
      ["Highest heart rate", top("max_hr", (v) => `${v} bpm`)],
      ["Most climbing", top("elev", (v) => `${fmt(v)} m`)],
      ["Most calories", top("kcal", (v) => `${fmt(v)} kcal`)],
    ].filter(([, r]) => r);
    if (!items.length) return empty("No workouts in this range.");
    return `<ul class="ins__recs">${items.map(([l, r]) => `<li><span class="tile__label">${l}</span><b class="tile__num">${r.v}</b><small>${esc(r.w.name || sportName(r.w.sport))} · ${dYear.format(at(r.w.d))}</small></li>`).join("")}</ul>`;
  }
  function workouts() {
    const [from, to] = range(st.wRange);
    const sports = ["Run", "Ride", "Other"].filter((g) => D.workouts.some((w) => group(w.sport) === g));
    const list = works(from, to, st.wSport);
    const head = `<div class="ins__controls">${seg("wr", [["week", "This week"], ["30", "30D"], ["90", "90D"], ["all", "All"]], st.wRange, "Time range")}
      ${seg("ws", [["all", "All"], ...sports.map((s) => [s, s === "Run" ? "Runs" : s === "Ride" ? "Rides" : "Other"])], st.wSport, "Sport")}</div>`;
    const kcal = list.filter((w) => w.kcal);
    const hrs = vals(list, "avg_hr");
    const totals = `<dl class="tiles ins__tiles ins__tiles--4">
      ${tile("Total time", hm(sum(list.map((w) => w.secs))))}
      ${tile("Sessions", fmt(list.length), "", list.length && st.wRange !== "week" ? `${fmt(list.length / Math.max(1, (at(to) - at(from)) / DAY / 7 + 1 / 7), 1)} a week` : "")}
      ${tile("Distance", fmt(sum(list.map((w) => w.dist)) / 1000, 0), "km")}
      ${tile("Calories", kcal.length ? fmt(sum(kcal.map((w) => w.kcal))) : "—", "kcal", kcal.length < list.length ? `${kcal.length} of ${list.length} workouts report it` : "")}
      ${tile("Avg heart rate", hrs.length ? fmt(avg(hrs)) : "—", "bpm")}
      ${tile("Climbing", fmt(sum(list.map((w) => w.elev))), "m")}
    </dl>`;
    const rows = [...list].reverse();
    return head + card(`${dYear.format(at(from))} – ${dYear.format(at(to))}`, totals, "", "ins__card--wide")
      + `<div class="ins__grid">` + card("Heart-rate zones", zonesCard(list)) + card("Records in this range", records(list)) + `</div>`
      + card(`Workouts · ${list.length}`, rows.length ? `<ul class="ins__list">${rows.slice(0, 60).map(workoutRow).join("")}</ul>${rows.length > 60 ? `<p class="ins__fine">Showing the latest 60.</p>` : ""}` : empty("No workouts in this range."), "", "ins__card--wide");
  }

  /* ───────── Analytics ───────── */
  function analyticsRange() {
    if (st.aRange === "custom" && st.aFrom && st.aTo) return st.aFrom <= st.aTo ? [st.aFrom, st.aTo] : [st.aTo, st.aFrom];
    return range(st.aRange === "custom" ? "30" : st.aRange);
  }
  function analytics() {
    const [from, to] = analyticsRange();
    const rows = days(from, to), list = works(from, to);
    const head = `<div class="ins__controls">${seg("ar", [["week", "This week"], ["30", "1M"], ["90", "3M"], ["365", "1Y"], ["custom", "Custom"]], st.aRange, "Time range")}
      <span class="ins__dates"${st.aRange === "custom" ? "" : " hidden"}><label>From <input type="date" id="ins-from" value="${from}" max="${D.date}"></label><label>To <input type="date" id="ins-to" value="${to}" max="${D.date}"></label></span></div>`;
    const n = (k) => vals(rows, k).length;
    const sub = (k) => `${n(k)} ${n(k) === 1 ? "day" : "days"}`;
    const tiles = `<dl class="tiles ins__tiles ins__tiles--4">
      ${tile("Avg strain", fmt(avg(vals(rows, "strain")), 1), "", sub("strain"))}
      ${tile("Avg recovery", fmt(avg(vals(rows, "recovery"))), "%", sub("recovery"))}
      ${tile("Avg sleep", fmt(avg(vals(rows, "sleep"))), "%", sub("sleep"))}
      ${tile("Avg HRV", fmt(avg(vals(rows, "hrv"))), "ms", sub("hrv"))}
      ${tile("Avg resting HR", fmt(avg(vals(rows, "rhr"))), "bpm", sub("rhr"))}
      ${tile("Training", hm(sum(list.map((w) => w.secs))), "", `${list.length} sessions`)}
    </dl>`;
    const chartBox = (id, label) => `<div class="chart ins__chart"><canvas id="${id}" role="img" aria-label="${label}"></canvas></div>`;
    const legend = (items) => `<p class="ins__legend">${items.map(([c, t]) => `<span><i style="background:var(${c})"></i>${t}</span>`).join("")}</p>`;
    const hasScores = rows.some((r) => r.strain != null || r.recovery != null);
    const hasHeart = rows.some((r) => r.hrv != null || r.rhr != null);
    return head + card(`${dYear.format(at(from))} – ${dYear.format(at(to))}`, tiles, "", "ins__card--wide")
      + card("Strain & recovery", hasScores ? legend([["--m-strain", "Strain (0–21)"], ["--good", "Recovery %"]]) + chartBox("ins-c-sr", "Daily strain and recovery") : empty("No strain or recovery scores in this range yet. They come from the strap, which started on " + (D.first_strap_day ? dYear.format(at(D.first_strap_day)) : "—") + "."), "", "ins__card--wide")
      + `<div class="ins__grid">`
      + card("Training time per day", list.length ? chartBox("ins-c-tr", "Training minutes per day") : empty("No workouts in this range."))
      + card("HRV & resting heart rate", hasHeart ? legend([["--m-hrv", "HRV ms"], ["--m-hr-ui", "Resting HR bpm"]]) + chartBox("ins-c-hv", "Nightly HRV and resting heart rate") : empty("No nights measured in this range yet."))
      + `</div>`;
  }
  function drawAnalytics() {
    if (!window.Chart) return;
    const [from, to] = analyticsRange();
    const labels = [];
    for (let k = from; k <= to; k = addDays(k, 1)) labels.push(k);
    const font = { family: tok("--mono"), size: 10 };
    const t3 = tok("--text-3"), grid = tok("--grid") || tok("--border");
    const x = { grid: { display: false }, border: { display: false }, ticks: { color: t3, font, maxRotation: 0, autoSkip: true, maxTicksLimit: 7, callback: (i) => dShort.format(at(labels[i])) } };
    const y = (extra) => ({ grid: { color: grid }, border: { display: false }, ticks: { color: t3, font, maxTicksLimit: 5 }, ...extra });
    const base = { responsive: true, maintainAspectRatio: false, animation: reduced() ? false : { duration: 500 }, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: false }, tooltip: { titleFont: font, bodyFont: font, callbacks: { title: (it) => dLong.format(at(labels[it[0].dataIndex])) } } } };
    const get = (k) => labels.map((d) => byDay.get(d)?.[k] ?? null);
    const line = (data, color, axis) => ({ data, borderColor: color, backgroundColor: color, borderWidth: 2, tension: 0.3, pointRadius: labels.length > 60 ? 0 : 2.5, spanGaps: true, yAxisID: axis });
    const mk = (id, cfg) => { charts[id]?.destroy(); const c = document.getElementById(id); if (c) charts[id] = new Chart(c, cfg); };
    mk("ins-c-sr", { type: "line", data: { labels, datasets: [
      { label: "Strain", ...line(get("strain"), tok("--m-strain"), "y") },
      { label: "Recovery %", ...line(get("recovery"), tok("--good"), "y1") }] },
      options: { ...base, scales: { x, y: y({ min: 0, max: 21 }), y1: y({ min: 0, max: 100, position: "right", grid: { display: false } }) } } });
    mk("ins-c-tr", { type: "bar", data: { labels, datasets: [{ label: "Minutes", data: labels.map((d) => Math.round((byDay.get(d)?.train_s || 0) / 60) || null),
      backgroundColor: tok("--m-strain"), borderRadius: 2, maxBarThickness: 18 }] }, options: { ...base, scales: { x, y: y({ beginAtZero: true }) } } });
    mk("ins-c-hv", { type: "line", data: { labels, datasets: [
      { label: "HRV ms", ...line(get("hrv"), tok("--m-hrv"), "y") },
      { label: "Resting HR", ...line(get("rhr"), tok("--m-hr-ui"), "y1") }] },
      options: { ...base, scales: { x, y: y({}), y1: y({ position: "right", grid: { display: false } }) } } });
  }

  /* ───────── Profile ───────── */
  function ring(label, value, max, unit, zone, sub) {
    const C = 2 * Math.PI * 50, frac = value == null ? 0 : Math.max(0, Math.min(1, value / max));
    return `<div class="dial ins__ring" data-zone="${value == null ? "none" : zone}">
      <span class="dial__ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle class="dial__track" cx="60" cy="60" r="50"/><circle class="dial__value" cx="60" cy="60" r="50" stroke-dasharray="${(frac * C).toFixed(1)} ${C.toFixed(1)}"/></svg>
      <span class="dial__num"><span>${value == null ? "—" : fmt(value, unit ? 0 : 1)}</span><small>${value == null ? "" : unit}</small></span></span>
      <span class="dial__name">${label}</span><span class="dial__sub">${sub || "—"}</span></div>`;
  }
  function profile() {
    const name = document.getElementById("patient-name")?.textContent;
    const [from, to] = range(st.pRange);
    const rows = days(from, to), list = works(from, to);
    const best = (k) => rows.filter((r) => r[k] != null).sort((a, b) => b[k] - a[k])[0];
    const bs = best("sleep"), br = best("recovery"), bx = rows.filter((r) => r.strain != null && !r.strain_partial).sort((a, b) => b.strain - a.strain)[0];
    const on = (r) => (r ? dYear.format(at(r.d)) : "No data yet");
    // runs of consecutive days
    const longest = (pred) => { let best = 0, cur = 0, prev = null; for (const r of D.days) { if (pred(r)) { cur = prev && addDays(prev, 1) === r.d ? cur + 1 : 1; prev = r.d; best = Math.max(best, cur); } } return best; };
    const weeks = {};
    D.workouts.forEach((w) => { if (!w.d) return; const m = mondayOf(w.d); weeks[m] = (weeks[m] || 0) + (w.secs || 0); });
    const bigWeek = Object.entries(weeks).sort((a, b) => b[1] - a[1])[0];
    const runs = D.workouts.filter((w) => group(w.sport) === "Run"), rides = D.workouts.filter((w) => group(w.sport) === "Ride");
    const strapDays = D.days.filter((r) => r.d >= (D.first_strap_day || D.date) && (r.hrv != null || r.strain != null || r.sleep != null)).length;
    const head = `<div class="ins__me card"><span class="patient__avatar ins__avatar" aria-hidden="true">${esc(document.getElementById("avatar")?.textContent || "·")}</span>
      <div><p class="ins__name">${esc(name && name !== "Loading…" ? name : "You")}</p>
      <p class="tile__sub">Tracking with the strap since ${D.first_strap_day ? dYear.format(at(D.first_strap_day)) : "—"} · workouts since ${dYear.format(at(firstDay()))}</p></div></div>`;
    const stats = `<dl class="tiles ins__tiles ins__tiles--4">
      ${tile("Day streak", fmt(D.streak), D.streak === 1 ? "day" : "days", "an hour or more of strap data each day")}
      ${tile("Strap days", fmt(strapDays))}
      ${tile("Workouts", fmt(D.workouts.length))}
      ${tile("Run distance", fmt(sum(runs.map((w) => w.dist)) / 1000), "km", `${runs.length} runs`)}
      ${tile("Ride distance", fmt(sum(rides.map((w) => w.dist)) / 1000), "km", `${rides.length} rides`)}
      ${tile("Training time", fmt(sum(D.workouts.map((w) => w.secs)) / 3600), "h")}
    </dl>`;
    const hl = `<div class="ins__rings">
      ${ring("Best sleep", bs?.sleep, 100, "%", "sleep", on(bs))}
      ${ring("Peak recovery", br?.recovery, 100, "%", br ? recZone(br.recovery) : "none", on(br))}
      ${ring("Max strain", bx?.strain, 21, "", "strain", on(bx))}
    </div>
    <dl class="tiles ins__tiles">
      ${tile("Longest run", list.some((w) => group(w.sport) === "Run") ? km(Math.max(...list.filter((w) => group(w.sport) === "Run").map((w) => w.dist || 0))) : "—", "km")}
      ${tile("Workouts", fmt(list.length), "", hm(sum(list.map((w) => w.secs))))}
      ${tile("Nights ≥ 70% sleep", fmt(rows.filter((r) => r.sleep >= 70).length), "", `of ${vals(rows, "sleep").length} scored`)}
    </dl>`;
    const streaks = `<dl class="tiles ins__tiles">
      ${tile("Longest training streak", fmt(longest((r) => r.sessions > 0)), "days", "days in a row with a workout")}
      ${tile("Biggest training week", bigWeek ? hm(bigWeek[1]) : "—", "", bigWeek ? `week of ${dYear.format(at(bigWeek[0]))}` : "")}
      ${tile("Green recoveries in a row", fmt(longest((r) => r.recovery >= 67)), "days")}
    </dl>`;
    return head + card("All time", stats, "", "ins__card--wide")
      + card("Highlights", hl, seg("pr", [["week", "This week"], ["30", "30D"], ["all", "All time"]], st.pRange, "Highlights range"), "ins__card--wide")
      + card("Streaks & records", streaks, "", "ins__card--wide");
  }

  /* ───────── routing and rendering ───────── */
  const PANELS = { overview, workouts, analytics, profile };
  const current = () => { const m = /^#insights\/(\w+)/.exec(location.hash); return m && PANELS[m[1]] ? m[1] : "overview"; };
  function render() {
    if (document.body.dataset.view !== "insights" || !D) return;
    const p = current();
    if (p !== lastPanel) { if (lastPanel) scrollTo(0, 0); lastPanel = p; }
    document.querySelectorAll(".ins__tabs a").forEach((a) => (a.dataset.ins === p ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
    document.querySelectorAll(".ins__panel").forEach((el) => {
      const on = el.dataset.panel === p;
      el.hidden = !on;
      if (on) el.innerHTML = PANELS[p]();
    });
    const scored = D.days.filter((d) => d.strain != null || d.hrv != null).length;
    $("#ins-eyebrow").textContent = `Your history · ${D.workouts.length} workouts · ${scored} scored ${scored === 1 ? "day" : "days"}`;
    if (p === "analytics") drawAnalytics();
    if (p === "overview") { const s = $(".hm__scroll"); if (s) s.scrollLeft = s.scrollWidth; }
  }
  async function load() {
    try {
      const r = await fetch("/api/insights", { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 503 || r.status === 404 ? "Not synced to this copy yet." : `Error ${r.status}`);
      D = await r.json();
      if (D.error) throw new Error("Not synced to this copy yet.");
      byDay = new Map(D.days.map((d) => [d.d, d]));
      loaded = true;
      $("#ins-msg").hidden = true;
      render();
    } catch (e) {
      $("#ins-msg").hidden = false;
      $("#ins-msg").textContent = `Couldn't load insights. ${e.message || ""}`;
    }
  }

  document.getElementById("insights")?.addEventListener("change", (e) => {
    const t = e.target;
    if (t.name === "heat") st.heat = t.value;
    else if (t.name === "wr") st.wRange = t.value;
    else if (t.name === "ws") st.wSport = t.value;
    else if (t.name === "pr") st.pRange = t.value;
    else if (t.name === "ar") { st.aRange = t.value; if (t.value === "custom" && !st.aFrom) { [st.aFrom, st.aTo] = range("30"); } }
    else if (t.id === "ins-from") st.aFrom = t.value || st.aFrom;
    else if (t.id === "ins-to") st.aTo = t.value || st.aTo;
    else return;
    const y = scrollY;
    render();
    scrollTo(0, y);
    const again = t.id ? document.getElementById(t.id) : null;
    again?.focus();
  });
  addEventListener("hashchange", () => { if (document.body.dataset.view === "insights") (loaded ? render() : load()); });
  new MutationObserver(() => { if (current() === "analytics") drawAnalytics(); }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  setInterval(() => { if (document.body.dataset.view === "insights" && !document.hidden) load(); }, 5 * 60000);
  // heart.js sets data-view (on load and on every hash change); load the first time Insights shows
  const kick = () => { if (document.body.dataset.view === "insights" && !loaded) load(); };
  new MutationObserver(kick).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
  kick();
})();
