// Documents and layers. Layers are bottom → top in doc.layers.
// Raster and text layers own a canvas positioned at (x, y) in document space.
// A layer mask is an alpha canvas with the same size and position as its layer.
// Groups (layer folders) are layers of type 'group'. Their contents point at them
// with parentId and sit directly below the group in doc.layers, so a group and
// everything in it is always one contiguous block.

const BLEND_MODES = [
  ['source-over', 'Normal'], null,
  ['darken', 'Darken'], ['multiply', 'Multiply'], ['color-burn', 'Color Burn'], null,
  ['lighten', 'Lighten'], ['screen', 'Screen'], ['color-dodge', 'Color Dodge'], ['lighter', 'Linear Dodge (Add)'], null,
  ['overlay', 'Overlay'], ['soft-light', 'Soft Light'], ['hard-light', 'Hard Light'], null,
  ['difference', 'Difference'], ['exclusion', 'Exclusion'], null,
  ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Color'], ['luminosity', 'Luminosity'],
];

const TEXT_DEFAULTS = {
  value: '', font: 'Inter', size: 48, weight: 400, italic: false,
  color: '#000000', align: 'left', leading: 1.2, ax: 0, ay: 0,
};

class Layer {
  constructor({ type = 'raster', name, canvas = null, x = 0, y = 0, text = null, adjust = null }) {
    this.id = uid();
    this.type = type;
    this.name = name;
    this.visible = true;
    this.opacity = 1;
    this.blend = type === 'group' ? 'pass-through' : 'source-over';
    this.parentId = null;
    this.collapsed = false;
    this.locked = false;
    this.canvas = canvas;
    this.x = x;
    this.y = y;
    this.mask = null;
    this.maskEnabled = true;
    this.text = text;
    this.adjust = adjust;
  }

  snapshot() {
    return {
      name: this.name, visible: this.visible, opacity: this.opacity, blend: this.blend, locked: this.locked,
      canvas: this.canvas, x: this.x, y: this.y, mask: this.mask, maskEnabled: this.maskEnabled,
      parentId: this.parentId, collapsed: this.collapsed,
      text: this.text && { ...this.text },
      adjust: this.adjust && structuredClone(this.adjust),
    };
  }

  restore(s) {
    Object.assign(this, s, {
      text: s.text && { ...s.text },
      adjust: s.adjust && structuredClone(s.adjust),
    });
  }

  get bounds() {
    return this.canvas ? { x: this.x, y: this.y, w: this.canvas.width, h: this.canvas.height } : null;
  }

  get kindLabel() {
    if (this.type === 'group') return 'Group';
    if (this.type === 'text') return 'Type layer';
    if (this.type === 'adjustment') return `${ADJUSTMENTS[this.adjust.kind].name} adjustment`;
    return 'Pixel layer';
  }
}

// ---------- Layer canvas helpers ----------
// Replace a layer's canvas; the mask follows, revealing any new area.
function setLayerCanvas(layer, canvas, x, y) {
  if (layer.mask) {
    const m = makeCanvas(canvas.width, canvas.height);
    const mx = ctxOf(m);
    mx.fillRect(0, 0, m.width, m.height);
    mx.clearRect(layer.x - x, layer.y - y, layer.mask.width, layer.mask.height);
    mx.drawImage(layer.mask, layer.x - x, layer.y - y);
    layer.mask = m;
  }
  layer.canvas = canvas;
  layer.x = x;
  layer.y = y;
}

// Grow a raster layer so it covers rect (document space). Returns true if it grew.
function ensureCovers(layer, rect) {
  const cur = layer.bounds;
  const r = rectRoundOut(rect);
  if (r.x >= cur.x && r.y >= cur.y && r.x + r.w <= cur.x + cur.w && r.y + r.h <= cur.y + cur.h) return false;
  const u = rectUnion(cur, r);
  const c = makeCanvas(u.w, u.h);
  ctxOf(c).drawImage(layer.canvas, cur.x - u.x, cur.y - u.y);
  setLayerCanvas(layer, c, u.x, u.y);
  return true;
}

// Apply the same geometric change to a layer's pixels and mask.
// fn(canvas, x, y) returns { canvas, x, y }.
function transformLayer(layer, fn) {
  if (layer.canvas && layer.type !== 'text') {
    const r = fn(layer.canvas, layer.x, layer.y);
    if (layer.mask) layer.mask = fn(layer.mask, layer.x, layer.y).canvas;
    layer.canvas = r.canvas;
    layer.x = r.x;
    layer.y = r.y;
  } else if (layer.mask) {
    const r = fn(layer.mask, layer.x, layer.y);
    layer.mask = r.canvas;
    layer.x = r.x;
    layer.y = r.y;
  }
}

