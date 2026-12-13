/* Body age orb: a slowly turning globe of points with dots running round it on tilted orbits,
   drawn in 2D canvas with a simple perspective projection (no 3D library). Green when your body
   age is under your age, red when over. Stops when off screen; one still frame under reduced motion.
   Pointer: the globe tilts toward it, nearby dots ease aside, the number follows a little;
   a click sends a pulse out. */
(() => {
  const cv = document.getElementById("ba-orb");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const N = 520, GOLD = Math.PI * (3 - Math.sqrt(5));
  const pts = Array.from({ length: N }, (_, i) => {
    const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), t = GOLD * i;
    return [Math.cos(t) * r, y, Math.sin(t) * r];
  });
  // three tilted orbits, dots spaced along each, running at their own speed
  const orbits = [
    { tilt: 0.35, yaw: 0.0, r: 1.32, n: 18, speed: 0.42 },
    { tilt: -0.9, yaw: 1.1, r: 1.22, n: 14, speed: -0.3 },
    { tilt: 1.25, yaw: 2.3, r: 1.42, n: 10, speed: 0.22 },
  ];
  let W = 0, H = 0, dpr = 1, raf = 0, seen = true, t0 = performance.now(), colour = [74, 222, 128];
  // pointer: where it is over the orb (-1..1), eased; a click sends a pulse out through the dots
  const wrap = cv.closest(".ba__orb");
  const P = { x: 0, y: 0, ex: 0, ey: 0, px: -1e4, py: -1e4, on: 0, eon: 0, pulse: 0, spin: 0 };
  wrap.addEventListener("pointermove", (e) => {
    const b = wrap.getBoundingClientRect();
    P.px = e.clientX - b.left; P.py = e.clientY - b.top;
    P.x = (P.px / b.width) * 2 - 1; P.y = (P.py / b.height) * 2 - 1; P.on = 1;
  });
  wrap.addEventListener("pointerleave", () => { P.x = P.y = 0; P.on = 0; P.px = P.py = -1e4; });
  wrap.addEventListener("pointerdown", () => { P.pulse = 1; });

  function size() {
    dpr = Math.min(2, devicePixelRatio || 1);
    const b = cv.getBoundingClientRect();
    W = b.width; H = b.height;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function readColour() {
    const dir = cv.closest(".ba__orb")?.dataset.dir;
    const v = getComputedStyle(cv).getPropertyValue(dir === "old" ? "--low" : "--good").trim();
    const m = /#([0-9a-f]{6})/i.exec(v);
    if (m) colour = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    else { const r = /(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(v); if (r) colour = [+r[1], +r[2], +r[3]]; }
  }
  const rgba = (a) => `rgba(${colour[0]},${colour[1]},${colour[2]},${a.toFixed(3)})`;

  function frame(now) {
    const t = (now - t0) / 1000;
    // ease toward the pointer; spin faster while it is over the orb
    P.ex += (P.x - P.ex) * 0.08; P.ey += (P.y - P.ey) * 0.08; P.eon += (P.on - P.eon) * 0.06;
    P.spin += 0.003 + 0.002 * P.eon; P.pulse *= 0.94;
    wrap.style.setProperty("--px", P.ex.toFixed(3)); wrap.style.setProperty("--py", P.ey.toFixed(3));
    wrap.style.setProperty("--on", P.eon.toFixed(3));
    ctx.clearRect(0, 0, W, H);
    const R = Math.min(W, H) * 0.3, cx = W / 2, cy = H / 2, F = 3.2;
    const ay = P.spin + P.ex * 0.6, ax = -0.38 + P.ey * 0.4;
    const cy_ = Math.cos(ay), sy = Math.sin(ay), cx_ = Math.cos(ax), sx = Math.sin(ax);
    const proj = (x, y, z) => {
      const x1 = x * cy_ + z * sy, z1 = -x * sy + z * cy_;           // turn about the vertical
      const y2 = y * cx_ - z1 * sx, z2 = y * sx + z1 * cx_;          // tip towards you
      const k = F / (F + z2) * (1 + P.pulse * 0.15);
      let X = cx + x1 * R * k, Y = cy + y2 * R * k, glow = 0;
      // dots near the pointer move out of its way and light up
      const dx = X - P.px, dy = Y - P.py, d = Math.hypot(dx, dy), reach = R * 0.45;
      if (d < reach && d > 0.01) {
        const f = (1 - d / reach) ** 2;
        X += (dx / d) * f * R * 0.16; Y += (dy / d) * f * R * 0.16; glow = f * 0.5;
      }
      return [X, Y, z2, k, glow];
    };
    // soft glow behind the globe
    const g = ctx.createRadialGradient(cx + P.ex * R * 0.3, cy + P.ey * R * 0.3, R * 0.2, cx, cy, R * 1.7);
    g.addColorStop(0, rgba(0.16 + 0.04 * P.eon + 0.1 * P.pulse)); g.addColorStop(1, rgba(0));
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

    const draw = [];
    for (const p of pts) {
      const [X, Y, Z, k, gl] = proj(p[0], p[1], p[2]);
      draw.push([Z, X, Y, 1.05 * k * (1 + gl * 0.6), Math.min(1, 0.1 + 0.75 * (1 - (Z + 1) / 2) ** 1.4 + gl)]);
    }
    for (const o of orbits) {
      const ct = Math.cos(o.tilt), st = Math.sin(o.tilt), cyw = Math.cos(o.yaw), syw = Math.sin(o.yaw);
      // the orbit's faint path
      ctx.beginPath();
      for (let i = 0; i <= 96; i++) {
        const a = (i / 96) * Math.PI * 2;
        let x = Math.cos(a) * o.r, y = 0, z = Math.sin(a) * o.r;
        [y, z] = [y * ct - z * st, y * st + z * ct];
        [x, z] = [x * cyw + z * syw, -x * syw + z * cyw];
        const [X, Y] = proj(x, y, z);
        i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
      }
      ctx.strokeStyle = rgba(0.12); ctx.lineWidth = 1; ctx.stroke();
      for (let j = 0; j < o.n; j++) {
        const a = (j / o.n) * Math.PI * 2 + t * o.speed;
        let x = Math.cos(a) * o.r, y = 0, z = Math.sin(a) * o.r;
        [y, z] = [y * ct - z * st, y * st + z * ct];
        [x, z] = [x * cyw + z * syw, -x * syw + z * cyw];
        const [X, Y, Z, k, gl] = proj(x, y, z);
        const lead = j % 3 === 0;
        draw.push([Z, X, Y, (lead ? 2.1 : 1.3) * k, (lead ? 0.95 : 0.55) * (0.45 + 0.55 * (1 - (Z + 1.5) / 3)), lead]);
      }
    }
    draw.sort((a, b) => b[0] - a[0]);                                   // far first
    for (const [, X, Y, r, a, lead] of draw) {
      if (lead) { ctx.fillStyle = rgba(a * 0.25); ctx.beginPath(); ctx.arc(X, Y, r * 3.2, 0, 7); ctx.fill(); }
      ctx.fillStyle = rgba(a); ctx.beginPath(); ctx.arc(X, Y, Math.max(0.5, r), 0, 7); ctx.fill();
    }
    if (!still.matches && seen) raf = requestAnimationFrame(frame);
  }
  function start() { cancelAnimationFrame(raf); size(); readColour(); raf = requestAnimationFrame(frame); }

  new ResizeObserver(start).observe(cv);
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen) start(); }).observe(cv);
  still.addEventListener?.("change", start);
  // home.js sets data-dir once the number is known; the colour follows it and the theme
  new MutationObserver(start).observe(cv.closest(".ba__orb"), { attributes: true, attributeFilter: ["data-dir"] });
  new MutationObserver(start).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
})();
