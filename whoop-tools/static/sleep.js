/* Sleep page: the night's timeline (asleep, awake, strap off), what stands out, bed and wake
   times, and time asleep against need. Reads DATA.nights (sleep.py: from the strap's movement and
   heart rate) and the strap's sleep estimates (need) from the "vitals:data" event; follows the
   date picker through "vitals:period". Says nothing it can't measure: no sleep stages here. */
(() => {
  const $ = (s) => document.querySelector(s);
  const root = document.documentElement;
  const tok = (n) => getComputedStyle(root).getPropertyValue(n).trim();
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  const fmt = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const hm = (s) => { if (s == null) return "—"; const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`; };
  const tm = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
  const dShort = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
  const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
  // clock time as hours after 12:00 (noon), so a night doesn't wrap at midnight
  const clockH = (ts) => { const d = new Date(ts * 1000); const h = d.getHours() + d.getMinutes() / 60; return h < 12 ? h + 12 : h - 12; };
  const clockLabel = (v) => { const h = (Math.round(v * 60) / 60 + 12) % 24; const d = new Date(2000, 0, 1, Math.floor(h), Math.round((h % 1) * 60)); return tm.format(d); };
  const charts = {};
  let DATA = null;

  // a night needs 2+ hours asleep, the same check the sleep score uses; shorter rests are left out
  const MIN_NIGHT_S = 2 * 3600;
  const shortRests = () => (DATA?.nights || []).filter((n) => n.status === "done" && n.asleep_s < MIN_NIGHT_S);
  const nightsAll = () => (DATA?.nights || []).filter((n) => n.status === "done" && n.onset && n.wake && n.asleep_s >= MIN_NIGHT_S)
    .map((n) => ({ ...n, segs: (() => { try { return JSON.parse(n.segments || "[]"); } catch { return []; } })() }))
    .sort((a, b) => a.date.localeCompare(b.date));
  // the strap's sleep estimate for a night: the one that ends within 3 hours of its wake time
  const estFor = (n) => (DATA?.sleep || []).find((x) => x.end && Math.abs(new Date(x.end) / 1000 - n.wake) < 3 * 3600);
  const needFor = (n) => { const r = estFor(n); return r?.need_ms ? r.need_ms / 1000 : null; };
  const perfFor = (n) => estFor(n)?.sleep_perf ?? null;

  // the night you woke up on the picked day (the last one if two), else the newest
  function pickNight(all) {
    const want = window.VITALS?.date;
    return all.filter((n) => ymd(n.wake * 1000) === want).at(-1) || all.at(-1) || null;
  }

  /* ── the night: timeline strip + numbers ── */
  function night(n) {
    const host = $("#sn-night");
    if (!n) {
      $("#sn-date").textContent = "";
      const r = shortRests().at(0);
      host.innerHTML = `<div class="empty"><div><strong>No night recorded</strong>Wear the strap to bed; the night shows here the morning after.${r ? ` A ${hm(r.asleep_s)} rest at ${tm.format(r.onset * 1000)} was too short to count as a night.` : ""}</div></div>`;
      return;
    }
    const recent = Date.now() - n.wake * 1000 < 36 * 36e5;
    $("#sn-h").textContent = recent ? "Last night" : "That night";
    $("#sn-date").textContent = `${dDay.format(n.wake * 1000)} · ${tm.format(n.onset * 1000)} – ${tm.format(n.wake * 1000)}`;
    const segs = n.segs.length ? n.segs : [[n.onset, n.wake, "s"]];
    const a = segs[0][0], b = segs.at(-1)[1], span = Math.max(1, b - a);
    const strip = segs.map(([s, e, k]) => `<span class="sn__seg" data-k="${k === "s" ? "asleep" : k === "a" ? "awake" : "off"}" style="left:${((s - a) / span * 100).toFixed(2)}%;width:${((e - s) / span * 100).toFixed(2)}%" title="${k === "s" ? "Asleep" : k === "a" ? "Awake" : "Strap off"} ${tm.format(s * 1000)}–${tm.format(e * 1000)}"></span>`).join("");
    const ticks = [];
    const first = new Date(a * 1000); first.setMinutes(0, 0, 0);
    for (let t = +first + 36e5; t < b * 1000; t += 36e5) {
      const step = span > 10 * 3600 ? 2 : 1;
      if (new Date(t).getHours() % step) continue;
      ticks.push(`<span style="left:${((t / 1000 - a) / span * 100).toFixed(2)}%">${tm.format(t)}</span>`);
    }
    const inside = segs.filter(([s, e]) => s >= n.onset && e <= n.wake);
    const longest = Math.max(0, ...inside.filter((x) => x[2] === "s").map(([s, e]) => e - s));
    const need = needFor(n), perf = perfFor(n);
    const inBed = n.wake - n.onset;
    host.innerHTML = `
      <div class="sn__strip" role="img" aria-label="Asleep ${hm(n.asleep_s)}, awake ${hm(n.awake_s)}, from ${tm.format(n.onset * 1000)} to ${tm.format(n.wake * 1000)}">${strip}
        <i class="sn__mark" style="left:${((n.onset - a) / span * 100).toFixed(2)}%" title="Fell asleep"></i><i class="sn__mark" style="left:${((n.wake - a) / span * 100).toFixed(2)}%" title="Woke up"></i></div>
      <div class="sn__ticks" aria-hidden="true">${ticks.join("")}</div>
      <dl class="sn__nums">
        <div><dt>Time asleep</dt><dd><span class="sn__big">${hm(n.asleep_s)}</span></dd><p>${need ? `of ${hm(need)} needed${perf != null ? ` · ${fmt(perf)}%` : ""}` : "need: learning"}</p></div>
        <div><dt>Fell asleep</dt><dd><span class="sn__big">${tm.format(n.onset * 1000)}</span></dd><p>woke up ${tm.format(n.wake * 1000)}</p></div>
        <div><dt>Awake in the night</dt><dd><span class="sn__big">${hm(n.awake_s)}</span></dd><p>${fmt(n.wakeups)} ${n.wakeups === 1 ? "wake-up" : "wake-ups"} of 5+ min</p></div>
        <div><dt>Efficiency</dt><dd><span class="sn__big">${fmt(n.asleep_s / Math.max(1, inBed) * 100)}</span><small>%</small></dd><p>asleep of ${hm(inBed)} from sleep to waking</p></div>
        <div><dt>Longest stretch</dt><dd><span class="sn__big">${hm(longest)}</span></dd><p>without waking</p></div>
        <div><dt>Heart overnight</dt><dd><span class="sn__big">${fmt(n.rhr)}</span><small>bpm</small></dd><p>${n.hrv ? `resting · HRV ${fmt(n.hrv)} ms` : "resting"}</p></div>
      </dl>`;
  }

  /* ── what stands out: plain findings against your other nights ── */
  function findings(n, all) {
    const out = [];
    if (!n) return out;
    const before = all.filter((x) => x.date < n.date).slice(-14);
    const need = needFor(n);
    if (need) {
      const gap = need - n.asleep_s;
      out.push(gap > 15 * 60
        ? { tone: gap > 2 * 3600 ? "low" : "fair", text: `You slept <b>${hm(gap)} less</b> than you needed (${hm(need)}). Sleep need rises after a high-strain day.` }
        : { tone: "good", text: `You got the sleep you needed: <b>${hm(n.asleep_s)}</b> of ${hm(need)}.` });
    } else {
      out.push({ tone: "none", text: `You slept <b>${hm(n.asleep_s)}</b>. Your sleep need appears once the strap has a few of your nights.` });
    }
    if (before.length >= 3) {                 // "usual" needs a few nights, as everywhere else in the app
      const avg = before.reduce((t, x) => t + x.asleep_s, 0) / before.length;
      const d = n.asleep_s - avg;
      if (Math.abs(d) >= 20 * 60) out.push({ tone: d > 0 ? "good" : "fair", text: `That's <b>${hm(Math.abs(d))} ${d > 0 ? "more" : "less"}</b> than your average of ${hm(avg)} over your last ${before.length} ${before.length === 1 ? "night" : "nights"}.` });
      const bed = median(before.map((x) => clockH(x.onset)));
      const diff = (clockH(n.onset) - bed) * 60;
      if (Math.abs(diff) >= 45) out.push({ tone: "fair", text: `You fell asleep <b>${hm(Math.abs(diff) * 60)} ${diff > 0 ? "later" : "earlier"}</b> than usual (around ${clockLabel(bed)}). A steady bedtime helps sleep quality.` });
      const rhrs = before.map((x) => x.rhr).filter(Boolean), hrvs = before.map((x) => x.hrv).filter(Boolean);
      if (n.rhr && rhrs.length >= 2) {
        const r = n.rhr - median(rhrs);
        if (Math.abs(r) >= 3) out.push({ tone: r > 0 ? "fair" : "good", text: `Resting heart rate was <b>${fmt(Math.abs(r))} bpm ${r > 0 ? "higher" : "lower"}</b> than usual${r > 0 ? ": late training, alcohol, illness or stress can do that" : ""}.` });
      }
      if (n.hrv && hrvs.length >= 2) {
        const h = (n.hrv / median(hrvs) - 1) * 100;
        if (Math.abs(h) >= 15) out.push({ tone: h > 0 ? "good" : "fair", text: `HRV was <b>${fmt(Math.abs(h))}% ${h > 0 ? "higher" : "lower"}</b> than usual.` });
      }
    }
    const effic = n.asleep_s / Math.max(1, n.wake - n.onset) * 100;
    if (n.wakeups >= 3 || effic < 85) out.push({ tone: "fair", text: `Restless night: <b>${fmt(n.wakeups)} wake-ups</b> and ${hm(n.awake_s)} awake between falling asleep and waking (efficiency ${fmt(effic)}%, 85%+ is typical).` });
    else out.push({ tone: "good", text: `Settled night: ${fmt(n.wakeups)} ${n.wakeups === 1 ? "wake-up" : "wake-ups"}, efficiency ${fmt(effic)}%.` });
    const h = new Date(n.onset * 1000).getHours();
    if (h >= 6 && h < 20) out.push({ tone: "none", text: `This sleep started at ${tm.format(n.onset * 1000)}, in the daytime. If that wasn't sleep (lying still on the sofa reads the same), the numbers above are off.` });
    if (all.length < 4) out.push({ tone: "none", text: `${all.length} ${all.length === 1 ? "night" : "nights"} recorded so far. Comparisons with your usual get better after a week.` });
    return out;
  }
  function analysis(n, all) {
    const f = findings(n, all);
    $("#sa-list").innerHTML = f.length ? f.map((x) => `<li data-tone="${x.tone}">${x.text}</li>`).join("") : `<li data-tone="none">Nothing to compare yet.</li>`;
  }

  /* ── charts: bed and wake times, time asleep vs need ── */
  function charts_(all) {
    if (!window.Chart) return;
    const last = all.slice(-30);
    const font = { family: tok("--mono"), size: 10 }, t3 = tok("--text-3"), grid = tok("--grid") || tok("--border");
    const labels = last.map((n) => dShort.format(n.wake * 1000));
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const base = { responsive: true, maintainAspectRatio: false, animation: reduced ? false : { duration: 500 },
      plugins: { legend: { display: false }, tooltip: { titleFont: font, bodyFont: font } },
      scales: { x: { grid: { display: false }, border: { display: false }, ticks: { color: t3, font, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } } } };
    const mk = (id, cfg) => { charts[id]?.destroy(); const c = document.getElementById(id); if (c) charts[id] = new Chart(c, cfg); };
    const ticksY = { color: t3, font, maxTicksLimit: 6 };
    mk("c-sleep-times", { type: "bar", data: { labels, datasets: [{ data: last.map((n) => [clockH(n.onset), clockH(n.wake)]),
      backgroundColor: tok("--m-sleep"), borderRadius: 3, borderSkipped: false, maxBarThickness: 18 }] },
      options: { ...base, plugins: { ...base.plugins, tooltip: { ...base.plugins.tooltip, callbacks: { label: (i) => ` ${clockLabel(i.raw[0])} – ${clockLabel(i.raw[1])}` } } },
        scales: { ...base.scales, y: { reverse: true, grid: { color: grid }, border: { display: false }, ticks: { ...ticksY, stepSize: 2, callback: clockLabel } } } } });
    const beds = last.map((n) => clockH(n.onset)), wakes = last.map((n) => clockH(n.wake));
    const spread = (a) => (a.length > 1 ? Math.sqrt(a.reduce((t, x) => t + (x - a.reduce((p, q) => p + q, 0) / a.length) ** 2, 0) / a.length) * 60 : null);
    $("#sb-stat").textContent = last.length > 1
      ? `Usually asleep around ${clockLabel(median(beds))}, up around ${clockLabel(median(wakes))} · bedtime varies ±${hm(spread(beds) * 60)}`
      : last.length ? `${clockLabel(beds[0])} – ${clockLabel(wakes[0])}` : "";
    mk("c-sleep-dur", { type: "bar", data: { labels, datasets: [
      { type: "bar", data: last.map((n) => +(n.asleep_s / 3600).toFixed(2)), backgroundColor: tok("--m-sleep"), borderRadius: 2, maxBarThickness: 22, order: 2 },
      { type: "line", data: last.map((n) => { const x = needFor(n); return x ? +(x / 3600).toFixed(2) : null; }), borderColor: tok("--text-3"), borderWidth: 2, borderDash: [4, 4], pointRadius: 0, spanGaps: true, order: 1 }] },
      options: { ...base, plugins: { ...base.plugins, tooltip: { ...base.plugins.tooltip, callbacks: { label: (i) => ` ${i.datasetIndex ? "Needed" : "Asleep"} ${hm(i.raw * 3600)}` } } },
        scales: { ...base.scales, y: { beginAtZero: true, grid: { color: grid }, border: { display: false }, ticks: { ...ticksY, callback: (v) => `${v} h` } } } } });
    const avg = last.length ? last.reduce((t, n) => t + n.asleep_s, 0) / last.length : null;
    $("#sd-stat").textContent = last.length ? `Average ${hm(avg)} over ${last.length} ${last.length === 1 ? "night" : "nights"}` : "No nights yet";
  }

  function render() {
    if (!DATA) return;
    const all = nightsAll();
    const n = pickNight(all);
    night(n);
    analysis(n, all);
    charts_(all);
    document.querySelectorAll(".sleep-whoop").forEach((el) => { el.hidden = !(DATA.archive?.start); });
  }
  addEventListener("vitals:data", (e) => { DATA = e.detail; render(); });
  addEventListener("vitals:period", () => render());
  new MutationObserver(() => DATA && charts_(nightsAll())).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
})();