function fontString(t, size = t.size) {
  return `${t.italic ? 'italic ' : ''}${t.weight} ${size}px "${t.font}", sans-serif`;
}

// Re-render a text layer from its properties.
function renderText(layer) {
  const t = layer.text;
  const lines = t.value.split('\n');
  const measure = ctxOf(Scratch.get('measure', 1, 1));
  measure.font = fontString(t);
  const width = Math.max(1, ...lines.map((l) => measure.measureText(l).width));
  const lineH = t.size * t.leading;
  const pad = Math.ceil(t.size * 0.3) + 2;
  const c = makeCanvas(Math.ceil(width) + pad * 2, Math.ceil(lineH * lines.length) + pad * 2);
  const x = ctxOf(c);
  x.font = fontString(t);
  x.fillStyle = t.color;
  x.textBaseline = 'middle';
  x.textAlign = t.align;
  const tx = t.align === 'left' ? pad : t.align === 'center' ? c.width / 2 : c.width - pad;
  lines.forEach((line, i) => x.fillText(line, tx, pad + i * lineH + lineH / 2));
  layer.canvas = c;
  layer.x = Math.round(t.align === 'left' ? t.ax - pad : t.align === 'center' ? t.ax - c.width / 2 : t.ax - c.width + pad);
  layer.y = Math.round(t.ay - pad);
}

function translateLayer(layer, dx, dy) {
  if (layer.type === 'group') {
    // Everything in the folder moves; the folder's own mask moves with it.
    for (const l of descendantsOf(App.doc.layers, layer)) if (l.type !== 'group') translateLayer(l, dx, dy);
    layer.x += dx;
    layer.y += dy;
  } else if (layer.type === 'text') {
    layer.text.ax += dx;
    layer.text.ay += dy;
    renderText(layer);
  } else {
    layer.x += dx;
    layer.y += dy;
  }
}

// ---------- Groups ----------
function childrenOf(layers, group) {
  return layers.filter((l) => l.parentId === group.id);
}

function descendantsOf(layers, group) {
  const out = [];
  for (const c of childrenOf(layers, group)) {
    out.push(c);
    if (c.type === 'group') out.push(...descendantsOf(layers, c));
  }
  return out;
}

// The group and its contents (or just the layer), in doc.layers order.
function blockOf(layers, layer) {
  if (layer.type !== 'group') return [layer];
  const ids = new Set([layer.id, ...descendantsOf(layers, layer).map((l) => l.id)]);
  return layers.filter((l) => ids.has(l.id));
}

function ancestorsOf(layers, layer) {
  const out = [];
  for (let p = layer; p?.parentId;) {
    p = layers.find((l) => l.id === p.parentId);
    if (p) out.push(p);
  }
  return out;
}

// Visible on the canvas: the layer and every folder it's in are switched on.
function isShown(layers, layer) {
  return layer.visible && ancestorsOf(layers, layer).every((g) => g.visible);
}

// Where a layer's (or folder's) pixels are, in document space.
function contentRect(layers, layer) {
  if (layer.type === 'group') {
    return descendantsOf(layers, layer).filter((l) => l.visible && l.type !== 'group').map((l) => contentRect(layers, l)).reduce((a, r) => rectUnion(a, r), null);
  }
  if (!layer.canvas) return null;
  const b = layer.type === 'text' ? fullRect(layer.canvas) : contentBounds(layer.canvas);
  return b && { x: b.x + layer.x, y: b.y + layer.y, w: b.w, h: b.h };
}

// ---------- Document ----------
class Doc {
  constructor({ name = 'Untitled-1', width, height, dpi = 72, historyName = 'New' }) {
    this.id = uid();
    this.name = name;
    this.width = width;
    this.height = height;
    this.dpi = dpi;
    this.layers = [];
    this.activeId = null;
    this.target = 'pixels'; // or 'mask'
    this.selection = null;
    this.lastSelection = null;
    this.composite = makeCanvas(width, height);
    this.compositeDirty = true;
    this.view = { zoom: 1, ox: 0, oy: 0, placed: false };
    this.layerCount = 0;
    this.history = new History(this, historyName);
    this.savedEntry = this.history.current;
    this.fileHandle = null;
    this.recentId = null;
    this.version = 0;
  }

