/* Home: Sleep, Recovery and Strain dials, today (hours slept, workouts with strain) and last night's vitals. Reads /api/home.
   The live heart rate and Stress cards are drawn by app.js and stress.js. */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const C = 2 * Math.PI * 50;
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  const fmt = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const hshort = (ms) => { const m = Math.round(ms / 60000); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };
  // "learning your usual: 0 of 3 strap nights" → "Learning: 0 of 3 nights"
  const learning = (why) => {
    const m = /(\d+) of (\d+)/.exec(why || "");
    return m ? `Learning: ${m[1]} of ${m[2]} nights` : why ? why.charAt(0).toUpperCase() + why.slice(1) : "Not ready yet";
  };
  const hm = (ms) => { const m = Math.round(ms / 60000); return `${Math.floor(m / 60)} h ${m % 60} min`; };
  const tShort = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
  const dLong = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
  const SPORT = { running: "Run", cycling: "Ride", swimming: "Swim" };

  function dial(id, { frac, value, unit, sub, zone, pending }) {
    const el = document.getElementById(id);
    $(".dial__value", el).setAttribute("stroke-dasharray", `${(Math.max(0, Math.min(1, frac || 0)) * C).toFixed(1)} ${C.toFixed(1)}`);
    $("[data-v]", el).textContent = value;
    $("[data-u]", el).textContent = value === "—" ? "" : unit;
    $("[data-sub]", el).textContent = sub;
    el.dataset.zone = zone || "none";
    el.toggleAttribute("data-pending", !!pending);
    el.setAttribute("aria-label", `${$(".dial__name", el).textContent}: ${value}${value === "—" ? "" : unit}. ${sub}`);
  }

  function render(h) {
    $("#home-date").textContent = dLong.format(new Date(h.date + "T12:00"));
    const hr = new Date().getHours();
    $("#home-title").textContent = hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
    $("#home-streak-n").textContent = h.streak;
    const name = document.getElementById("avatar")?.textContent;
    if (name && name !== "·") $("#home-avatar").textContent = name;

    const S = h.sleep, R = h.recovery, T = h.strain;
    // a night that failed its checks (e.g. 40 minutes lying still) isn't shown as sleep
    const sleptOk = S.value != null && S.ok !== false;
    dial("dial-sleep", !sleptOk ? { value: "—", sub: S.value == null ? S.why || "No night recorded" : "No full night recorded" } : {
      frac: S.value / 100, value: fmt(S.value), unit: "%", zone: "sleep",
      sub: S.asleep_ms ? `${hshort(S.asleep_ms)} of ${hshort(S.need_ms)} needed` : "of your sleep need",
    });
    dial("dial-recovery", R.value == null
      ? { value: "—", sub: learning(R.why), pending: true }
      : { frac: R.value / 100, value: fmt(R.value), unit: "%", zone: R.zone, sub: R.zone === "good" ? "Ready to push" : R.zone === "low" ? "Take it easy" : "Train with care" });
    dial("dial-strain", T.value == null ? { value: "—", sub: T.why || "No heart rate yet today" } : {
      frac: T.value / 21, value: fmt(T.value, 1), unit: "", zone: "strain",
      sub: T.ongoing ? "So far today, of 21" : "Day total, of 21",
    });
    $("#home-dial-note").textContent = "Scores are estimated on this Mac from your strap's raw heart rate, not by WHOOP.";

    // Hours slept: the asleep time against what you needed
    $("#md-sleep").textContent = sleptOk && S.asleep_ms ? hm(S.asleep_ms) : "—";
    $("#md-sleep-sub").textContent = sleptOk && S.asleep_ms
      ? `of ${hm(S.need_ms)} needed${S.start ? ` · ${tShort.format(new Date(S.start))}–${tShort.format(new Date(S.end))}` : ""}`
      : "Wear the strap to bed and last night shows here.";

    // Today's workouts, each with the strain it built up
    const acts = h.today_workouts || [];
    $("#md-acts").innerHTML = acts.length ? acts.map((w) => {
      const s = new Date(w.start), mins = w.secs ? Math.round(w.secs / 60) : null;
      const km = w.distance_m ? `${fmt(w.distance_m / 1000, 1)} km` : "";
      const dur = mins ? (mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`) : "";
      return `<li class="act" data-sport="${esc(w.sport_name)}"><span class="act__dot" aria-hidden="true"></span>
        <span class="act__main"><span class="act__name">${esc(w.name || SPORT[w.sport_name] || w.sport_name)}</span><span class="act__when">${tShort.format(s)} · ${[dur, km].filter(Boolean).join(" · ")}</span></span>
        <span class="act__strain" title="Strain built up during this workout, estimated from heart rate"><b>${w.strain == null ? "—" : fmt(w.strain, 1)}</b><small>strain</small></span></li>`;
    }).join("") : `<li class="act act--empty">No workouts yet today</li>`;

    renderVitals(h.vitals);
  }

  // Vitals from last night, each beside your usual once the strap knows it
  function renderVitals(V) {
    const el = $("#home-vitals");
    if (!el || !V) return;
    const vs = (v, u, unit, d = 0) => (v == null || u == null ? (V.usual_nights != null && u == null && v != null ? `Learning your usual · ${V.usual_nights} of 3 nights` : "") :
      `${v - u >= 0 ? "+" : "−"}${fmt(Math.abs(v - u), d)} ${unit} vs usual ${fmt(u, d)}`);
    const sk = V.skin_temp;
    const row = (label, value, unit, sub, state) => `<div class="vital5"${state ? ` data-state="${state}"` : ""}><dt>${label}</dt>
      <dd><span class="tile__num">${value}</span>${value !== "—" && unit ? `<small>${unit}</small>` : ""}</dd><p class="tile__sub">${sub || ""}</p></div>`;
    el.innerHTML = [
      row("Resting heart rate", fmt(V.rhr.value), "bpm", vs(V.rhr.value, V.rhr.usual, "bpm")),
      row("HRV", fmt(V.hrv.value), "ms", vs(V.hrv.value, V.hrv.usual, "ms")),
      row("Respiratory rate", fmt(V.resp_rate.value, 1), "rpm", V.resp_rate.value == null ? V.resp_rate.why : "breaths a minute asleep"),
      row("Skin temperature", sk?.dev_c == null ? "—" : `${sk.dev_c >= 0 ? "+" : "−"}${fmt(Math.abs(sk.dev_c), 1)}`, "°C",
        !sk ? "No night recorded" : sk.status === "ok" ? "vs your usual (approximate)" : sk.status === "learning" ? `Learning your usual · ${sk.nights} of 3 nights` : "Too little worn time asleep"),
      row("Blood oxygen", "—", "%", V.spo2.why, "na"),
    ].join("");
  }

  async function load() {
    try {
      const h = await fetch("/api/home", { cache: "no-store" });
      if (h.ok) render(await h.json());
    } catch { /* the Cloudflare copy has no /api/home: Home keeps its dashes */ }
  }

  // The + button opens the Add workout form, whichever view is showing.
  const dlg = document.getElementById("wo-dialog");
  if (dlg) document.body.appendChild(dlg);
  document.getElementById("tab-add")?.addEventListener("click", () => document.getElementById("wo-add-btn")?.click());

  addEventListener("hashchange", () => { if (document.body.dataset.view === "home") load(); });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  setInterval(() => { if (document.body.dataset.view === "home" && !document.hidden) load(); }, 15000);
})();
