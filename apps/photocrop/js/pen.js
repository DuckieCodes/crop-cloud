// Pen tool: click to place anchor points, drag to pull out curve handles, and click
// the first point again to close the path into a selection. Precise selections
// around shapes that the lasso and automatic tools get wrong.

const PEN_COLOR = '#2d8cff';

// A path through anchors { x, y, in, out }, where in/out are handle points (or null).
function penPath(points, closed, extra = null) {
  const path = new Path2D();
  const pts = extra ? [...points, extra] : points;
  if (!pts.length) return path;
  path.moveTo(pts[0].x, pts[0].y);
  const seg = (a, b) => {
    if (a.out || b.in) {
      const c1 = a.out || a, c2 = b.in || b;
      path.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, b.x, b.y);
    } else path.lineTo(b.x, b.y);
  };
  for (let i = 1; i < pts.length; i++) seg(pts[i - 1], pts[i]);
  if (closed && pts.length > 2) {
    seg(pts[pts.length - 1], pts[0]);
    path.closePath();
  }
  return path;
}

Sel.path = function (doc, points) {
  const m = this.blank(doc);
  ctxOf(m).fill(penPath(points, true));
  return m;
};

// Shift: keep the new point at a multiple of 45° from the last one.
function constrain45(from, p) {
  const dx = p.x - from.x, dy = p.y - from.y;
  const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const d = Math.hypot(dx, dy);
  return { x: from.x + Math.cos(a) * d, y: from.y + Math.sin(a) * d };
}

Tools.define('pen', {
  name: 'Pen Tool', key: 'P', icon: 'pen', cursor: 'crosshair',
  options: { mode: 'new', feather: 0 },
  points: null,
  docId: null,
  hoverPt: null,

  nearFirst(p) {
    if (!this.points || this.points.length < 3) return false;
    const f = View.toScreen(this.points[0].x, this.points[0].y);
    return Math.hypot(p.sx - f.x, p.sy - f.y) < 9;
  },

  down(p, s) {
    const doc = App.doc;
    if (this.points && this.docId !== doc.id) this.points = null;
    if (this.nearFirst(p)) { s.closing = true; return; }
    if (!this.points) { this.points = []; this.docId = doc.id; }
    const last = this.points[this.points.length - 1];
    const at = p.shift && last ? constrain45(last, p) : p;
    s.pt = { x: at.x, y: at.y, in: null, out: null };
    this.points.push(s.pt);
  },

  // Dragging after placing a point pulls out smooth, mirrored handles.
  move(p, s) {
    this.hoverPt = p;
    if (!s.pt) return;
    const dx = p.x - s.pt.x, dy = p.y - s.pt.y;
    if (Math.hypot(dx, dy) * App.doc.view.zoom < 3) { s.pt.in = s.pt.out = null; return; }
    s.pt.out = { x: s.pt.x + dx, y: s.pt.y + dy };
    s.pt.in = { x: s.pt.x - dx, y: s.pt.y - dy };
  },

  up(p, s) { if (s.closing) this.close(); },
  hover(p) { this.hoverPt = p; },
  dblclick() { if (this.points?.length > 2) this.close(); },
  cursor(p) { return this.nearFirst(p || View.pointer) ? 'pointer' : 'crosshair'; },
  deactivate() { this.points = null; },

  close() {
    const doc = App.doc;
    const pts = this.points;
    this.points = null;
    if (!pts || pts.length < 2) return;
    const o = Tools.o('pen');
    let m = Sel.path(doc, pts);
    if (o.feather > 0) m = Sel.feather(m, o.feather);
    if (Sel.isEmpty(m)) { toast('That path has no area to select.'); return; }
    commitSelection(doc, Sel.combine(doc, doc.selection, m, o.mode), 'Pen Selection', 'pen');
  },

  onKey(e) {
    if (!this.points) return false;
    if (e.key === 'Enter') this.close();
    else if (e.key === 'Escape') this.points = null;
    else if (e.key === 'Backspace' || e.key === 'Delete') { this.points.pop(); if (!this.points.length) this.points = null; }
    else return false;
    App.requestRender();
    return true;
  },

  overlay(ctx, zoom, doc, s) {
    const pts = this.points;
    if (!pts || this.docId !== doc.id) return;
    ctx.save();
    ctx.lineWidth = 1.5 / zoom;
    ctx.strokeStyle = PEN_COLOR;
    ctx.stroke(penPath(pts, false));
    // Rubber band to where the next point would go.
    const hover = !s && this.hoverPt && View.pointer.inside ? this.hoverPt : null;
    if (hover && pts.length) {
      const last = pts[pts.length - 1];
      const to = this.nearFirst(hover) ? pts[0] : hover.shift ? constrain45(last, hover) : hover;
      ctx.setLineDash([4 / zoom, 3 / zoom]);
      ctx.stroke(penPath([last, { x: to.x, y: to.y, in: to === pts[0] ? pts[0].in : null }], false));
      ctx.setLineDash([]);
    }
    // Handles on the point being placed.
    const cur = pts[pts.length - 1];
    if (cur.in || cur.out) {
      ctx.lineWidth = 1 / zoom;
      ctx.beginPath();
      for (const hnd of [cur.in, cur.out]) if (hnd) { ctx.moveTo(cur.x, cur.y); ctx.lineTo(hnd.x, hnd.y); }
      ctx.stroke();
      ctx.fillStyle = PEN_COLOR;
      for (const hnd of [cur.in, cur.out]) {
        if (!hnd) continue;
        ctx.beginPath();
        ctx.arc(hnd.x, hnd.y, 3 / zoom, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Anchors: hollow squares, the latest filled.
    const a = 3.5 / zoom;
    ctx.lineWidth = 1 / zoom;
    pts.forEach((pt, i) => {
      ctx.fillStyle = i === pts.length - 1 ? PEN_COLOR : '#fff';
      ctx.fillRect(pt.x - a, pt.y - a, a * 2, a * 2);
      ctx.strokeRect(pt.x - a, pt.y - a, a * 2, a * 2);
    });
    // Hovering the first point: a ring shows a click will close the path.
    if (hover && this.nearFirst(hover)) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, 8 / zoom, 0, Math.PI * 2);
      ctx.lineWidth = 1.5 / zoom;
      ctx.stroke();
    }
    ctx.restore();
  },
});
