/* Home: Sleep, Recovery and Strain dials, health monitor, my day, training load. Reads /api/home and /api/training. */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const C = 2 * Math.PI * 50;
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
    dial("dial-sleep", S.value == null ? { value: "—", sub: S.why || "No night recorded" } : {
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

    const live = h.live.fresh && h.live.hr;
    $("#hm-hr").textContent = live ? h.live.hr : "—";
    $("#hm-hr-sub").textContent = live ? "Live from the strap" : h.today.avg ? `Today ${h.today.min}–${h.today.max} bpm` : "Strap not streaming";
    document.querySelector(".tile--hr").toggleAttribute("data-live", !!live);
    $("#hm-rhr").textContent = fmt(h.night?.rhr);
    $("#hm-hrv").textContent = fmt(h.night?.hrv);
    $("#hm-bat").textContent = fmt(h.battery);

    $("#md-sleep").textContent = h.night ? h.night.headline.replace(/^You slept /, "").replace(/\.$/, "") : "—";
    $("#md-sleep-sub").textContent = h.night ? h.night.detail : "Wear the strap to bed and last night shows here.";
    $("#md-acts").innerHTML = h.workouts.length ? h.workouts.map((w) => {
      const s = new Date(w.start), mins = w.end ? Math.round((new Date(w.end) - s) / 60000) : null;
      const km = w.distance_m ? `${fmt(w.distance_m / 1000, 1)} km` : "";
      const dur = mins ? (mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`) : "";
      return `<li class="act" data-sport="${w.sport_name}"><span class="act__dot" aria-hidden="true"></span>
        <span class="act__main"><span class="act__name">${SPORT[w.sport_name] || w.sport_name}</span><span class="act__when">${dDay.format(s)} · ${tShort.format(s)}</span></span>
        <span class="act__stat">${[km, dur].filter(Boolean).join(" · ")}</span></li>`;
    }).join("") : `<li class="act act--empty">No workouts yet</li>`;
  }

  const ZONE = { easing: "fair", steady: "good", building: "fair", spike: "low" };
  function renderLoad(d) {
    const L = d?.load;
    if (!L) return;
    $("#mp-ratio").textContent = L.ratio == null ? "—" : fmt(L.ratio, 2);
    $("#mp-chip").dataset.zone = ZONE[L.zone] || "none";
    $("#mp-chip-text").textContent = L.zone_label;
    $("#mp-sub").textContent = `${fmt(L.acute)} effort this week vs ${fmt(L.chronic)} a week on average`;
    const pos = L.ratio == null ? null : Math.max(0, Math.min(1, (L.ratio - 0.5) / 1.5));
    const mark = $("#mp-mark");
    mark.hidden = pos == null;
    if (pos != null) mark.style.left = `${(pos * 100).toFixed(1)}%`;
  }

  async function load() {
    try {
      const [h, t] = await Promise.all([fetch("/api/home", { cache: "no-store" }), fetch("/api/training", { cache: "no-store" })]);
      if (h.ok) render(await h.json());
      if (t.ok) renderLoad(await t.json());
    } catch { /* the Cloudflare copy has no /api/home: Home keeps its dashes */ }
  }

  // Recovery opens the Day page on today, not on the last archive day.
  document.getElementById("dial-recovery")?.addEventListener("click", (e) => {
    const d = new Date(), k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    if (!window.VITALS?.setDate) return;          // let the link work as it is
    e.preventDefault();
    window.VITALS.setDate(k);
    location.hash = "#overview";
  });

  // The + button opens the Add workout form, whichever view is showing.
  const dlg = document.getElementById("wo-dialog");
  if (dlg) document.body.appendChild(dlg);
  document.getElementById("tab-add")?.addEventListener("click", () => document.getElementById("wo-add-btn")?.click());

  addEventListener("hashchange", () => { if (document.body.dataset.view === "home") load(); });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  setInterval(() => { if (document.body.dataset.view === "home" && !document.hidden) load(); }, 15000);
})();
