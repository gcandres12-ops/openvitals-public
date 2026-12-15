/* Training load card: /api/training -> fitness, fatigue and form (42- and 7-day weighted load),
   this week's totals by sport (Monday to today), 4 Monday-to-Sunday weeks of effort bars. */
(() => {
  // training.py folds Strava's "Run", "VirtualRide"… and manual "swimming" into these groups
  const G = (groups, g, field) => (groups && groups[g] ? groups[g][field] || 0 : 0);
  const $ = (s) => document.querySelector(s);
  const root = document.documentElement;
  const tok = (n) => getComputedStyle(root).getPropertyValue(n).trim();
  const fmt = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const FORM = { risk: "low", optimal: "good", neutral: "none", fresh: "good", transition: "fair" };
  const READY = { primed: "good", balanced: "good", strained: "fair", rundown: "low", learning: "none" };
  let chart = null, data = null;

  function draw() {
    const L = data && data.load;
    const canvas = $("#c-load");
    if (!L || !window.Chart || !canvas) return;
    const t3 = tok("--text-3"), grid = tok("--grid");
    const W = L.weeks.slice(-4);                       // this week and the 3 before, Monday to Sunday
    const labels = W.map((w, i) => i === W.length - 1 ? "This week" : `Week of ${new Date(w.week + "T12:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}`);
    const pick = (g) => W.map((w) => Math.round(G(w.groups, g, "load")));
    const other = pick("other");
    const font = { family: tok("--mono") || getComputedStyle(document.body).fontFamily, size: 10 };
    const ds = [["Swim", "swimming", "--m-swim"], ["Cycling", "cycling", "--m-ride"], ["Running", "running", "--m-run"], ["Gym", "gym", "--m-gym"]]
      .map(([label, g, c]) => ({ label, data: pick(g), backgroundColor: tok(c) }));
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
    const zc = FORM[L.form_zone] || "none";
    $("#load-chip").dataset.zone = zc;
    card.dataset.zone = zc;
    $("#load-chip-text").textContent = L.form_label || "Not enough data";
    const signed = (v) => (v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v)));
    $("#load-fitness").textContent = fmt(L.fitness);
    $("#load-fitness-d").textContent = L.fitness_7d == null ? "" : `${signed(L.fitness_7d)} in 7 d`;
    $("#load-fatigue").textContent = fmt(L.fatigue);
    $("#load-form").textContent = signed(L.form);
    $("#load-form").dataset.zone = zc;
    const W = L.week_groups || {};
    $("#load-hours").textContent = fmt(L.week_hours, 1);
    $("#load-sessions").textContent = `${L.week_sessions} session${L.week_sessions === 1 ? "" : "s"}`;
    $("#load-swim").textContent = fmt(G(W, "swimming", "km"), 1);
    $("#load-ride").textContent = fmt(G(W, "cycling", "hours"), 1);
    $("#load-run").textContent = fmt(G(W, "running", "km"), 1);
    $("#load-gym").textContent = fmt(G(W, "gym", "hours"), 1);
    $("#load-hint").textContent = R && R.level !== "learning" ? `From your workouts · Readiness: ${R.headline}` : "From your workouts";
    $("#load-hint").title = R ? R.summary : "";
    const last = new Date(L.last.start).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    const learn = R && R.level === "learning" ? ` Readiness needs ${R.needs_nights} nights of strap sleep (${R.baseline_nights} so far).` : "";
    $("#load-note").textContent =
      `Fitness is your daily effort averaged over 42 days, Fatigue over 7 days, and Form is Fitness minus Fatigue as of yesterday, as TrainingPeaks does it. ` +
      `Effort is Strava's Relative Effort, not TSS, so the numbers run lower than TrainingPeaks'. ${L.estimated} of ${L.sessions} sessions had none (manual swims, gym) and are estimated from their minutes. ` +
      `Last workout ${last} (${L.last.days_ago === 0 ? "today" : L.last.days_ago + " d ago"}). Totals and weeks run Monday to Sunday.${learn}`;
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
