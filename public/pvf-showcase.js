/*
 * PVF showcase — pixelated "voxel" renderings of fittings that morph from one
 * part to the next. Hover (or drag on touch) to scatter the pixels; they
 * spring back into shape. Pauses when off-screen; static for reduced motion.
 */
(function () {
  const canvas = document.getElementById('pvfCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const label = document.getElementById('pvfLabel');
  const dotsEl = document.getElementById('pvfDots');
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const HOLD_MS = 3800;      // time each part stays assembled
  const MORPH_MS = 1500;     // time to morph into the next part
  const HUE = 213;           // brand blue

  let W = 0, H = 0, DPR = 1, CELL = 6;
  let shapes = [];           // [{name, pts:[{x,y,c}]}]
  let particles = [];
  let current = 0, phaseStart = 0, morphing = false;
  let mouse = { x: -9999, y: -9999, active: false };
  let running = false, rafId = 0, visible = true;

  const col = (l, s = 32, a = 1) => `hsla(${HUE}, ${s}%, ${l}%, ${a})`;

  // ── Shape painters (drawn once to an offscreen canvas, then sampled) ──────
  // Cylinder-style shading: lighter toward the upper-left, darker at the rim.
  function shade(t) { // t in [-1, 1] across the section
    const l = 62 - 26 * Math.abs(t + 0.35) + (t < -0.35 ? 6 : 0);
    return Math.max(22, Math.min(80, l));
  }

  function paintElbow(g, cx, cy, s) {
    const R = 96 * s, T = 62 * s;
    const ox = cx - R * 0.55, oy = cy + R * 0.55;           // arc centre
    for (let k = -T / 2; k <= T / 2; k += 1) {
      g.strokeStyle = col(shade(k / (T / 2)));
      g.lineWidth = 1.6;
      g.beginPath();
      g.arc(ox, oy, R + k, -Math.PI / 2, 0);
      g.stroke();
    }
    // bevelled ends (weld prep rings)
    g.fillStyle = col(30, 30);
    g.fillRect(ox - 4 * s, oy - R - T / 2, 8 * s, T);
    g.fillRect(ox + R - T / 2, oy - 4 * s, T, 8 * s);
    // straight tangent stubs so it reads as a fitting
    for (let k = -T / 2; k <= T / 2; k++) {
      g.fillStyle = col(shade(k / (T / 2)));
      g.fillRect(ox - 34 * s, oy - R + k, 34 * s, 1.4);       // top stub, going left
      g.fillRect(ox + R + k, oy, 1.4, 34 * s);                // right stub, going down
    }
    g.fillStyle = col(26, 30);
    g.fillRect(ox - 38 * s, oy - R - T / 2, 5 * s, T);
    g.fillRect(ox + R - T / 2, oy + 32 * s, T, 5 * s);
  }

  function paintButterfly(g, cx, cy, s) {
    const R = 66 * s, ring = 20 * s;
    // lugs
    g.fillStyle = col(38);
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([a, b]) => {
      g.save(); g.translate(cx + a * R * 0.78, cy + b * R * 0.78); g.rotate(Math.PI / 4 * a * b);
      g.fillRect(-12 * s, -9 * s, 24 * s, 18 * s); g.restore();
    });
    // body ring with shading
    for (let r = R - ring; r <= R; r += 1) {
      const t = (r - (R - ring / 2)) / (ring / 2);
      const grd = g.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
      grd.addColorStop(0, col(shade(t) + 10));
      grd.addColorStop(1, col(shade(t) - 14));
      g.strokeStyle = grd; g.lineWidth = 1.6;
      g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
    }
    // bore (dark) and the disc, partly open
    g.fillStyle = col(16, 40);
    g.beginPath(); g.arc(cx, cy, R - ring, 0, Math.PI * 2); g.fill();
    const dg = g.createLinearGradient(cx - 20 * s, 0, cx + 20 * s, 0);
    dg.addColorStop(0, col(78)); dg.addColorStop(1, col(48));
    g.fillStyle = dg;
    g.beginPath(); g.ellipse(cx, cy, 18 * s, R - ring - 2, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = col(36); g.fillRect(cx - 3 * s, cy - R + ring, 6 * s, 2 * (R - ring)); // shaft
    // stem + neck
    const ng = g.createLinearGradient(cx - 10 * s, 0, cx + 10 * s, 0);
    ng.addColorStop(0, col(66)); ng.addColorStop(1, col(36));
    g.fillStyle = ng; g.fillRect(cx - 10 * s, cy - R - 34 * s, 20 * s, 36 * s);
    // top plate + lever handle
    g.fillStyle = col(44); g.fillRect(cx - 22 * s, cy - R - 42 * s, 44 * s, 10 * s);
    const hg = g.createLinearGradient(0, cy - R - 58 * s, 0, cy - R - 46 * s);
    hg.addColorStop(0, `hsl(4, 62%, 58%)`); hg.addColorStop(1, `hsl(4, 60%, 40%)`);
    g.fillStyle = hg; g.fillRect(cx - 20 * s, cy - R - 58 * s, 110 * s, 12 * s);
    g.fillStyle = col(30); g.beginPath(); g.arc(cx, cy - R - 52 * s, 8 * s, 0, Math.PI * 2); g.fill();
  }

  function band(g, x, y, w, h, light, dark, vertical) {
    const gr = vertical ? g.createLinearGradient(x, 0, x + w, 0) : g.createLinearGradient(0, y, 0, y + h);
    gr.addColorStop(0, col(light)); gr.addColorStop(0.45, col(light - 6)); gr.addColorStop(1, col(dark));
    g.fillStyle = gr; g.fillRect(x, y, w, h);
  }
  function hexNut(g, x, y, w, h) { // side view of a hex: three faces
    const f = w / 3;
    band(g, x, y, f, h, 70, 50, false);
    band(g, x + f, y, f, h, 60, 38, false);
    band(g, x + 2 * f, y, f, h, 46, 28, false);
    g.fillStyle = col(24); g.fillRect(x, y, w, 2); g.fillRect(x, y + h - 2, w, 2);
  }

  function paintUnion(g, cx, cy, s) {
    const ph = 38 * s;
    band(g, cx - 160 * s, cy - ph / 2, 92 * s, ph, 72, 32, false);    // left pipe
    band(g, cx + 70 * s, cy - ph / 2, 92 * s, ph, 72, 32, false);     // right pipe
    band(g, cx - 72 * s, cy - 30 * s, 22 * s, 60 * s, 66, 34, false);   // left tail shoulder
    hexNut(g, cx - 50 * s, cy - 48 * s, 56 * s, 96 * s);                // union nut
    g.fillStyle = col(26); for (let i = 0; i < 6; i++) g.fillRect(cx - 50 * s + i * 9.6 * s, cy - 48 * s, 1.2, 96 * s); // knurl
    band(g, cx + 6 * s, cy - 40 * s, 14 * s, 80 * s, 58, 30, false);     // seat ring
    hexNut(g, cx + 20 * s, cy - 36 * s, 50 * s, 72 * s);                 // thread end hex
  }

  // Threaded stud along the x-axis, centred on (0,0) of the current transform
  function threadedRod(g, len, d, s) {
    const c = 5 * s; // chamfer at the tips
    const body = new Path2D();
    body.moveTo(-len / 2 + c, -d / 2); body.lineTo(len / 2 - c, -d / 2); body.lineTo(len / 2, -d / 2 + c);
    body.lineTo(len / 2, d / 2 - c); body.lineTo(len / 2 - c, d / 2); body.lineTo(-len / 2 + c, d / 2);
    body.lineTo(-len / 2, d / 2 - c); body.lineTo(-len / 2, -d / 2 + c); body.closePath();
    const gr = g.createLinearGradient(0, -d / 2, 0, d / 2);
    gr.addColorStop(0, col(58)); gr.addColorStop(0.3, col(80)); gr.addColorStop(0.65, col(50)); gr.addColorStop(1, col(28));
    g.fillStyle = gr; g.fill(body);
    // threads: alternating root/crest columns aligned to the pixel grid so they stay crisp
    g.save(); g.clip(body);
    const m = g.getTransform();
    const start = Math.floor((m.e - len / 2) / (2 * CELL)) * 2 * CELL - m.e;
    for (let x = start; x < len / 2; x += 2 * CELL) {
      g.fillStyle = col(26, 30, 0.75); g.fillRect(x, -d / 2, CELL, d);
    }
    g.restore();
  }

  // Heavy hex nut seen from the side (across corners: three faces), with washer
  function sideNut(g, x, w, h, s) {
    const wa = Math.max(8 * s, 2 * CELL), wh = h * 1.1;     // washer
    band(g, x - w / 2 - wa, -wh / 2, wa, wh, 70, 36, true);
    const c = 7 * s, x0 = x - w / 2;
    const faces = [[0, 0.27, 76, 54], [0.27, 0.73, 62, 40], [0.73, 1, 44, 24]];
    g.save();
    const outline = new Path2D();
    outline.moveTo(x0, -h / 2 + c); outline.lineTo(x0 + c * 0.6, -h / 2); outline.lineTo(x0 + w - c * 0.6, -h / 2); outline.lineTo(x0 + w, -h / 2 + c);
    outline.lineTo(x0 + w, h / 2 - c); outline.lineTo(x0 + w - c * 0.6, h / 2); outline.lineTo(x0 + c * 0.6, h / 2); outline.lineTo(x0, h / 2 - c); outline.closePath();
    g.clip(outline);
    faces.forEach(([a, b, l, d]) => {
      const gr = g.createLinearGradient(0, -h / 2, 0, h / 2);
      gr.addColorStop(0, col(l)); gr.addColorStop(1, col(d));
      g.fillStyle = gr; g.fillRect(x0 + a * w, -h / 2, (b - a) * w + 0.5, h);
    });
    g.fillStyle = col(20, 30, 0.9);                          // face edges
    g.fillRect(x0 + 0.27 * w, -h / 2, 1.4 * s, h); g.fillRect(x0 + 0.73 * w, -h / 2, 1.4 * s, h);
    g.restore();
  }

  // Hex nut face-on: chamfered hexagon with a threaded bore
  function faceNut(g, cx, cy, r, s) {
    const hex = new Path2D();
    for (let i = 0; i < 6; i++) {
      const a = Math.PI / 6 + i * Math.PI / 3;
      const px = cx + r * Math.cos(a), py = cy + r * Math.sin(a);
      i ? hex.lineTo(px, py) : hex.moveTo(px, py);
    }
    hex.closePath();
    const gr = g.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    gr.addColorStop(0, col(78)); gr.addColorStop(0.5, col(56)); gr.addColorStop(1, col(30));
    g.fillStyle = gr; g.fill(hex);
    g.fillStyle = col(68); g.beginPath(); g.arc(cx, cy, r * 0.84, 0, Math.PI * 2); g.fill();   // chamfer ring
    const fr = g.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
    fr.addColorStop(0, col(70)); fr.addColorStop(1, col(40));
    g.fillStyle = fr; g.beginPath(); g.arc(cx, cy, r * 0.76, 0, Math.PI * 2); g.fill();
    g.fillStyle = col(14, 40); g.beginPath(); g.arc(cx, cy, r * 0.42, 0, Math.PI * 2); g.fill(); // bore
    g.strokeStyle = col(46, 30, 0.9); g.lineWidth = 1.6 * s;
    g.beginPath(); g.arc(cx, cy, r * 0.36, 0, Math.PI * 2); g.stroke();                         // thread ring
  }

  function paintStuds(g, cx, cy, s) {
    s *= 1.12;
    g.save();
    g.translate(cx - 50 * s, cy);
    threadedRod(g, 250 * s, 32 * s, s);
    sideNut(g, -70 * s, 48 * s, 84 * s, s);
    sideNut(g, 66 * s, 48 * s, 84 * s, s);
    g.restore();
    faceNut(g, cx + 138 * s, cy, 46 * s, s);
  }

  const DEFS = [
    { name: '90° elbow', paint: paintElbow, dy: -4 },
    { name: 'Butterfly valve', paint: paintButterfly, dy: 26 },
    { name: 'Union', paint: paintUnion, dy: 0 },
    { name: 'Studs & nuts', paint: paintStuds, dy: 0 },
  ];

  // Paint a part off-screen and sample it into a grid of coloured pixels
  function sample(def) {
    const off = document.createElement('canvas');
    off.width = W; off.height = H;
    const g = off.getContext('2d', { willReadFrequently: true });
    const s = Math.min(W / 380, H / 230);
    def.paint(g, W / 2, H / 2 + def.dy * s, s);
    const data = g.getImageData(0, 0, W, H).data;
    const pts = [];
    for (let y = CELL / 2; y < H; y += CELL) {
      for (let x = CELL / 2; x < W; x += CELL) {
        const i = ((y | 0) * W + (x | 0)) * 4;
        if (data[i + 3] > 120) pts.push({ x, y, c: `rgb(${data[i]},${data[i + 1]},${data[i + 2]})` });
      }
    }
    // stable shuffle so pixels fly in a lively, non-linear order
    for (let i = pts.length - 1; i > 0; i--) {
      const j = Math.floor(((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1 * (i + 1));
      [pts[i], pts[j]] = [pts[j], pts[i]];
    }
    return { name: def.name, pts };
  }

  function build() {
    const rect = canvas.getBoundingClientRect();
    W = Math.max(280, Math.round(rect.width));
    H = Math.round(rect.height);
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    CELL = W < 520 ? 5 : 6;
    canvas.width = W * DPR; canvas.height = H * DPR;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    shapes = DEFS.map(sample);
    const n = Math.max(...shapes.map(s => s.pts.length));
    const first = shapes[current].pts;
    particles = [];
    for (let i = 0; i < n; i++) {
      const t = first[i % first.length];
      particles.push({
        x: t.x, y: t.y, vx: 0, vy: 0, z: 0,
        fx: t.x, fy: t.y, fc: t.c, fa: i < first.length ? 1 : 0,   // from
        tx: t.x, ty: t.y, tc: t.c, ta: i < first.length ? 1 : 0,   // to
        delay: Math.random() * 0.35,
      });
    }
    renderDots();
  }

  function setTarget(idx) {
    const pts = shapes[idx].pts;
    particles.forEach((p, i) => {
      p.fx = p.tx; p.fy = p.ty; p.fc = p.tc; p.fa = p.ta;
      const t = pts[i % pts.length];
      p.tx = t.x; p.ty = t.y; p.tc = t.c; p.ta = i < pts.length ? 1 : 0;
      p.delay = Math.random() * 0.35;
    });
    if (label) label.textContent = shapes[idx].name;
    renderDots();
  }

  function renderDots() {
    if (!dotsEl) return;
    dotsEl.innerHTML = shapes.map((s, i) => `<button type="button" aria-label="${s.name}" class="${i === current ? 'on' : ''}" data-i="${i}"></button>`).join('');
  }
  if (dotsEl) dotsEl.addEventListener('click', e => {
    const i = e.target.dataset && e.target.dataset.i;
    if (i == null || +i === current) return;
    goTo(+i);
  });

  function goTo(i) {
    current = i;
    setTarget(current);
    morphing = true;
    phaseStart = performance.now();
  }

  const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  function frame(now) {
    if (!running) return;
    const el = now - phaseStart;
    if (!morphing && el > HOLD_MS && !reduceMotion) goTo((current + 1) % shapes.length);
    const m = morphing ? Math.min(1, el / MORPH_MS) : 1;
    if (morphing && m >= 1) { morphing = false; phaseStart = now; }

    ctx.clearRect(0, 0, W, H);
    const R = W < 520 ? 60 : 90;

    for (const p of particles) {
      // where the pixel "wants" to be right now (morph path with a 3D lift)
      const lt = morphing ? ease(Math.min(1, Math.max(0, (m - p.delay) / (1 - p.delay)))) : 1;
      const lift = morphing ? Math.sin(lt * Math.PI) : 0;
      const hx = p.fx + (p.tx - p.fx) * lt + (lift * (p.tx - W / 2)) * 0.12;
      const hy = p.fy + (p.ty - p.fy) * lt - lift * 26;
      const alpha = p.fa + (p.ta - p.fa) * lt;
      if (alpha <= 0.02) { p.x = hx; p.y = hy; continue; }

      // spring toward home, pushed away by the cursor
      let ax = (hx - p.x) * 0.09, ay = (hy - p.y) * 0.09, push = 0;
      if (mouse.active) {
        const dx = p.x - mouse.x, dy = p.y - mouse.y, d2 = dx * dx + dy * dy;
        if (d2 < R * R) {
          const d = Math.sqrt(d2) || 1;
          push = 1 - d / R;
          ax += (dx / d) * push * 7;
          ay += (dy / d) * push * 7;
        }
      }
      p.vx = (p.vx + ax) * 0.78; p.vy = (p.vy + ay) * 0.78;
      p.x += p.vx; p.y += p.vy;
      p.z += ((push * 1.2 + lift * 0.6) - p.z) * 0.2;

      // a little cube: face + light top edge + dark side edge
      const size = CELL - 1 + p.z * 3;
      const x = p.x - size / 2 - p.z * 3, y = p.y - size / 2 - p.z * 4;
      ctx.globalAlpha = alpha;
      if (p.z > 0.05) { ctx.fillStyle = 'rgba(20,40,80,0.12)'; ctx.fillRect(x + p.z * 5, y + p.z * 7, size, size); }
      ctx.fillStyle = lt < 0.5 ? p.fc : p.tc;
      ctx.fillRect(x, y, size, size);
      ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.fillRect(x, y, size, 1);
      ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(x + size - 1, y + 1, 1, size - 1);
    }
    ctx.globalAlpha = 1;
    rafId = requestAnimationFrame(frame);
  }

  function start() { if (running) return; running = true; phaseStart = performance.now() - (morphing ? 0 : 0); rafId = requestAnimationFrame(frame); }
  function stop() { running = false; cancelAnimationFrame(rafId); }

  function pointer(e) {
    const r = canvas.getBoundingClientRect();
    const pt = e.touches ? e.touches[0] : e;
    mouse.x = pt.clientX - r.left; mouse.y = pt.clientY - r.top; mouse.active = true;
  }
  canvas.addEventListener('mousemove', pointer);
  canvas.addEventListener('touchmove', pointer, { passive: true });
  canvas.addEventListener('mouseleave', () => { mouse.active = false; });
  canvas.addEventListener('touchend', () => { mouse.active = false; });

  let resizeT;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { const w = Math.round(canvas.getBoundingClientRect().width); if (w !== W) build(); }, 200);
  });

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => {
      visible = entries[0].isIntersecting;
      if (visible) start(); else stop();
    }, { threshold: 0.05 }).observe(canvas);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else if (visible) start(); });

  build();
  if (label) label.textContent = shapes[current].name;
  start();
})();
