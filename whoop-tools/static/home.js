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
  let SITE = null;

  function dial(id, { frac, value, unit, sub, zone, pending }) {
    const el = document.getElementById(id);
    $(".dial__value", el).setAttribute("stroke-dasharray", `${(Math.max(0, Math.min(1, frac || 0)) * C).toFixed(1)} ${C.toFixed(1)}`);
    const M = window.vitalsMotion;
    M ? M.setNum($("[data-v]", el), value, { ms: 1000 }) : ($("[data-v]", el).textContent = value);
    $("[data-u]", el).textContent = value === "—" ? "" : unit;
    $("[data-sub]", el).textContent = sub;
    el.dataset.zone = zone || "none";
    el.toggleAttribute("data-pending", !!pending);
    el.setAttribute("aria-label", `${$(".dial__name", el).textContent}: ${value}${value === "—" ? "" : unit}. ${sub}`);
  }

  function render(h) {
    $("#home-date").textContent = dLong.format(new Date(h.date + "T12:00"));
    const hr = new Date().getHours();
    const name = (h.name || "").split(" ")[0];
    const greet = (hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening") + (name ? `, ${name}` : "");
    window.vitalsMotion ? window.vitalsMotion.reveal($("#home-title"), greet) : ($("#home-title").textContent = greet);
    $("#home-streak-n").textContent = h.streak;

    const S = h.sleep, R = h.recovery, T = h.strain;
    // a night that failed its checks (e.g. 40 minutes lying still) isn't shown as sleep
    const sleptOk = S.value != null && S.ok !== false;
    dial("dial-sleep", !sleptOk ? { value: "—", sub: S.value == null ? S.why || "No night recorded" : "No full night recorded" } : {
      frac: S.value / 100, value: fmt(S.value), unit: "%", zone: "sleep",
      sub: S.asleep_ms ? `${hshort(S.asleep_ms)} of ${hshort(S.need_ms)} needed` : "of your sleep need",
    });
    dial("dial-recovery", R.value == null
      ? { value: "—", sub: learning(R.why), pending: true }
      : { frac: R.value / 100, value: fmt(R.value), unit: "%", zone: R.zone, sub: (R.zone === "good" ? "Ready to push" : R.zone === "low" ? "Take it easy" : "Train with care") + (R.basis_note ? ` · ${R.basis_note}` : "") });
    dial("dial-strain", T.value == null ? { value: "—", sub: T.why || "No heart rate yet today" } : {
      frac: T.value / 21, value: fmt(T.value, 1), unit: "", zone: "strain",
      sub: T.ongoing ? "So far today, of 21" : "Day total, of 21",
    });
    SITE = h.site || null;   // set by an Apple Health-fed site (worker/src/hlth.js); absent on the Mac's
    $("#home-dial-note").textContent = SITE?.note || "Scores are estimated on this Mac from your strap's raw heart rate, not by WHOOP.";

    // Hours slept: the asleep time against what you needed
    $("#md-sleep").textContent = sleptOk && S.asleep_ms ? hm(S.asleep_ms) : "—";
    $("#md-sleep-sub").textContent = sleptOk && S.asleep_ms
      ? `of ${hm(S.need_ms)} needed${S.start ? ` · ${tShort.format(new Date(S.start))}–${tShort.format(new Date(S.end))}` : ""}`
      : SITE?.kind === "health" ? "Wear the band to bed; the night shows here after the morning Shortcut runs." : "Wear the strap to bed and last night shows here.";

    // Today's workouts, each with the strain it built up
    const acts = h.today_workouts || [];
    $("#md-acts").innerHTML = acts.length ? acts.map((w) => {
      const s = new Date(w.start), mins = w.secs ? Math.round(w.secs / 60) : null;
      const km = w.distance_m ? `${fmt(w.distance_m / 1000, 1)} km` : "";
      const dur = mins ? (mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`) : "";
      // WHOOP says "running"/"cycling", Strava "Run"/"Ride": one key for the dot's colour
      const sp = String(w.sport_name || "").toLowerCase();
      const kind = /run|jog|trail/.test(sp) ? "running" : /ride|cycl|bik/.test(sp) ? "cycling" : /swim/.test(sp) ? "swimming" : sp;
      return `<li class="act" data-sport="${esc(kind)}"><span class="act__dot" aria-hidden="true"></span>
        <span class="act__main"><span class="act__name">${esc(w.name || SPORT[w.sport_name] || w.sport_name)}</span><span class="act__when">${tShort.format(s)} · ${[dur, km].filter(Boolean).join(" · ")}</span></span>
        <span class="act__strain" title="Strain built up during this workout, estimated from heart rate"><b>${w.strain == null ? "—" : fmt(w.strain, 1)}</b><small>strain</small></span></li>`;
    }).join("") : `<li class="act act--empty">No workouts yet today</li>`;

    renderVitals(h.vitals);
    renderBodyAge(h.body_age);
    cheer(h);
  }

  // A green recovery gets one small burst from its dial, once a day, while Home is in view
  function cheer(h) {
    const M = window.vitalsMotion, R = h.recovery;
    if (!M || R.value == null || R.zone !== "good" || document.body.dataset.view !== "home" || document.hidden) return;
    try { if (localStorage.getItem("vitals-cheer") === h.date) return; localStorage.setItem("vitals-cheer", h.date); } catch { return; }
    const d = document.getElementById("dial-recovery").getBoundingClientRect();
    if (d.bottom < 0 || d.top > innerHeight) return;
    const css = getComputedStyle(document.documentElement);
    const col = ["--good", "--m-strain", "--m-sleep", "--fair"].map((v) => css.getPropertyValue(v).trim()).filter(Boolean);
    setTimeout(() => M.confetti(d.left + d.width / 2, d.top + d.height * 0.45, col), 700);
  }

  // Vitals from last night, each beside your usual once the strap knows it
  function renderVitals(V) {
    const el = $("#home-vitals");
    if (!el || !V) return;
    const vs = (v, u, unit, d = 0) => (v == null || u == null ? (V.usual_nights != null && u == null && v != null ? `Learning your usual · ${V.usual_nights}\u00a0of\u00a03\u00a0nights` : "") :
      `${v - u >= 0 ? "+" : "−"}${fmt(Math.abs(v - u), d)} ${unit} vs usual ${fmt(u, d)}`);
    const sk = V.skin_temp;
    const row = (label, value, unit, sub, state) => `<div class="vital5"${state ? ` data-state="${state}"` : ""}><dt>${label}</dt>
      <dd><span class="tile__num">${value}</span>${value !== "—" && unit ? `<small>${unit}</small>` : ""}</dd><p class="tile__sub">${sub || ""}</p></div>`;
    el.innerHTML = [
      row("Resting heart rate", fmt(V.rhr.value), "bpm", vs(V.rhr.value, V.rhr.usual, "bpm")),
      row("HRV", fmt(V.hrv.value), "ms", V.hrv.value == null && V.hrv.kind === "sdnn" ? "None yet today: run the Log HRV Shortcut" : vs(V.hrv.value, V.hrv.usual, "ms")),
      row("Respiratory rate", fmt(V.resp_rate.value, 1), "rpm", V.resp_rate.value == null ? V.resp_rate.why : "breaths a minute asleep"),
      // the change against your usual once it is known; until then last night's approximate value
      row("Skin temperature", sk?.dev_c != null ? `${sk.dev_c >= 0 ? "+" : "−"}${fmt(Math.abs(sk.dev_c), 1)}`
        : sk?.temp_c != null ? `≈${fmt(sk.temp_c, 1)}` : "—", "°C",
        SITE?.kind === "health" && sk?.dev_c == null && sk?.temp_c == null ? "Your band doesn't measure skin temperature"
        : !sk ? "No night recorded" : sk.status === "ok" ? "vs your usual (approximate)"
        : sk.temp_c != null ? `Approximate · learning your usual, ${sk.nights}\u00a0of\u00a03\u00a0nights`
        : sk.status === "learning" ? `Learning your usual · ${sk.nights}\u00a0of\u00a03\u00a0nights` : "Too little worn time asleep"),
      calRow(V.calories),
    ].join("");
    window.vitalsMotion?.countIn(el);
    el.querySelector("[data-body]")?.addEventListener("click", openBody);
  }

  // Body age (bodyage.py on the Mac): your age moved by each habit, a bar per factor around zero
  function renderBodyAge(B) {
    const num = $("#ba-num"), list = $("#ba-list");
    if (!num || !list) return;
    const M = window.vitalsMotion;
    if (!B) { num.textContent = "—"; $("#ba-sub").textContent = "Not available"; list.innerHTML = ""; return; }
    if (!B.ready) {
      num.textContent = "—"; $("#ba-unit").textContent = "";
      $("#ba-sub").innerHTML = B.age == null
        ? `<button type="button" class="linkbtn" data-body>Add your year of birth<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6h7M6.5 3l3 3-3 3"/></svg></button> to get one`
        : esc(B.why || "Learning");
      $("#ba-sub [data-body]")?.addEventListener("click", openBody);
    } else {
      M ? M.setNum(num, fmt(B.body_age, 1), { ms: 1000 }) : (num.textContent = fmt(B.body_age, 1));
      $("#ba-unit").textContent = "years";
      const d = B.delta;
      $("#ba-orb-wrap").dataset.dir = d > 0.05 ? "old" : "young";
      $("#ba-sub").innerHTML = Math.abs(d) < 0.1 ? `The same as your age, ${fmt(B.age)}`
        : `<b data-dir="${d < 0 ? "young" : "old"}">${fmt(Math.abs(d), 1)} years ${d < 0 ? "younger" : "older"}</b> than your age, ${fmt(B.age)}`;
    }
    const CAP = 4.5;
    list.innerHTML = (B.factors || []).map((f) => {
      const y = f.years;
      const w = y == null ? 0 : Math.min(50, (Math.abs(y) / CAP) * 50);
      const dir = y == null ? "" : y < -0.05 ? "young" : y > 0.05 ? "old" : "even";
      const ys = y == null ? "" : Math.abs(y) < 0.05 ? "0.0" : `${y < 0 ? "−" : "+"}${fmt(Math.abs(y), 1)}`;
      return `<li class="baf"${f.ok ? ` data-dir="${dir}"` : ' data-state="learning"'}>
        <span class="baf__name">${esc(f.name)}</span>
        <span class="baf__val">${f.ok ? esc(f.value) : esc("Learning: " + f.learning)}</span>
        <span class="baf__yrs">${f.ok ? `${ys}<small>y</small>` : ""}</span>
        <span class="baf__bar" aria-hidden="true"><i style="${y == null ? "" : y < 0 ? `right:50%;width:${w}%` : `left:50%;width:${w}%`}"></i></span>
        ${f.sub && f.ok ? `<span class="baf__sub">${esc(f.sub)}</span>` : ""}
      </li>`;
    }).join("");
    list.setAttribute("aria-label", "What moves your body age: " + (B.factors || []).map((f) =>
      `${f.name} ${f.ok ? `${f.value}, ${f.years > 0 ? "plus" : "minus"} ${fmt(Math.abs(f.years), 1)} years` : "still learning"}`).join("; "));
  }

  // Calories burned today (energy.py on the Mac, from heart rate and your body data)
  function calRow(K) {
    if (!K) return "";
    const sub = K.value != null ? (K.so_far ? "burned so far today, from heart rate" : "burned today, estimated from heart rate")
      : K.setup ? `<button type="button" class="linkbtn" data-body>Add your body data<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6h7M6.5 3l3 3-3 3"/></svg></button> to estimate it` : esc(K.why || "");
    // resting and active (heart rate above resting) side by side, so the full-width row has a reason
    const act = K.value != null && K.active != null ? Math.min(K.active, K.value) : null;
    const split = act == null ? "" : `<div class="kc" role="img" aria-label="${fmt(K.value - act)} kcal resting, ${fmt(act)} kcal active">
        <span class="kc__bar"><span class="kc__rest" style="flex:${K.value - act}"></span><span class="kc__act" style="flex:${act}"></span></span>
        <span class="kc__key"><span><i class="kc__rest"></i>Resting <b>${fmt(K.value - act)}</b></span><span><i class="kc__act"></i>Active <b>${fmt(act)}</b></span></span></div>`;
    return `<div class="vital5 vital5--cal"${K.value == null ? ' data-state="na"' : ""}><dt>Calories</dt>
      <dd><span class="tile__num">${K.value == null ? "—" : fmt(K.value)}</span>${K.value != null ? "<small>kcal</small>" : ""}</dd><p class="tile__sub">${sub}</p>${split}</div>`;
  }

  let bodyDlg = null;
  function openBody(prefill) {
    if (!bodyDlg) {
      bodyDlg = document.createElement("dialog");
      bodyDlg.className = "bd";
      bodyDlg.setAttribute("aria-labelledby", "bd-h");
      bodyDlg.innerHTML = `<form method="dialog" class="bd__form" novalidate>
          <h2 id="bd-h" class="bd__title">About you</h2>
          <p class="bd__lead">${SITE?.kind === "health" ? "Your name is for the greeting. Calories and body age need the rest. All of it is kept in this site's own database." : "Your name is for the greeting, here and on the phone site. Calories and body age need the rest, which stays on this Mac; the phone site only gets what is worked out from it."}</p>
          <label class="bd__f"><span>Name</span><input name="first_name" type="text" autocomplete="given-name" maxlength="40" placeholder="Optional, for the greeting"></label>
          <label class="bd__f"><span>Sex</span><select name="sex" required><option value="">Choose</option><option value="male">Male</option><option value="female">Female</option></select></label>
          <label class="bd__f"><span>Weight</span><span class="bd__in"><input name="weight_kg" type="number" inputmode="decimal" autocomplete="off" min="25" max="300" step="0.1" required><em>kg</em></span></label>
          <label class="bd__f"><span>Height</span><span class="bd__in"><input name="height_cm" type="number" inputmode="numeric" autocomplete="off" min="100" max="250" step="1" required><em>cm</em></span></label>
          <label class="bd__f"><span>Year of birth</span><input name="birth_year" type="number" inputmode="numeric" autocomplete="bday-year" min="1900" max="${new Date().getFullYear() - 10}" step="1" required></label>
          <p class="bd__err" role="alert" hidden></p>
          <div class="bd__actions"><button type="button" class="btn" value="cancel">Cancel</button><button type="submit" class="btn btn--primary">Save</button></div>
        </form>`;
      document.body.append(bodyDlg);
      const f = bodyDlg.querySelector("form"), err = bodyDlg.querySelector(".bd__err");
      bodyDlg.querySelector('[value="cancel"]').addEventListener("click", () => bodyDlg.close());
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        err.hidden = true;
        if (!f.checkValidity()) { err.textContent = "Fill in sex, weight, height and year of birth, within sensible ranges."; err.hidden = false; return; }
        const body = Object.fromEntries(new FormData(f));
        await (window.vitalsBusy || ((b, fn) => fn()))(e.submitter, async () => { try {
          const r = await fetch("/api/body", { method: "POST", headers: { "X-Vitals": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
          if (r.status === 404) throw new Error("Open the dashboard on your Mac to add this: it stays there.");
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || "Couldn't save.");
          bodyDlg.close();
          window.vitalsMotion?.toast("Saved. Calories update in a moment.", "ok");
          dispatchEvent(new CustomEvent("vitals:body"));
          load();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; } });
      });
    }
    if (prefill && typeof prefill === "object") {
      for (const [k, v] of Object.entries(prefill)) { const f = bodyDlg.querySelector(`[name="${k}"]`); if (f && v != null) f.value = v; }
    }
    bodyDlg.showModal();
  }

  window.vitalsOpenBody = openBody;   // Profile's "Edit body data" opens the same dialog

  async function load() {
    try {
      const h = await fetch("/api/home", { cache: "no-store" });
      if (h.ok) render(await h.json());
    } catch { /* the Cloudflare copy has no /api/home: Home keeps its dashes */ }
  }

  // The + button opens the Add workout form, whichever view is showing.
  const dlg = document.getElementById("wo-dialog");
  if (dlg) document.body.appendChild(dlg);

  addEventListener("hashchange", () => { if (document.body.dataset.view === "home") load(); });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
  setInterval(() => { if (document.body.dataset.view === "home" && !document.hidden) load(); }, 15000);
})();
