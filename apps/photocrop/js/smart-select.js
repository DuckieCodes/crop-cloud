// Smart selection tools: Quick Selection (paint to grow a selection along edges),
// Object Selection (box an object, or click one) and Subject Select (one click).
// They work on a copy of the image reduced to about 2 megapixels, then scale the
// result back up, so they stay quick on big photos.

const SMART_MAX_PIXELS = 2e6;

// The pixels these tools look at: every layer, or just the active one.
function smartSource(doc, sampleAll) {
  const l = doc.active;
  if (!sampleAll && l?.type === 'raster') return { canvas: l.canvas, x: l.x, y: l.y };
  return { canvas: doc.flattened(), x: 0, y: 0 };
}

// A reduced copy of a source for analysis: { w, h, k (scale), data, src }.
function smartImage(src) {
  const { canvas } = src;
  const k = Math.min(1, Math.sqrt(SMART_MAX_PIXELS / (canvas.width * canvas.height)));
  const w = Math.max(1, Math.round(canvas.width * k)), h = Math.max(1, Math.round(canvas.height * k));
  const c = k < 1 ? scaledCopy(canvas, w, h) : canvas;
  return { w, h, k, data: ctxOf(c).getImageData(0, 0, w, h).data, src };
}

// Turn analysis bytes (0/255, img.w × img.h) into a document selection.
function smartMask(doc, img, bytes, soften) {
  const small = makeCanvas(img.w, img.h);
  const id = new ImageData(img.w, img.h);
  for (let i = 0; i < bytes.length; i++) id.data[i * 4 + 3] = bytes[i];
  ctxOf(small).putImageData(id, 0, 0);
  const m = Sel.blank(doc);
  const x = ctxOf(m);
  x.imageSmoothingQuality = 'high';
  x.drawImage(small, img.src.x, img.src.y, img.src.canvas.width, img.src.canvas.height);
  if (Sel.isEmpty(m)) return null;
  return soften ? Sel.feather(m, Math.max(1, 1 / img.k)) : m;
}

