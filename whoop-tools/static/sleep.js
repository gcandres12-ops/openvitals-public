/* Sleep page: the night's timeline (asleep, awake, strap off), what stands out, bed and wake
   times, and time asleep against need. Reads DATA.nights (sleep.py: from the strap's movement and
   heart rate) and the strap's sleep estimates (need) from the "vitals:data" event; follows the
   date picker through "vitals:period". Sleep stages are an estimate and the page says so. */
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
    if (n.trace) return hypno(n, host);
    // only the night itself, falling asleep to getting up
    const segs = (n.segs.length ? n.segs : [[n.onset, n.wake, "s"]])
      .filter(([s, e]) => e > n.onset && s < n.wake).map(([s, e, k]) => [Math.max(s, n.onset), Math.min(e, n.wake), k]);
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

  /* ── the night as stages with heart rate on top (sleep.py trace: per minute, stages estimated) ── */
  const STAGES = [            // top to bottom, as sleep apps draw them
    { k: "w", name: "Awake", v: "--st-awake" },
    { k: "r", name: "REM", v: "--st-rem" },
    { k: "l", name: "Light", v: "--st-light" },
    { k: "d", name: "Deep", v: "--st-deep" },
  ];
  const ROW = Object.fromEntries(STAGES.map((s, i) => [s.k, i]));
  let focus = null, showHr = true;

  function numbers(n) {
    const need = needFor(n), perf = perfFor(n), inBed = n.wake - n.onset;
    return `<dl class="sn__nums">
        <div><dt>Time asleep</dt><dd><span class="sn__big">${hm(n.asleep_s)}</span></dd><p>${need ? `of ${hm(need)} needed${perf != null ? ` · ${fmt(perf)}%` : ""}` : "need: learning"}</p></div>
        <div><dt>Fell asleep</dt><dd><span class="sn__big">${tm.format(n.onset * 1000)}</span></dd><p>woke up ${tm.format(n.wake * 1000)}</p></div>
        <div><dt>Awake in the night</dt><dd><span class="sn__big">${hm(n.awake_s)}</span></dd><p>${fmt(n.wakeups)} ${n.wakeups === 1 ? "wake-up" : "wake-ups"} of 5+ min</p></div>
        <div><dt>Efficiency</dt><dd><span class="sn__big">${fmt(n.asleep_s / Math.max(1, inBed) * 100)}</span><small>%</small></dd><p>asleep of ${hm(inBed)} from sleep to waking</p></div>
        <div><dt>Lowest heart rate</dt><dd><span class="sn__big">${fmt(n._hrMin)}</span><small>bpm</small></dd><p>${n._hrMinAt ? `at ${tm.format(n._hrMinAt)}` : ""}</p></div>
        <div><dt>Heart overnight</dt><dd><span class="sn__big">${fmt(n.rhr)}</span><small>bpm</small></dd><p>${n.hrv ? `resting · HRV ${fmt(n.hrv)} ms` : "resting"}</p></div>
      </dl>`;
  }

  function hypno(n, host) {
    let tr;
    try { tr = JSON.parse(n.trace); } catch { tr = null; }
    if (!tr?.st) return;
    // only the night itself, falling asleep to getting up: the hour either side isn't drawn
    const i0 = Math.max(0, Math.round((n.onset - tr.t0) / tr.step)), i1 = Math.min(tr.st.length, Math.round((n.wake - tr.t0) / tr.step));
    if (i1 > i0) tr = { ...tr, t0: tr.t0 + i0 * tr.step, st: tr.st.slice(i0, i1), hr: tr.hr.slice(i0, i1) };
    const t0 = tr.t0 * 1000, step = tr.step * 1000, L = tr.st.length;
    const at = (i) => t0 + i * step;
    // runs of one stage
    const runs = [];
    for (let i = 0; i < L; i++) {
      const k = tr.st[i];
      if (runs.length && runs.at(-1).k === k) runs.at(-1).e = i + 1; else runs.push({ k, s: i, e: i + 1 });
    }
    // time in each stage between falling asleep and waking
    const tot = { w: 0, r: 0, l: 0, d: 0 };
    for (let i = 0; i < L; i++) { const t = at(i) / 1000; if (t >= n.onset && t < n.wake && tot[tr.st[i]] != null) tot[tr.st[i]] += 60; }
    const asleep = tot.r + tot.l + tot.d || 1;
    // the line is a 5-minute average (centred), so the trend reads through minute-to-minute noise;
    // a minute with no reading stays a gap
    const smooth = tr.hr.map((h, i) => {
      if (h == null) return null;
      const w = tr.hr.slice(Math.max(0, i - 2), i + 3).filter((x) => x != null);
      return Math.round(w.reduce((s, x) => s + x, 0) / w.length);
    });
    const hrPts = smooth.map((h, i) => ({ x: at(i) + step / 2, y: h }));
    const hv = tr.hr.map((h, i) => [h, i]).filter(([h, i]) => h != null && at(i) / 1000 >= n.onset && at(i) / 1000 < n.wake);
    const lo = hv.reduce((m, x) => (m && m[0] <= x[0] ? m : x), null);
    n._hrMin = lo?.[0]; n._hrMinAt = lo ? at(lo[1]) : null;

    host.innerHTML = `
      <div class="hy__key" role="group" aria-label="Stages: tap one to highlight it">
        ${STAGES.map((s) => `<button type="button" class="hy__chip" data-k="${s.k}" aria-pressed="${focus === s.k}" style="--c:var(${s.v})">
          <span class="hy__sw"></span><span class="hy__nm">${s.name}</span><span class="hy__v">${hm(tot[s.k])}</span><span class="hy__p">${s.k === "w" ? "" : `${Math.round(tot[s.k] / asleep * 100)}%`}</span></button>`).join("")}
        <button type="button" class="hy__chip hy__chip--hr" data-hr aria-pressed="${showHr}" style="--c:var(--m-hr-ui)"><span class="hy__ln"></span><span class="hy__nm">Heart rate, 5-min average</span></button>
      </div>
      <div class="hy__chart"><canvas id="c-hypno" role="img" aria-label="Sleep stages and heart rate, ${tm.format(n.onset * 1000)} to ${tm.format(n.wake * 1000)}. Asleep ${hm(n.asleep_s)}: light ${hm(tot.l)}, deep ${hm(tot.d)}, REM ${hm(tot.r)}; awake ${hm(tot.w)}."></canvas></div>
      <p class="hy__note">Light, deep and REM are estimated from your heart rate, how steady it is, and movement: the strap can't read brain waves, which is how a sleep lab tells them apart. When they happen follows your data; how much deep and REM is set to what typical adult nights show, so compare their timing, not their totals, from night to night. Asleep and awake are measured.</p>
      ${numbers(n)}`;

    const C = Object.fromEntries(STAGES.map((s) => [s.k, tok(s.v)]));
    const font = { family: tok("--mono") || getComputedStyle(document.body).fontFamily, size: 10.5 };
    const hrVals = smooth.filter((h) => h != null).concat(n._hrMin != null ? [n._hrMin] : []);
    const hrMin = Math.min(...hrVals), hrMax = Math.max(...hrVals);
    // the stage rows take the whole plot; heart rate is drawn over them on its own scale
    const bands = {
      id: "bands",
      beforeDatasetsDraw(ch) {
        const { ctx, chartArea: a, scales: { x } } = ch;
        const rowH = (a.bottom - a.top) / STAGES.length;
        ctx.save();
        STAGES.forEach((s, i) => {                   // row guides and names
          ctx.fillStyle = i % 2 ? "transparent" : tok("--dot");
          ctx.fillRect(a.left, a.top + i * rowH, a.right - a.left, rowH);
          ctx.fillStyle = focus && focus !== s.k ? tok("--text-3") : tok("--text-2");
          ctx.font = `600 ${font.size}px ${font.family}`; ctx.textAlign = "right"; ctx.textBaseline = "middle";
          ctx.fillText(s.name.toUpperCase(), a.left - 10, a.top + (i + .5) * rowH);
        });
        let prev = null;
        for (const r of runs) {
          if (!(r.k in ROW)) { prev = null; continue; }
          const x1 = x.getPixelForValue(at(r.s)), x2 = x.getPixelForValue(at(r.e));
          const row = ROW[r.k], y = a.top + row * rowH + rowH * .18, h = rowH * .64;
          const dim = focus && focus !== r.k;
          // a thin line joins each block to the next, so the night reads as one path
          if (prev) {
            ctx.strokeStyle = tok("--border-strong") || tok("--text-3"); ctx.lineWidth = 1; ctx.globalAlpha = focus ? .25 : .6;
            const py = a.top + (ROW[prev.k] + .5) * rowH, ny = a.top + (row + .5) * rowH;
            ctx.beginPath(); ctx.moveTo(x1, py); ctx.lineTo(x1, ny); ctx.stroke();
          }
          ctx.globalAlpha = dim ? .18 : 1;
          ctx.fillStyle = C[r.k];
          ctx.beginPath(); ctx.roundRect(x1, y, Math.max(1.5, x2 - x1), h, Math.min(4, (x2 - x1) / 2)); ctx.fill();
          prev = r;
        }
        // fell asleep / woke up
        ctx.globalAlpha = 1; ctx.strokeStyle = tok("--text-2"); ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
        for (const t of [n.onset, n.wake]) { const px = x.getPixelForValue(t * 1000); ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke(); }
        ctx.restore();
      },
    };
    const cross = {
      id: "cross",
      afterDatasetsDraw(ch) {
        const act = ch.tooltip?.getActiveElements?.() || [];
        if (!act.length) return;
        const { ctx, chartArea: a } = ch, px = act[0].element.x;
        ctx.save(); ctx.strokeStyle = tok("--text"); ctx.globalAlpha = .5; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke(); ctx.restore();
      },
    };
    // the night's lowest heart rate (the same minute as "Lowest heart rate" below the graph)
    const low = {
      id: "low",
      afterDatasetsDraw(ch) {
        if (!showHr || n._hrMinAt == null || n._hrMin == null) return;
        const { ctx, chartArea: a, scales: { x, hr } } = ch;
        const px = x.getPixelForValue(n._hrMinAt + step / 2), py = hr.getPixelForValue(n._hrMin);
        const c = tok("--m-hr-ui");
        ctx.save();
        ctx.fillStyle = c; ctx.strokeStyle = tok("--surface"); ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(px, py, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        const label = `Lowest ${n._hrMin} bpm · ${tm.format(n._hrMinAt)}`;
        ctx.font = `600 ${font.size}px ${font.family}`; ctx.textBaseline = "top";
        const w = ctx.measureText(label).width;
        // beside the dot, kept inside the plot (the stage names sit left of it)
        ctx.textAlign = "left";
        const tx = Math.max(a.left + 2, Math.min(px + 8, a.right - w - 2)), ty = Math.min(py + 6, a.bottom - font.size - 2);
        ctx.lineWidth = 3; ctx.strokeStyle = tok("--surface"); ctx.strokeText(label, tx, ty);
        ctx.fillStyle = tok("--m-hr-text") || c; ctx.fillText(label, tx, ty);
        ctx.restore();
      },
    };
    charts.hypno?.destroy();
    charts.hypno = new Chart($("#c-hypno"), {
      type: "line",
      data: { datasets: [{ data: hrPts, yAxisID: "hr", hidden: !showHr, spanGaps: 3 * step, borderColor: tok("--m-hr-ui"), borderWidth: 1.6, tension: .3,
        pointRadius: 0, pointHoverRadius: 4, pointHoverBackgroundColor: tok("--m-hr-ui"), pointHoverBorderColor: tok("--surface"), pointHoverBorderWidth: 2 }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, normalized: true,
        layout: { padding: { left: 58 } },
        interaction: { mode: "index", axis: "x", intersect: false },
        events: ["mousemove", "mouseout", "click", "touchstart", "touchmove", "touchend"],
        plugins: { legend: { display: false }, tooltip: {
          backgroundColor: tok("--surface"), borderColor: tok("--border-strong"), borderWidth: 1, titleColor: tok("--text"), bodyColor: tok("--text-2"),
          padding: 10, displayColors: false, caretSize: 0,
          callbacks: {
            title: (it) => tm.format(it[0].parsed.x - step / 2),
            label: (it) => {
              const i = it.dataIndex, k = tr.st[i], s = STAGES.find((x) => x.k === k);
              const r = runs.find((r) => i >= r.s && i < r.e);
              return [`${s ? s.name : "No data"}${r && s ? ` · ${hm((r.e - r.s) * 60)} (${tm.format(at(r.s))}–${tm.format(at(r.e))})` : ""}`,
                      tr.hr[i] != null ? `Heart rate ${tr.hr[i]} bpm · 5-min average ${smooth[i]}` : "Heart rate: no reading"];
            },
          } } },
        scales: {
          x: { type: "linear", min: t0, max: at(L), grid: { display: false }, border: { color: tok("--grid") },
            afterBuildTicks: (ax) => { const out = [], d = new Date(t0); d.setMinutes(0, 0, 0);
              const every = innerWidth < 600 ? 2 : 1;
              for (let t = +d + 36e5; t < at(L); t += 36e5) if (new Date(t).getHours() % every === 0) out.push({ value: t });
              ax.ticks = out; },
            ticks: { color: tok("--text-3"), font, maxRotation: 0, autoSkip: false, callback: (v) => tm.format(v) } },
          hr: { position: "right", min: Math.floor((hrMin - 4) / 5) * 5, max: Math.ceil((hrMax + 4) / 5) * 5, display: showHr,
            grid: { display: false }, border: { display: false },
            ticks: { color: tok("--m-hr-text") || tok("--text-3"), font, maxTicksLimit: 5, callback: (v) => `${v}` } },
        },
      },
      plugins: [bands, cross, low],
    });

    host.querySelectorAll(".hy__chip[data-k]").forEach((b) => b.addEventListener("click", () => {
      focus = focus === b.dataset.k ? null : b.dataset.k;
      host.querySelectorAll(".hy__chip[data-k]").forEach((x) => x.setAttribute("aria-pressed", String(focus === x.dataset.k)));
      charts.hypno.update("none");
    }));
    host.querySelector(".hy__chip[data-hr]").addEventListener("click", (e) => {
      showHr = !showHr; e.currentTarget.setAttribute("aria-pressed", String(showHr));
      charts.hypno.data.datasets[0].hidden = !showHr; charts.hypno.options.scales.hr.display = showHr; charts.hypno.update("none");
    });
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
  new MutationObserver(() => DATA && render()).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
})();
