/* Workout view: tap a workout on the Activity page to see how your heart rate moved through it.
   The strap's heart rate and the workout's own (Strava) come from /api/workout_hr, which the Mac
   and the phone site both answer, one point per 10 seconds. app.js sends the "vitals:workout"
   event with the workout's row; the dialog uses the day view's styles (.dv). */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const dTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dDay = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
  const n0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  const n1 = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const hm = (min) => (min >= 60 ? `${Math.floor(min / 60)} h ${String(Math.round(min % 60)).padStart(2, "0")} min` : `${Math.round(min)} min`);
  const NAMES = { running: "Run", cycling: "Ride", swimming: "Swim", strength: "Strength" };
  let chart = null, W = null, HR = null, ticket = 0;

  const dlg = document.createElement("dialog");
  dlg.className = "dv";
  dlg.setAttribute("aria-labelledby", "wv-title");
  dlg.innerHTML = `
    <div class="dv__head">
      <div>
        <p class="dv__eyebrow" id="wv-when"></p>
        <h2 class="dv__title" id="wv-title"></h2>
      </div>
      <button class="dv__close" type="button" aria-label="Close"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button>
    </div>
    <dl class="dv__stats" id="wv-stats"></dl>
    <ul class="dv__key" id="wv-key" aria-label="Lines"></ul>
    <div class="dv__chart"><canvas id="wv-canvas" role="img"></canvas></div>
    <div class="wv__zones" id="wv-zones"></div>
    <p class="dv__note" id="wv-note"></p>`;
  document.body.append(dlg);
  dlg.querySelector(".dv__close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener("close", () => { if (dlg.open) return; chart?.destroy(); chart = null; W = null; HR = null; });

  const ts = (iso) => Date.parse(iso);
  const stat = (label, value, unit = "") =>
    `<div><dt>${label}</dt><dd>${value}${unit && value !== "—" ? `<small>${unit}</small>` : ""}</dd></div>`;

  // [[ts, hr]] → points, with a gap where two readings are more than a minute apart
  function points(rows) {
    const out = [];
    rows.forEach(([t, hr], i) => {
      if (i && t - rows[i - 1][0] > 60) out.push({ x: (rows[i - 1][0] + 10) * 1000, y: null });
      out.push({ x: t * 1000 + 5000, y: hr });
    });
    return out;
  }

  function zones(w) {
    const z = w.workout_zones;
    if (!z) return "";
    const secs = [1, 2, 3, 4, 5].map((k) => z[k]?.seconds || 0), total = secs.reduce((a, b) => a + b, 0);
    if (!total) return "";
    return `<div class="zo-bar wv__bar">${secs.map((s, i) => s ? `<span class="zo-seg zo-seg-${i + 1}" style="width:${(s / total * 100).toFixed(1)}%"></span>` : "").join("")}</div>
      <ul class="wv__zlist">${secs.map((s, i) => `<li><span class="zo-seg zo-seg-${i + 1}"></span>Z${i + 1} <b>${hm(s / 60)}</b></li>`).join("")}</ul>`;
  }

  function draw() {
    if (!W || !window.Chart) return;
    chart?.destroy(); chart = null;
    const a = ts(W.start), b = W.end ? ts(W.end) : a;
    const strap = points(HR?.strap || []).filter((p) => p.y == null || (p.x >= a - 60000 && p.x <= b + 60000));
    const ext = points(HR?.ext || []);
    const inside = (rows) => (rows || []).filter(([t]) => t * 1000 >= a && t * 1000 <= b).map(([, hr]) => hr);
    // the workout's own heart rate when it has one (Strava), else the strap
    const main = inside(HR?.ext).length ? inside(HR?.ext) : inside(HR?.strap);
    const color = css("--m-hr-ui") || css("--accent"), extColor = css("--m-rhr") || color;
    const name = NAMES[(W.sport_name || "").toLowerCase()] || W.sport_name || "Workout";
    $("#wv-title").textContent = name;
    $("#wv-when").textContent = `${dDay.format(a)} · ${dTime.format(a)} – ${dTime.format(b)}`;
    // the workout's own numbers (as the table shows them), the graph's only when it has none
    const avg = W.avg_hr || (main.length ? main.reduce((x, y) => x + y, 0) / main.length : null);
    const top = W.max_hr || (main.length ? Math.max(...main) : null);
    const kcal = W.kcal != null ? W.kcal : W.kilojoule ? W.kilojoule / 4.184 : null;
    $("#wv-stats").innerHTML = stat("Average", avg ? n0.format(avg) : "—", "bpm")
      + stat("Highest", top ? n0.format(top) : "—", "bpm")
      + stat("Duration", hm((b - a) / 60000))
      + (W.strain != null ? stat("Strain", n1.format(W.strain)) : "")
      + stat("Calories", kcal ? n0.format(kcal) : "—", "kcal");
    const both = strap.some((p) => p.y != null) && ext.some((p) => p.y != null);
    $("#wv-key").innerHTML = both
      ? `<li><span class="dv__ln" style="--c:${color}"></span>Strap</li><li><span class="dv__ln" style="--c:${extColor}"></span>Strava</li>` : "";
    $("#wv-zones").innerHTML = zones(W);
    const none = !strap.some((p) => p.y != null) && !ext.some((p) => p.y != null);
    $("#wv-note").textContent = none
      ? (HR ? "No heart rate was recorded during this workout." : "Loading heart rate…")
      : "One point every 10 seconds." + (both ? " Both lines: the strap on your wrist and Strava's own heart rate." : "")
        + " Gaps are times nothing was recorded.";
    const font = { family: css("--mono") || getComputedStyle(document.body).fontFamily, size: 11 };
    const span = b - a + 120000, step = [5, 10, 15, 30, 60].find((m) => span / (m * 60000) <= (innerWidth < 600 ? 5 : 8)) || 120;
    chart = new Chart($("#wv-canvas"), {
      type: "line",
      data: { datasets: [
        { label: "Strap", data: strap, spanGaps: false, borderColor: color, borderWidth: 1.8, tension: 0.25, pointRadius: 0, pointHoverRadius: 4,
          pointHoverBackgroundColor: color, pointHoverBorderColor: css("--surface"), pointHoverBorderWidth: 2, fill: false },
        { label: "Strava", data: ext, spanGaps: false, borderColor: extColor, borderWidth: 1.8, borderDash: both ? [5, 3] : [], tension: 0.25, pointRadius: 0, pointHoverRadius: 4,
          pointHoverBackgroundColor: extColor, pointHoverBorderColor: css("--surface"), pointHoverBorderWidth: 2, fill: false },
      ] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, normalized: true,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        plugins: { legend: { display: false }, tooltip: {
          backgroundColor: css("--surface"), borderColor: css("--border"), borderWidth: 1, titleColor: css("--text"), bodyColor: css("--text-2"),
          displayColors: false, padding: 10,
          callbacks: { title: (i) => dTime.format(i[0].parsed.x), label: (i) => ` ${i.parsed.y} bpm${both ? ` · ${i.dataset.label}` : ""}` } } },
        scales: {
          x: { type: "linear", min: a - 60000, max: b + 60000, grid: { color: css("--grid"), drawTicks: false }, border: { display: false },
               afterBuildTicks: (ax) => { const s = step * 60000, out = [];
                 for (let t = Math.ceil(a / s) * s; t <= b; t += s) out.push({ value: t }); ax.ticks = out; },
               ticks: { color: css("--text-3"), font, padding: 8, maxRotation: 0, autoSkip: false, callback: (v) => dTime.format(v) } },
          y: { position: "right", grace: "8%", border: { display: false }, grid: { color: css("--grid"), drawTicks: false },
               ticks: { color: css("--text-3"), font, padding: 8, maxTicksLimit: 6 } },
        } },
    });
    $("#wv-canvas").setAttribute("aria-label", main.length
      ? `${name} heart rate, ${Math.min(...main)} to ${Math.max(...main)} bpm, average ${Math.round(avg)}` : `${name}: no heart rate recorded`);
  }

  async function open(w) {
    W = w; HR = null;
    const mine = ++ticket;
    if (!dlg.open) dlg.showModal();
    draw();
    try {
      const q = new URLSearchParams({ start: w.start, end: w.end || w.start });
      const r = await fetch(`/api/workout_hr?${q}`, { cache: "no-store" });
      HR = r.ok ? await r.json() : { strap: [], ext: [] };
    } catch { HR = { strap: [], ext: [] }; }
    if (mine === ticket && dlg.open) draw();
  }

  addEventListener("vitals:workout", (e) => open(e.detail));
  addEventListener("vitals:theme", () => { if (dlg.open) draw(); });
})();