  get active() { return this.layers.find((l) => l.id === this.activeId) || null; }
  get dirty() { return this.history.current !== this.savedEntry; }
  get rect() { return { x: 0, y: 0, w: this.width, h: this.height }; }

  // "Layer 3", "Ellipse 1"… numbered per kind, like Photoshop.
  nextLayerName(prefix = 'Layer') {
    if (prefix === 'Layer') return `Layer ${++this.layerCount}`;
    this.nameCounts ||= {};
    this.nameCounts[prefix] = (this.nameCounts[prefix] || 0) + 1;
    return `${prefix} ${this.nameCounts[prefix]}`;
  }

  newRasterLayer(name) {
    return new Layer({ name: name || this.nextLayerName(), canvas: makeCanvas(this.width, this.height) });
  }

  // New layers go above the active one, in the same folder. With an open folder
  // selected they go inside it, at the top.
  addLayer(layer, above = this.active) {
    let i;
    if (above?.type === 'group' && !above.collapsed) {
      layer.parentId = above.id;
      i = this.layers.indexOf(above);
    } else if (above) {
      layer.parentId = above.parentId;
      i = this.layers.indexOf(above) + 1;
    } else {
      layer.parentId = null;
      i = this.layers.length;
    }
    this.layers.splice(i, 0, layer);
    this.select(layer);
    this.invalidate();
    return layer;
  }

  // Removing a folder removes what's in it too.
  removeLayer(layer) {
    const block = blockOf(this.layers, layer);
    const i = this.layers.indexOf(block[0]);
    if (i < 0) return;
    this.layers = this.layers.filter((l) => !block.includes(l));
    if (block.some((l) => l.id === this.activeId)) this.select(this.layers[Math.max(0, i - 1)] || null);
    this.invalidate();
  }

  select(layer, target = 'pixels') {
    this.activeId = layer ? layer.id : null;
    this.target = layer && target === 'mask' && layer.mask ? 'mask' : 'pixels';
    Bus.emit('layers', this);
  }

  setSelection(mask) {
    if (this.selection) this.lastSelection = this.selection;
    this.selection = mask;
    App.requestRender();
    Bus.emit('selection', this);
  }

  snapshotState() {
    return {
      width: this.width, height: this.height, dpi: this.dpi,
      activeId: this.activeId, target: this.target, selection: this.selection,
      layers: this.layers.map((l) => [l, l.snapshot()]),
    };
  }

  restoreState(s) {
    if (s.width !== this.width || s.height !== this.height) this.composite = makeCanvas(s.width, s.height);
    this.width = s.width;
    this.height = s.height;
    this.dpi = s.dpi;
    this.layers = s.layers.map(([layer, props]) => {
      layer.restore(props);
      return layer;
    });
    this.activeId = s.activeId;
    this.target = s.target;
    this.selection = s.selection;
    this.invalidate();
  }

  // Something changed. Pass the area (document space) when only part of the
  // image changed, so only that part is re-composited (painting on big photos).
  invalidate(rect) {
    this.dirtyRect = !rect || this.dirtyRect === 'all' ? 'all' : rectUnion(this.dirtyRect, rect);
    this.compositeDirty = true;
    this.version++;
    App.requestRender();
  }

  // Structure or history changed: refresh panels too.
  changed() {
    this.invalidate();
    Bus.emit('doc', this);
  }

  renderComposite() {
    const ctx = ctxOf(this.composite);
    const all = !this.dirtyRect || this.dirtyRect === 'all';
    const r = all ? this.rect : rectIntersect(rectRoundOut(this.dirtyRect), this.rect);
    this.dirtyRect = null;
    this.compositeDirty = false;
    if (!r) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.save();
    if (!all) {
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
    }
    ctx.clearRect(r.x, r.y, r.w, r.h);
    drawLayers(ctx, this.layers, this.width, this.height, all ? null : r);
    ctx.restore();
    View.compositeChanged(this, all ? null : r);
  }

  // A flattened copy of the visible image.
  flattened() {
    if (this.compositeDirty) this.renderComposite();
    return cloneCanvas(this.composite);
  }
}

