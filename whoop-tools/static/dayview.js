/* Day view: tap the heart-rate or stress graph on Home to see the whole day so far, midnight to now.
   The small graphs show the last minutes (heart rate) or hours (stress); this one shows all of
   today from the same data (DATA.today_hr, DATA.stress from the "vitals:data" event), so it works
   the same on the Mac and on the phone site. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const dTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dDay = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
  const n0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  const n1 = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const hm = (min) => (min >= 60 ? `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, "0")} min` : `${Math.round(min)} min`);
  const STATE_WORD = { asleep: "asleep", moving: "moving", active: "exercise", settling: "settling", few_beats: "too few clean beats", no_motion: "waiting for movement data", no_data: "no data" };
  let DATA = null, chart = null, kind = null;

  // ───────── the dialog ─────────
  const dlg = document.createElement("dialog");
  dlg.className = "dv";
  dlg.setAttribute("aria-labelledby", "dv-title");
  dlg.innerHTML = `
    <div class="dv__head">
      <div>
        <p class="dv__eyebrow" id="dv-when"></p>
        <h2 class="dv__title" id="dv-title"></h2>
      </div>
      <button class="dv__close" type="button" aria-label="Close"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button>
    </div>
    <dl class="dv__stats" id="dv-stats"></dl>
    <ul class="dv__key" id="dv-key" aria-label="Lines"></ul>
    <div class="dv__chart"><canvas id="dv-canvas" role="img"></canvas></div>
    <p class="dv__note" id="dv-note"></p>`;
  document.body.append(dlg);
  dlg.querySelector(".dv__close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });     // tap outside
  // the close event comes a moment later: a view reopened in between keeps its chart
  dlg.addEventListener("close", () => { if (dlg.open) return; chart?.destroy(); chart = null; kind = null; });

  const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return +d; };

  // Strava heart rate where the strap recorded nothing (worked out on the Mac): the Mac sends
  // [{ts, hr}], the phone site {date, hr: [[ts, hr]]} for the Mac's date
  function extRows() {
    if (Array.isArray(DATA?.today_ext_hr)) return DATA.today_ext_hr;
    const e = DATA?.today_ext, d = new Date();
    const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return e?.date === local && Array.isArray(e.hr) ? e.hr.map(([ts, hr]) => ({ ts, hr })) : [];
  }

  // heart rate: one point a minute (the median), a gap where nothing was read
  function hrMinutes(rows = DATA?.today_hr || []) {
    const t0 = midnight() / 1000, by = new Map();
    for (const r of rows) {
      if (!(r.hr > 0) || r.ts < t0) continue;
      const m = Math.floor(r.ts / 60) * 60;
      (by.get(m) || by.set(m, []).get(m)).push(r.hr);
    }
    const keys = [...by.keys()].sort((a, b) => a - b), pts = [];
    keys.forEach((m, i) => {
      if (i && m - keys[i - 1] > 120) pts.push({ x: (keys[i - 1] + 60) * 1000, y: null });
      const v = by.get(m).sort((a, b) => a - b);
      pts.push({ x: m * 1000 + 30000, y: v[v.length >> 1] });
    });
    return pts;
  }

  function stat(label, value, unit = "") {
    return `<div><dt>${label}</dt><dd>${value}${unit && value !== "—" ? `<small>${unit}</small>` : ""}</dd></div>`;
  }

  function axes(yOpts) {
    const font = { family: css("--mono") || getComputedStyle(document.body).fontFamily, size: 11 };
    return {
      x: { type: "linear", min: midnight(), max: Date.now(), grid: { color: css("--grid"), drawTicks: false }, border: { display: false },
           // whole hours: every 3 h on a wide screen, 6 h on a phone
           afterBuildTicks: (ax) => { const step = (innerWidth < 600 ? 6 : 3) * 36e5, out = [];
             for (let t = midnight(); t <= Date.now(); t += step) out.push({ value: t }); ax.ticks = out; },
           ticks: { color: css("--text-3"), font, padding: 8, maxRotation: 0, autoSkip: false, callback: (v) => dTime.format(v) } },
      y: { position: "right", border: { display: false }, grid: { color: css("--grid"), drawTicks: false },
           ticks: { color: css("--text-3"), font, padding: 8, maxTicksLimit: 6 }, ...yOpts },
    };
  }
  const tooltip = (label) => ({
    backgroundColor: css("--surface"), borderColor: css("--border"), borderWidth: 1, titleColor: css("--text"), bodyColor: css("--text-2"),
    displayColors: false, padding: 10, callbacks: { title: (i) => dTime.format(i[0].parsed.x), label },
  });

  function drawHr() {
    const pts = hrMinutes(), ext = hrMinutes(extRows());
    const sv = pts.map((p) => p.y).filter((v) => v != null), ev = ext.map((p) => p.y).filter((v) => v != null);
    const vals = sv.concat(ev);
    const color = css("--m-hr-ui") || css("--accent"), extColor = css("--m-rhr") || color;
    $("#dv-title").textContent = "Heart rate";
    const t = DATA?.today || {}, d = new Date();
    const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const rest = !t.date || t.date === local ? t.resting : null;     // the phone site's copy says which day it is for
    $("#dv-stats").innerHTML = vals.length
      ? stat("Lowest", n0.format(Math.min(...vals)), "bpm") + stat("Average", n0.format(vals.reduce((a, b) => a + b, 0) / vals.length), "bpm")
        + stat("Highest", n0.format(Math.max(...vals)), "bpm") + stat("Resting", rest ? n0.format(rest) : "—", "bpm")
        + stat("Recorded", hm(vals.length))
      : stat("Recorded", "—");
    $("#dv-note").textContent = "One point a minute. Gaps are times the strap was off your wrist or out of range of the Mac."
      + (ev.length ? ` The lighter line (${hm(ev.length)}) is your workout's heart rate from Strava, where the strap recorded nothing.` : "");
    $("#dv-key").innerHTML = ev.length
      ? `<li><span class="dv__ln" style="--c:${color}"></span>Strap</li><li><span class="dv__ln" style="--c:${extColor}"></span>From Strava</li>` : "";
    chart = new Chart($("#dv-canvas"), {
      type: "line",
      data: { datasets: [
        { label: "Strap", data: pts, spanGaps: false, borderColor: color, borderWidth: 1.6, tension: 0.25, pointRadius: 0, pointHoverRadius: 4,
          pointHoverBackgroundColor: color, pointHoverBorderColor: css("--surface"), pointHoverBorderWidth: 2, fill: false },
        { label: "From Strava", data: ext, spanGaps: false, borderColor: extColor, borderWidth: 1.6, borderDash: [5, 3], tension: 0.25, pointRadius: 0, pointHoverRadius: 4,
          pointHoverBackgroundColor: extColor, pointHoverBorderColor: css("--surface"), pointHoverBorderWidth: 2, fill: false },
      ] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, normalized: true,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        plugins: { legend: { display: false }, tooltip: tooltip((i) => ` ${i.parsed.y} bpm${i.datasetIndex ? " · from Strava" : ""}`) },
        scales: axes({ grace: "8%" }) },
    });
    $("#dv-canvas").setAttribute("aria-label", vals.length ? `Heart rate today from midnight, ${Math.min(...vals)} to ${Math.max(...vals)} bpm${ev.length ? `, ${hm(ev.length)} of it from Strava` : ""}` : "No heart rate today yet");
  }

  function drawStress() {
    $("#dv-key").innerHTML = "";
    const s = DATA?.stress, series = Array.isArray(s?.series) ? s.series : [];
    const pts = series.map((w) => ({ x: w.ts * 1000 + 150000, y: w.score }));
    const scored = series.filter((w) => w.score != null);
    const band = (lo, hi) => scored.filter((w) => w.score >= lo && w.score < hi).length * 5;
    $("#dv-title").textContent = "Stress";
    $("#dv-stats").innerHTML = scored.length
      ? stat("Low", hm(band(0, 1))) + stat("Medium", hm(band(1, 2))) + stat("High", hm(band(2, 9)))
        + stat("Average", n1.format(scored.reduce((a, w) => a + w.score, 0) / scored.length), "/ 3") + stat("Scored", hm(scored.length * 5))
      : stat("Scored", "—");
    const counts = {};
    for (const w of series) if (w.score == null) counts[w.state] = (counts[w.state] || 0) + 1;
    const why = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${STATE_WORD[k] || k} ${hm(v * 5)}`).join(", ");
    $("#dv-note").textContent = `Every 5 minutes, scored only while you're still and awake.${why ? ` Not scored: ${why}.` : ""}`;
    const color = (v) => (v == null ? css("--text-3") : css(v >= 2 ? "--low" : v >= 1 ? "--fair" : "--good"));
    chart = new Chart($("#dv-canvas"), {
      type: "line",
      data: { datasets: [{ data: pts, spanGaps: false, borderWidth: 2, tension: 0.3,
        pointRadius: (c) => { const d = c.dataset.data, i = c.dataIndex; return d[i]?.y != null && d[i - 1]?.y == null && d[i + 1]?.y == null ? 2.5 : 0; },
        pointBackgroundColor: (c) => color(c.raw?.y), segment: { borderColor: (c) => color(Math.max(c.p0.parsed.y, c.p1.parsed.y)) } }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        plugins: { legend: { display: false }, tooltip: tooltip((i) => {
          const w = series[i.dataIndex];
          if (!w) return "";
          return w.score != null ? ` ${w.score >= 2 ? "High" : w.score >= 1 ? "Medium" : "Low"} ${n1.format(w.score)}${w.hr != null ? ` · HR ${Math.round(w.hr)}` : ""}` : ` No score: ${STATE_WORD[w.state] || "no data"}`;
        }) },
        scales: axes({ min: 0, max: 3, ticks: { color: css("--text-3"), stepSize: 1, padding: 8, callback: (v) => ({ 0: "0", 1: "1 Med", 2: "2 High", 3: "3" }[v]) } }) },
    });
    $("#dv-canvas").setAttribute("aria-label", `Stress today from midnight, ${scored.length * 5} minutes scored`);
  }

  function draw() {
    if (!kind || !window.Chart) return;
    chart?.destroy(); chart = null;
    $("#dv-when").textContent = `${dDay.format(Date.now())} · 00:00 – ${dTime.format(Date.now())}`;
    (kind === "hr" ? drawHr : drawStress)();
  }

  function open(k) {
    kind = k;
    if (!dlg.open) dlg.showModal();
    draw();
  }

  // ───────── make the two Home graphs open it ─────────
  function hook(canvasId, k, label) {
    const cv = document.getElementById(canvasId), box = cv?.parentElement;
    if (!box || box.querySelector(".dv-open")) return;
    box.classList.add("dv-host");
    const b = document.createElement("button");
    b.type = "button"; b.className = "dv-open"; b.setAttribute("aria-label", label); b.title = label;
    b.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5 11 9M3.5 16.5 9 11"/></svg>`;
    box.append(b);
    b.addEventListener("click", (e) => { e.stopPropagation(); open(k); });
    box.addEventListener("click", () => open(k));     // the whole graph is the target, as on a phone
  }
  hook("c-live", "hr", "Show heart rate for the whole day");
  hook("c-stress", "stress", "Show stress for the whole day");

  addEventListener("vitals:data", (e) => { DATA = e.detail; if (dlg.open) draw(); });
  addEventListener("vitals:theme", () => { if (dlg.open) draw(); });
})();
