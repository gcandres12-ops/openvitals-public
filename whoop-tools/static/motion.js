/* Small interactions shared by every view: numbers that count to their value, text that swaps,
   a toast, a shake on form errors, a one-time confetti burst and a word-by-word title reveal.
   Everything rests under prefers-reduced-motion. Loaded before app.js and home.js as window.vitalsMotion. */
(() => {
  "use strict";
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ease = (t) => 1 - Math.pow(1 - t, 3);

  // "1,443" / "≈33.6" / "+0.3" / "−0.2" → { pre, n, dec, post }, read in the page's own locale
  const DEC = (1.1).toLocaleString()[1];
  function parse(text) {
    const m = /^([^\d]*?)(\d[\d.,  ']*)(.*)$/.exec(String(text ?? ""));
    if (!m) return null;
    const raw = m[2].replace(new RegExp(`[^\\d${DEC === "." ? "\\." : DEC}]`, "g"), "").replace(DEC, ".");
    const n = parseFloat(raw);
    if (!isFinite(n)) return null;
    const i = m[2].lastIndexOf(DEC);
    return { pre: m[1], n, dec: i < 0 ? 0 : m[2].length - i - 1, post: m[3] };
  }
  const fmt = (n, dec) => n.toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });

  // Count from what the element showed (or 0) to the new text; anything that isn't a number is just set.
  const running = new WeakMap();
  function setNum(el, text, { from, ms = 900 } = {}) {
    if (!el) return;
    const prev = el.dataset.num ?? el.textContent;
    el.dataset.num = text;
    if (prev === text && from == null) { el.textContent = text; return; }
    const to = parse(text), was = from != null ? { n: from } : parse(prev);
    cancelAnimationFrame(running.get(el));
    if (!to || still()) { el.textContent = text; return; }
    const a = was ? was.n : 0;
    if (a === to.n) { el.textContent = text; return; }
    pop(el);
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / ms);
      el.textContent = t < 1 ? to.pre + fmt(a + (to.n - a) * ease(t), to.dec) + to.post : text;
      if (t < 1) running.set(el, requestAnimationFrame(step));
    };
    running.set(el, requestAnimationFrame(step));
  }

  // Tiles rebuilt with innerHTML lose the old element, so the last value is kept by position.
  const lastByKey = new Map();
  function countIn(root, sel = ".tile__num") {
    if (!root) return;
    root.querySelectorAll(sel).forEach((el, i) => {
      const key = `${root.id}:${i}`, text = el.textContent, prev = lastByKey.get(key);
      lastByKey.set(key, text);
      if (prev === text) return;
      const p = prev != null ? parse(prev) : null;
      el.textContent = prev ?? "0";
      el.dataset.num = prev ?? "0";
      setNum(el, text, { from: p ? p.n : 0 });
    });
  }

  function pop(el) {
    if (still() || !el.animate) return;
    el.animate([{ transform: "translateY(6px) scale(0.94)", opacity: 0.2, filter: "blur(3px)" },
      { transform: "none", opacity: 1, filter: "blur(0)" }], { duration: 420, easing: "cubic-bezier(0.23,1,0.32,1)" });
  }

  // Old text slides up and out, new text comes up from below.
  const swapTok = new WeakMap();
  function swapText(el, text) {
    if (!el || el.textContent === text) return;
    if (still() || !el.animate) { el.textContent = text; return; }
    const tok = {};
    swapTok.set(el, tok);
    el.animate([{ transform: "none", opacity: 1 }, { transform: "translateY(-0.45em)", opacity: 0 }], { duration: 110, easing: "ease-in" })
      .finished.then(() => {
        if (swapTok.get(el) !== tok) return;
        el.textContent = text;
        el.animate([{ transform: "translateY(0.45em)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 220, easing: "cubic-bezier(0.23,1,0.32,1)" });
      }).catch(() => { el.textContent = text; });
  }

  // Word-by-word rise for a title; screen readers still get the whole sentence.
  function reveal(el, text) {
    if (!el) return;
    if (el.dataset.revealed === text) return;
    el.dataset.revealed = text;
    if (still()) { el.textContent = text; return; }
    el.setAttribute("aria-label", text);
    el.innerHTML = text.split(" ").map((w, i) =>
      `<span class="rv" aria-hidden="true" style="animation-delay:${i * 70}ms">${w.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))}</span>`).join(" ");
  }

  // Toasts: one stack at the bottom, newest last, each gone after a few seconds or on a tap.
  let stack;
  function toast(msg, tone = "", ms = 4200) {
    if (!msg) return;
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "toasts";
      stack.setAttribute("role", "status");
      stack.setAttribute("aria-live", "polite");
      document.body.append(stack);
    }
    const t = document.createElement("button");
    t.type = "button";
    t.className = "toast";
    if (tone) t.dataset.tone = tone;
    t.innerHTML = `<span class="toast__dot" aria-hidden="true"></span><span class="toast__msg"></span>`;
    t.querySelector(".toast__msg").textContent = msg;
    t.title = "Dismiss";
    const close = () => {
      if (t.dataset.out) return;
      t.dataset.out = "1";
      const done = () => t.remove();
      if (still() || !t.animate) return done();
      t.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(8px) scale(0.96)" }], { duration: 180, easing: "ease-in" }).finished.then(done, done);
    };
    t.addEventListener("click", close);
    stack.append(t);
    while (stack.children.length > 3) stack.firstElementChild.remove();
    setTimeout(close, ms);
  }

  function shake(el) {
    if (!el || still() || !el.animate) return;
    el.animate([{ transform: "none" }, { transform: "translateX(-7px)" }, { transform: "translateX(6px)" },
      { transform: "translateX(-4px)" }, { transform: "translateX(2px)" }, { transform: "none" }], { duration: 380, easing: "ease-out" });
  }

  // A short burst of paper from a point, on a canvas laid over the page for about a second and a half.
  function confetti(x, y, colors) {
    if (still()) return;
    const cv = document.createElement("canvas");
    cv.className = "confetti";
    cv.setAttribute("aria-hidden", "true");
    const dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = innerWidth * dpr; cv.height = innerHeight * dpr;
    document.body.append(cv);
    const g = cv.getContext("2d");
    g.scale(dpr, dpr);
    const P = Array.from({ length: 90 }, () => {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.1, v = 5 + Math.random() * 7;
      return { x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.4,
        w: 5 + Math.random() * 5, h: 3 + Math.random() * 4, c: colors[Math.floor(Math.random() * colors.length)] };
    });
    const t0 = performance.now();
    const frame = (now) => {
      const t = (now - t0) / 1600;
      g.clearRect(0, 0, innerWidth, innerHeight);
      for (const p of P) {
        p.vy += 0.28; p.vx *= 0.985; p.vy *= 0.985; p.x += p.vx; p.y += p.vy; p.r += p.vr;
        g.save(); g.globalAlpha = Math.max(0, 1 - t * t); g.translate(p.x, p.y); g.rotate(p.r);
        g.fillStyle = p.c; g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2))); g.restore();
      }
      if (t < 1) requestAnimationFrame(frame); else cv.remove();
    };
    requestAnimationFrame(frame);
  }

  // Any form error (role="alert" inside a form) shakes its form when it gets text.
  const seen = new WeakMap();
  new MutationObserver((ms) => {
    for (const m of ms) {
      const n = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const al = n?.closest?.("[role=alert]");
      const form = al?.closest("form");
      if (!form || al.hidden || !al.textContent.trim()) continue;
      const key = al.textContent;
      if (seen.get(al) === key && m.type !== "attributes") continue;
      seen.set(al, key);
      shake(form);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });

  window.vitalsMotion = { setNum, countIn, swapText, reveal, toast, shake, confetti, pop, still };
})();