// Composite layers (bottom → top) into ctx, which covers the document at (0, 0).
// With clip (a document rect), only that area is drawn. `parent` draws one
// folder's contents; layers whose folder isn't in the list count as top level.
function drawLayers(ctx, layers, w, h, clip = null, parent = null) {
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  const ids = parent ? null : new Set(layers.map((l) => l.id));
  for (const layer of layers) {
    if (parent ? layer.parentId !== parent.id : layer.parentId && ids.has(layer.parentId)) continue;
    if (!layer.visible || layer.editing) continue;
    if (layer.type === 'group') {
      drawGroup(ctx, layers, layer, w, h, clip);
      continue;
    }
    if (layer.type === 'adjustment') {
      drawAdjustmentLayer(ctx, layer, w, h, clip);
      continue;
    }
    ctx.globalAlpha = layer.opacity;
    ctx.globalCompositeOperation = layer.blend;
    if (layer.drawOverride) {
      layer.drawOverride(ctx);
      continue;
    }
    if (!layer.canvas) continue;
    // Only the part of the layer inside the clip (layer space).
    const lr = clip ? rectIntersect(rectRoundOut({ x: clip.x - layer.x, y: clip.y - layer.y, w: clip.w, h: clip.h }), fullRect(layer.canvas)) : fullRect(layer.canvas);
    if (!lr) continue;
    let src = layer.canvas, sx = lr.x, sy = lr.y;
    if (layer.mask && layer.maskEnabled) {
      const tmp = Scratch.get('composite-mask', lr.w, lr.h);
      const t = ctxOf(tmp);
      t.globalCompositeOperation = 'copy';
      t.drawImage(src, lr.x, lr.y, lr.w, lr.h, 0, 0, lr.w, lr.h);
      t.globalCompositeOperation = 'destination-in';
      t.drawImage(layer.mask, lr.x, lr.y, lr.w, lr.h, 0, 0, lr.w, lr.h);
      t.globalCompositeOperation = 'source-over';
      src = tmp;
      sx = 0;
      sy = 0;
    }
    ctx.drawImage(src, sx, sy, lr.w, lr.h, layer.x + lr.x, layer.y + lr.y, lr.w, lr.h);
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

// A folder in Pass Through mode at full opacity just draws its contents in place
// (adjustments inside it affect everything below, as in Photoshop). Otherwise
// the contents are combined on their own first, then blended in as one.
let groupDepth = 0;
function drawGroup(ctx, layers, group, w, h, clip) {
  const plain = group.blend === 'pass-through' && group.opacity >= 1 && !(group.mask && group.maskEnabled);
  if (plain) {
    drawLayers(ctx, layers, w, h, clip, group);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    return;
  }
  const r = clip ? rectIntersect(rectRoundOut(clip), { x: 0, y: 0, w, h }) : { x: 0, y: 0, w, h };
  if (!r) return;
  const tmp = Scratch.get(`group-${groupDepth}`, w, h);
  const t = ctxOf(tmp);
  t.save();
  t.beginPath();
  t.rect(r.x, r.y, r.w, r.h);
  t.clip();
  t.clearRect(r.x, r.y, r.w, r.h);
  groupDepth++;
  try {
    drawLayers(t, layers, w, h, r, group);
  } finally {
    groupDepth--;
  }
  if (group.mask && group.maskEnabled) {
    t.globalCompositeOperation = 'destination-in';
    t.drawImage(group.mask, group.x, group.y);
  }
  t.restore();
  ctx.globalAlpha = group.opacity;
  ctx.globalCompositeOperation = group.blend === 'pass-through' ? 'source-over' : group.blend;
  ctx.drawImage(tmp, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

// Adjustment layers re-color everything below them.
function drawAdjustmentLayer(ctx, layer, w, h, clip = null) {
  const r = clip ? rectIntersect(rectRoundOut(clip), { x: 0, y: 0, w, h }) : { x: 0, y: 0, w, h };
  if (!r) return;
  const img = ctx.getImageData(r.x, r.y, r.w, r.h);
  applyAdjustment(layer.adjust.kind, img, layer.adjust.params);
  const tmp = Scratch.get('composite-adjust', r.w, r.h);
  const t = ctxOf(tmp);
  t.putImageData(img, 0, 0);
  if (layer.mask && layer.maskEnabled) {
    t.globalCompositeOperation = 'destination-in';
    t.drawImage(layer.mask, layer.x - r.x, layer.y - r.y);
    t.globalCompositeOperation = 'source-over';
  }
  ctx.globalAlpha = layer.opacity;
  ctx.globalCompositeOperation = layer.blend === 'source-over' ? 'source-atop' : layer.blend;
  ctx.drawImage(tmp, 0, 0, r.w, r.h, r.x, r.y, r.w, r.h);
}

// A new document-sized canvas with the given layers merged.
function compositeLayers(doc, layers) {
  const c = makeCanvas(doc.width, doc.height);
  drawLayers(ctxOf(c), layers, doc.width, doc.height);
  return c;
}