// Fill enclosed holes: anything not reachable from the box edge without crossing the region.
function fillHoles(bytes, w, h) {
  const outside = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0, tail = 0;
  const seed = (p) => { if (!bytes[p] && !outside[p]) { outside[p] = 1; queue[tail++] = p; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (head < tail) {
    const p = queue[head++], x = p % w;
    if (x > 0) seed(p - 1);
    if (x < w - 1) seed(p + 1);
    if (p >= w) seed(p - w);
    if (p < w * (h - 1)) seed(p + w);
  }
  for (let i = 0; i < bytes.length; i++) if (!outside[i]) bytes[i] = 255;
  return bytes;
}

// ---------- Quick Selection ----------
// Each brush dab selects what it touches, then the selection spreads to nearby
// pixels that look like what's been painted over and aren't across a strong edge.
const QS_EDGE = 30;     // biggest step between neighbouring pixels it will cross
const QS_MATCH = 55;    // how close to the painted colors a pixel must be

class QuickStroke {
  constructor(doc, o, mode) {
    this.doc = doc;
    this.mode = mode;
    this.img = smartImage(smartSource(doc, o.sampleAll));
    this.size = o.size;
    this.bytes = new Uint8Array(this.img.w * this.img.h);
    this.samples = [];
    this.last = null;
    // Which dab last visited each pixel, so each dab can walk through what's
    // already selected out to its edge and keep growing from there.
    this.visit = new Int32Array(this.img.w * this.img.h);
    this.dabs = 0;
    // Live tint of what's being added or removed.
    this.preview = makeCanvas(this.img.w, this.img.h);
    this.pdata = new ImageData(this.img.w, this.img.h);
    this.dirty = null;
    this.tint = mode === 'subtract' ? [230, 60, 60] : [45, 140, 255];
  }

  toSmall(p) {
    const { img } = this;
    return { x: (p.x - img.src.x) * img.k, y: (p.y - img.src.y) * img.k };
  }

  dab(p) {
    const { img, bytes } = this;
    const { w, h, data } = img;
    const c = this.toSmall(p);
    const r = Math.max(1, (this.size / 2) * img.k);
    const x0 = Math.max(0, Math.floor(c.x - r)), x1 = Math.min(w - 1, Math.ceil(c.x + r));
    const y0 = Math.max(0, Math.floor(c.y - r)), y1 = Math.min(h - 1, Math.ceil(c.y + r));
    if (x0 > x1 || y0 > y1) return;
    const queue = [];
    // Colors painted over so far (a random 64 of them, always including each dab's center).
    const sample = (q) => {
      const col = [data[q * 4], data[q * 4 + 1], data[q * 4 + 2]];
      if (this.samples.length < 64) this.samples.push(col);
      else this.samples[Math.floor(Math.random() * 64)] = col;
    };
    sample(clamp(Math.round(c.y), 0, h - 1) * w + clamp(Math.round(c.x), 0, w - 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if ((x - c.x) ** 2 + (y - c.y) ** 2 > r * r) continue;
        const q = y * w + x;
        if (Math.random() < 0.05) sample(q);
        if (!bytes[q]) this.mark(q);
        queue.push(q);
      }
    }
    const id = ++this.dabs;
    for (const q of queue) this.visit[q] = id;
    // Spread within a window around the brush.
    const R = Math.max(r * 10, 80);
    const wx0 = Math.max(0, Math.floor(c.x - R)), wx1 = Math.min(w - 1, Math.ceil(c.x + R));
    const wy0 = Math.max(0, Math.floor(c.y - R)), wy1 = Math.min(h - 1, Math.ceil(c.y + R));
    const like = (q) => {
      const R0 = data[q * 4], G0 = data[q * 4 + 1], B0 = data[q * 4 + 2];
      for (const s of this.samples) if (Math.abs(R0 - s[0]) + Math.abs(G0 - s[1]) + Math.abs(B0 - s[2]) <= QS_MATCH * 1.7) return true;
      return false;
    };
    const step = (a, b) => Math.abs(data[a * 4] - data[b * 4]) + Math.abs(data[a * 4 + 1] - data[b * 4 + 1]) + Math.abs(data[a * 4 + 2] - data[b * 4 + 2]);
    let budget = 400000;
    while (queue.length && budget-- > 0) {
      const p = queue.pop();
      const x = p % w, y = (p - x) / w;
      for (const q of [x > wx0 ? p - 1 : -1, x < wx1 ? p + 1 : -1, y > wy0 ? p - w : -1, y < wy1 ? p + w : -1]) {
        if (q < 0 || this.visit[q] === id) continue;
        if (bytes[q]) { this.visit[q] = id; queue.push(q); continue; }
        if (step(p, q) <= QS_EDGE * 1.7 && like(q)) { this.visit[q] = id; this.mark(q); queue.push(q); }
      }
    }
  }

  mark(q) {
    this.bytes[q] = 255;
    const d = this.pdata.data;
    d[q * 4] = this.tint[0]; d[q * 4 + 1] = this.tint[1]; d[q * 4 + 2] = this.tint[2]; d[q * 4 + 3] = 110;
    const x = q % this.img.w, y = (q - x) / this.img.w;
    this.dirty = rectUnion(this.dirty, { x, y, w: 1, h: 1 });
  }

  // Brush dabs along the drag, a quarter of the brush apart.
  moveTo(p) {
    if (!this.last) { this.dab(p); this.last = p; this.flush(); return; }
    const d = Math.hypot(p.x - this.last.x, p.y - this.last.y);
    const n = Math.max(1, Math.ceil(d / Math.max(2, this.size / 4)));
    for (let i = 1; i <= n; i++) this.dab({ x: this.last.x + ((p.x - this.last.x) * i) / n, y: this.last.y + ((p.y - this.last.y) * i) / n });
    this.last = p;
    this.flush();
  }

  flush() {
    const r = this.dirty;
    if (!r) return;
    this.dirty = null;
    ctxOf(this.preview).putImageData(this.pdata, 0, 0, r.x, r.y, r.w, r.h);
  }

  finish(autoEnhance) {
    const m = smartMask(this.doc, this.img, this.bytes, autoEnhance);
    return m;
  }
}

Tools.define('quick-select', {
  name: 'Quick Selection Tool', key: 'W', icon: 'quickSelect', brushCursor: true, paints: true,
  options: { mode: 'new', size: 30, sampleAll: true, autoEnhance: true },
  down(p, s) {
    const doc = App.doc;
    const o = Tools.o('quick-select');
    let mode = p.alt ? 'subtract' : p.shift ? 'add' : o.mode;
    if (mode === 'intersect') mode = 'add';
    s.mode = mode;
    s.stroke = new QuickStroke(doc, o, mode);
    s.stroke.moveTo(p);
  },
  move(p, s) { s.stroke?.moveTo(p); },
  up(p, s) {
    const st = s.stroke;
    if (!st) return;
    const doc = App.doc;
    const m = st.finish(Tools.o('quick-select').autoEnhance);
    if (m) commitSelection(doc, Sel.combine(doc, doc.selection, m, s.mode), 'Quick Selection', 'quickSelect');
    // Like Photoshop: after the first stroke, the tool adds to the selection.
    if (s.mode === 'new' && doc.selection) { App.setToolOption('mode', 'add'); OptionsBar.render(); }
  },
  overlay(ctx, zoom, doc, s) {
    const st = s?.stroke;
    if (!st) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(st.preview, st.img.src.x, st.img.src.y, st.img.src.canvas.width, st.img.src.canvas.height);
    ctx.restore();
  },
});

// ---------- Object Selection ----------
// Box: whatever stands out from the colors along the box edge is the object.
// Click: the region under the cursor, smoothed so texture doesn't break it up.
function objectInRect(doc, src, rect) {
  const r = rectIntersect(rectRoundOut(rect), { x: src.x, y: src.y, w: src.canvas.width, h: src.canvas.height });
  if (!r || r.w < 4 || r.h < 4) return null;
  const crop = makeCanvas(r.w, r.h);
  ctxOf(crop).drawImage(src.canvas, src.x - r.x, src.y - r.y);
  return Sel.subject(doc, crop, r.x, r.y);
}

function objectAtPoint(doc, src, p) {
  const img = smartImage(src);
  const c = makeCanvas(img.w, img.h);
  const id = new ImageData(new Uint8ClampedArray(img.data), img.w, img.h);
  ctxOf(c).putImageData(id, 0, 0);
  const soft = blurCanvas(c, 1.5);
  const data = ctxOf(soft).getImageData(0, 0, img.w, img.h);
  const bytes = Sel.flood(data, (p.x - src.x) * img.k, (p.y - src.y) * img.k, 38, true);
  let count = 0;
  for (const b of bytes) if (b) count++;
  if (count < 16) return null;
  return smartMask(doc, img, fillHoles(bytes, img.w, img.h), true);
}

Tools.define('object-select', {
  name: 'Object Selection Tool', key: 'W', icon: 'objectSelect', cursor: 'crosshair',
  options: { mode: 'new', sampleAll: true },
  down(p, s) {
    s.mode = selectionMode(p, Tools.o('object-select').mode);
    s.from = p;
  },
  move(p, s) { s.rect = rectFromPoints(s.from, p); },
  up(p, s) {
    const doc = App.doc;
    const src = smartSource(doc, Tools.o('object-select').sampleAll);
    const click = !s.rect || s.rect.w * doc.view.zoom < 4 || s.rect.h * doc.view.zoom < 4;
    const rect = s.rect;
    App.busy(true);
    setTimeout(() => {
      let m = click ? objectAtPoint(doc, src, p) : objectInRect(doc, src, rect);
      App.busy(false);
      if (!m && !click) {
        toast("Couldn't tell the object from its background there, so the box was selected. Try a tighter box.");
        m = Sel.rect(doc, rect);
      }
      if (!m) { toast('Nothing to select there. Drag a box around the object instead.'); return; }
      commitSelection(doc, Sel.combine(doc, doc.selection, m, s.mode), 'Object Selection', 'objectSelect');
    }, 20);
  },
  overlay(ctx, zoom, doc, s) {
    if (s?.rect) strokeOutline(ctx, zoom, () => ctx.rect(s.rect.x, s.rect.y, s.rect.w, s.rect.h));
  },
});

// ---------- Subject Select ----------
Tools.define('subject-select', {
  name: 'Subject Select Tool', key: 'W', icon: 'subjectSelect', cursor: 'crosshair',
  options: { mode: 'new' },
  down(p) { LayerOps.selectSubject(App.doc, selectionMode(p, Tools.o('subject-select').mode)); },
});
