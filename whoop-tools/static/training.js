/* Training load card: /api/training -> ring (acute:chronic, rolling days), this week's totals
   (Monday to today), 12 Monday-to-Sunday weeks of effort bars. */
(() => {
  // Strava names sports "Run", "TrailRun", "Ride", "VirtualRide"…; older WHOOP rows say "running", "cycling"
  const sportGroup = (k) => (/run/i.test(k) ? "running" : /ride|cycl/i.test(k) ? "cycling" : "other");
  const sumBy = (sports, g, field) => Object.entries(sports || {}).reduce((a, [k, v]) => a + (sportGroup(k) === g ? v[field] || 0 : 0), 0);
  const $ = (s) => document.querySelector(s);
  const root = document.documentElement;
  const tok = (n) => getComputedStyle(root).getPropertyValue(n).trim();
  const fmt = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const ZONE = { easing: "fair", steady: "good", building: "fair", spike: "low" };
  const READY = { primed: "good", balanced: "good", strained: "fair", rundown: "low", learning: "none" };
  let chart = null, data = null;

  function ring(ratio, zone) {
    const v = $("#load-ring-v"), C = 2 * Math.PI * 52;
    const frac = ratio == null ? 0 : Math.min(ratio / 2, 1);  // 0..2.0 fills the ring
    v.setAttribute("stroke-dasharray", `${(frac * C).toFixed(1)} ${C.toFixed(1)}`);
    $("#load-ring").dataset.zone = zone || "none";
  }

  function draw() {
    const L = data && data.load;
    const canvas = $("#c-load");
    if (!L || !window.Chart || !canvas) return;
    const run = tok("--m-run"), ride = tok("--m-ride"), t3 = tok("--text-3"), grid = tok("--grid");
    const W = L.weeks.slice(-4);                       // this week and the 3 before, Monday to Sunday
    const labels = W.map((w, i) => i === W.length - 1 ? "This week" : `Week of ${new Date(w.week + "T12:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}`);
    const pick = (g) => W.map((w) => Math.round(sumBy(w.sports, g, "load")));
    const other = W.map((w) => Math.round(sumBy(w.sports, "other", "load")));
    const font = { family: tok("--mono") || getComputedStyle(document.body).fontFamily, size: 10 };
    const ds = [
      { label: "Running", data: pick("running"), backgroundColor: run },
      { label: "Cycling", data: pick("cycling"), backgroundColor: ride },
    ];
    if (other.some(Boolean)) ds.push({ label: "Other", data: other, backgroundColor: t3 });
    ds.forEach((d) => Object.assign(d, { borderRadius: 3, borderSkipped: false, maxBarThickness: 56, categoryPercentage: 0.6, barPercentage: 0.9 }));
    chart?.destroy();
    chart = new Chart(canvas, {
      type: "bar", data: { labels, datasets: ds },
      options: {
        responsive: true, maintainAspectRatio: false, animation: matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 600 },
        plugins: { legend: { display: false }, tooltip: { mode: "index", intersect: false, titleFont: font, bodyFont: font,
          callbacks: { footer: (items) => `Total ${items.reduce((a, i) => a + i.parsed.y, 0)}` } } },
        scales: {
          x: { stacked: true, grid: { display: false }, border: { display: false }, ticks: { color: t3, font, maxRotation: 0, autoSkipPadding: 12 } },
          y: { stacked: true, grid: { color: grid }, border: { display: false }, ticks: { color: t3, font, maxTicksLimit: 4 } },
        },
      },
    });
  }

  function render(d) {
    data = d;
    const L = d.load, R = d.readiness;
    const card = $("#load-card");
    if (!L) { card.hidden = true; return; }
    card.hidden = false;
    const zc = ZONE[L.zone] || "none";
    $("#load-ratio").textContent = L.ratio == null ? "—" : fmt(L.ratio, 2);
    $("#load-chip").dataset.zone = zc;
    card.dataset.zone = zc;
    $("#load-chip-text").textContent = L.zone_label;
    ring(L.ratio, zc);
    $("#load-acute").textContent = fmt(L.week_load ?? L.acute);
    $("#load-chronic").textContent = L.week_avg == null ? fmt(L.chronic) : fmt(L.week_avg);
    $("#load-run").textContent = fmt(sumBy(L.week_sports, "running", "km"), 1);
    $("#load-ride").textContent = fmt(sumBy(L.week_sports, "cycling", "km"), 1);
    $("#load-hours").textContent = fmt(L.week_hours, 1);
    const ready = $("#load-ready");
    ready.textContent = R ? R.headline : "—";
    ready.dataset.zone = R ? (READY[R.level] || "none") : "none";
    ready.title = R ? R.summary : "";
    const last = new Date(L.last.start).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    const learn = R && R.level === "learning" ? ` Readiness needs ${R.needs_nights} nights of strap sleep (${R.baseline_nights} so far).` : "";
    $("#load-note").textContent =
      `Effort is Strava's Relative Effort; ${L.estimated} of ${L.sessions} sessions had none and are estimated from moving time. ` +
      `Last workout ${last} (${L.last.days_ago === 0 ? "today" : L.last.days_ago + " d ago"}). Weeks run Monday to Sunday; the ratio compares the last 7 days with the last 4 weeks.${learn}`;
    draw();
  }

  async function load() {
    try {
      const r = await fetch("/api/training", { cache: "no-store" });
      if (r.ok) return render(await r.json());
    } catch { /* fall through */ }
    if (!data) $("#load-card").hidden = true;   // e.g. the Cloudflare copy, which has no /api/training
  }

  new MutationObserver(() => draw()).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  setInterval(load, 5 * 60 * 1000);
})();
