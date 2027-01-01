import type { Path, Point } from "../../types/project";
import { orientByDepth } from "./fill";
import { polylineLength, pointInRing } from "../geometry";
import { polygonArea } from "../trace/classify";
import { resampleByDistance } from "./resample";
import { douglasPeucker } from "../trace/simplify";
import { smoothPath } from "../smooth";
import { autoPullCompMm, autoSatinDensity, levelFanPivots, staggeredSatin } from "./satin";
import { marchingSquares, simplify } from "../paintbucket";

/** Longest single satin throw (mm) before it is split for safety. */
const MAX_THROW_MM = 7;
/** Shortest stroke (mm) worth satining; below this it is thinning noise. */
const MIN_BRANCH_MM = 2;
/** Straight-snap: a non-loop branch at least this long whose points all sit
 *  within the deviation below of its end-to-end chord is replaced by the exact
 *  chord — traced ladder rails and rungs sew dead straight instead of carrying
 *  the trace's wobble into the satin. */
const STRAIGHT_SNAP_MIN_MM = 2.5;
const STRAIGHT_SNAP_MAX_DEV_MM = 0.6;
/** Regularized (line-art) strokes snap straight more eagerly: a long traced rail
 *  that undulates a little past the base tolerance still READS as a straight bar,
 *  and a hand digitizer would draw it straight. Deviation allowed grows with the
 *  chord, capped so a genuine curve never snaps. */
const REGULARIZE_SNAP_DEV_FRAC = 0.03;
const REGULARIZE_SNAP_DEV_MAX_MM = 1.2;
/** Regularized width band: cartoon linework is a constant-width pen stroke, so a
 *  column's half-width is clamped to this band around its own median. The trace's
 *  bead-and-pinch noise flattens out while a genuine taper (which falls far below
 *  the floor before the terminal trim) still narrows. */
const REGULARIZE_WIDTH_LO = 0.78;
const REGULARIZE_WIDTH_HI = 1.1;
/** A straight bar MEASURED on the outline needs less slack: its width is known. */
const MEASURED_BAR_WIDTH_LO = 0.9;
/** A seed row spanning more than this × the stroke's own (lower-quartile)
 *  edge-to-edge width is a JUNCTION (the ray ran down a joining stroke) — see
 *  snapToMedial. Loose enough for a stroke's natural thick/thin modulation. */
const JUNCTION_SPAN_MUL = 1.5;
/** Arc-length half-window (mm) of the extra centerline low-pass applied to
 *  regularized strokes — wide enough to kill the trace's undulation, narrow
 *  enough to keep a real bend (a wheel arch, a bumper corner). */
const REGULARIZE_SMOOTH_MM = 1.6;
/** Regularization is CARTOON-SCALE machinery. On a branch shorter than this
 *  (mm) — a small letterform's stroke — the low-pass window rivals the whole
 *  stroke and MELTS the letter, so short branches keep their true shape. */
const REGULARIZE_MIN_BRANCH_MM = 8;
/** CIRCLE-SNAP (regularized line art): a branch whose points all sit within a
 *  trace-noise band of a fitted circle IS that circle — a tire wall, a round
 *  window frame, a wheel arch. Arcs of the SAME circle (a ring the skeleton
 *  chopped at its junctions) weld back into ONE closed circular stroke, so the
 *  tire sews as a single complete ring of radial satin with no trimmed-junction
 *  wedges. Only arcs with real angular extent qualify (a shortish chord fits
 *  any circle), and the fit tolerance scales with the radius. */
const CIRCLE_SNAP_MIN_SPAN_DEG = 50;
/** Snap floor: a cartoon's round features (tires, hubs, frames, arches) live at
 *  r ≥ ~3mm. Below that the near-circular arcs are LETTERFORM curls (the bowl
 *  of a small 'U', the spine of an 'S') — snapping those to circles melts the
 *  text, so they keep their traced shape. */
const CIRCLE_SNAP_MIN_R_MM = 3;
const CIRCLE_SNAP_MAX_R_MM = 40;
const CIRCLE_SNAP_DEV_FRAC = 0.08;
const CIRCLE_SNAP_DEV_MIN_MM = 0.5;
const CIRCLE_SNAP_DEV_MAX_MM = 1.0;
/** Weld arcs into a full ring when together they cover at least this much of
 *  the circle — the skeleton's junction chops are small, so a real ring's arcs
 *  cover nearly all of it. */
const CIRCLE_WELD_MIN_COVER_DEG = 300;
/** ANNULUS detection: a circular HOLE with a near-constant ink wall around it
 *  is a drawn ring (a tire around its hub, a round window frame) even when the
 *  skeleton chained the ring into neighbouring strokes. The wall must be a
 *  believable stroke width and hold near its median around most of the circle
 *  (junction openings where other strokes meet the ring are the exceptions). */
const ANNULUS_WALL_MIN_MM = 0.9;
const ANNULUS_WALL_MAX_MM = 12;
const ANNULUS_WALL_TOL_FRAC = 0.3;
const ANNULUS_MIN_GOOD_FRAC = 0.6;
/** Above this many skeleton branches a region is a big auto-digitized blob, not
 *  lettering — skip the pairwise junction miter there (costly, less needed). */
const MITER_MAX_BRANCHES = 16;
/** Seam allowance (mm): meeting columns carry this far past the miter bisector so
 *  they overlap by a sub-stitch sliver and never leave a hairline gap. */
const SEAM_ALLOWANCE_MM = 0.3;

/**
 * Auto-satin via the medial axis. Real embroidery lettering is satin columns that
 * follow each stroke's centerline — so we rasterize a fill region, distance
 * transform it, thin it to a one-pixel skeleton, then lay a variable-width satin
 * column down each skeleton branch (width sampled from the distance transform).
 * This gives smooth, shiny strokes that follow curves, unlike a fixed-angle fill.
 *
 * Pure (operates on a grid built from the polygon) and unit-testable. Returns one
 * run of penetrations per branch; the caller jumps between them.
 */

interface Grid {
  w: number;
  h: number;
  cellMm: number;
  ox: number; // mm x of cell (0,0) center
  oy: number;
  cells: Uint8Array; // 1 = inside the region
}
export type { Grid };

/** Winding number of `p` w.r.t. the oriented rings (non-zero = inside). */
function inside(px: number, py: number, rings: Path[]): boolean {
  let w = 0;
  for (const ring of rings) {
    const m = ring.length;
    for (let i = 0; i < m; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % m];
      if (a.y <= py) {
        if (b.y > py && (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x) > 0) w++;
      } else if (b.y <= py && (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x) < 0) {
        w--;
      }
    }
  }
  return w !== 0;
}

export function rasterize(rings: Path[], cellMm: number): Grid | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings)
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  if (!Number.isFinite(minX)) return null;

  const pad = 2;
  const w = Math.ceil((maxX - minX) / cellMm) + pad * 2 + 1;
  const h = Math.ceil((maxY - minY) / cellMm) + pad * 2 + 1;
  if (w < 3 || h < 3 || w * h > 4_000_000) return null;
  const ox = minX - pad * cellMm;
  const oy = minY - pad * cellMm;

  // SCANLINE nonzero fill — the same winding rule as `inside` (half-open edge
  // test; a cell centre counts an edge when it lies strictly left of where the
  // edge crosses its row), computed once per ROW instead of once per CELL. The
  // per-cell test cost cells × edges: a dense mandala's 82-ring line-art object
  // spent 40s here (89% of generateDesign) before a single stitch was laid.
  const cells = new Uint8Array(w * h);
  const edges: [number, number, number, number][] = [];
  for (const ring of rings) {
    const m = ring.length;
    for (let i = 0; i < m; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % m];
      if (a.y !== b.y) edges.push([a.x, a.y, b.x, b.y]);
    }
  }
  const xs: number[] = [];
  const ds: number[] = [];
  const order: number[] = [];
  for (let gy = 0; gy < h; gy++) {
    const py = oy + gy * cellMm;
    xs.length = 0;
    ds.length = 0;
    let total = 0;
    for (const [ax, ay, bx, by] of edges) {
      let d = 0;
      if (ay <= py && by > py) d = 1;
      else if (ay > py && by <= py) d = -1;
      else continue;
      xs.push(ax + ((py - ay) * (bx - ax)) / (by - ay));
      ds.push(d);
      total += d;
    }
    if (xs.length === 0) continue;
    order.length = 0;
    for (let k = 0; k < xs.length; k++) order.push(k);
    order.sort((p, q) => xs[p] - xs[q]);
    // Winding at x = Σ d over crossings strictly right of x.
    let k = 0;
    let wind = total;
    for (let gx = 0; gx < w; gx++) {
      const px = ox + gx * cellMm;
      while (k < order.length && xs[order[k]] <= px) {
        wind -= ds[order[k]];
        k++;
      }
      if (wind !== 0) cells[gy * w + gx] = 1;
    }
  }
  return { w, h, cellMm, ox, oy, cells };
}

/** Chamfer distance transform (3,4) in cell units; 0 outside. */
export function distanceTransform(g: Grid): Float32Array {
  const { w, h, cells } = g;
  const dt = new Float32Array(w * h);
  const BIG = 1e6;
  for (let i = 0; i < w * h; i++) dt[i] = cells[i] ? BIG : 0;
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : dt[y * w + x]);
  // forward
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!cells[y * w + x]) continue;
      let v = dt[y * w + x];
      v = Math.min(v, at(x - 1, y) + 3, at(x, y - 1) + 3, at(x - 1, y - 1) + 4, at(x + 1, y - 1) + 4);
      dt[y * w + x] = v;
    }
  // backward
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      if (!cells[y * w + x]) continue;
      let v = dt[y * w + x];
      v = Math.min(v, at(x + 1, y) + 3, at(x, y + 1) + 3, at(x + 1, y + 1) + 4, at(x - 1, y + 1) + 4);
      dt[y * w + x] = v;
    }
  for (let i = 0; i < w * h; i++) dt[i] /= 3; // normalize so orthogonal step = 1
  return dt;
}

/** Zhang–Suen thinning to a 1-cell skeleton. */
function thin(g: Grid): Uint8Array {
  const { w, h } = g;
  const s = g.cells.slice();
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : s[y * w + x]);
  let changed = true;
  const toClear: number[] = [];
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      toClear.length = 0;
      for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
          if (!s[y * w + x]) continue;
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y),
            p5 = at(x + 1, y + 1), p6 = at(x, y + 1), p7 = at(x - 1, y + 1),
            p8 = at(x - 1, y), p9 = at(x - 1, y - 1);
          const nb = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (nb < 2 || nb > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let trans = 0;
          for (let k = 0; k < 8; k++) if (seq[k] === 0 && seq[k + 1] === 1) trans++;
          if (trans !== 1) continue;
          if (step === 0) {
            if (p2 * p4 * p6 !== 0) continue;
            if (p4 * p6 * p8 !== 0) continue;
          } else {
            if (p2 * p4 * p8 !== 0) continue;
            if (p2 * p6 * p8 !== 0) continue;
          }
          toClear.push(y * w + x);
        }
      if (toClear.length) {
        changed = true;
        for (const idx of toClear) s[idx] = 0;
      }
    }
  }
  return s;
}

/**
 * Trace a skeleton into stroke polylines. Unlike a naive split-at-every-junction
 * tracer (which shatters an s or a serif stem into stubby fragments that don't
 * satin cleanly), this builds the skeleton's graph and then CHAINS the little
 * segments straight through each junction — at a junction it continues onto the
 * segment whose direction best lines up with where it was heading. The result is
 * a handful of long, smooth strokes per glyph instead of a pile of fragments.
 */
function traceSkeleton(skel: Uint8Array, w: number, h: number): [number, number][][] {
  const at = (i: number) => skel[i];
  const X = (i: number) => i % w;
  const Y = (i: number) => Math.floor(i / w);
  const neighbors = (i: number): number[] => {
    const x = X(i), y = Y(i);
    const out: number[] = [];
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const ax = x + dx, ay = y + dy;
        if (ax >= 0 && ay >= 0 && ax < w && ay < h && at(ay * w + ax)) out.push(ay * w + ax);
      }
    return out;
  };
  const degI = (i: number) => neighbors(i).length;
  const isNode = (i: number) => skel[i] && degI(i) !== 2; // endpoint or junction

  // --- 1. Extract segments: deg-2 chains between two nodes. -------------------
  const segs: number[][] = [];
  const seen = new Set<string>(); // `${node}->${firstStep}` so each is walked once
  for (let i = 0; i < w * h; i++) {
    if (!isNode(i)) continue;
    for (const start of neighbors(i)) {
      const key = `${i}->${start}`;
      if (seen.has(key)) continue;
      const cells = [i];
      let prev = i, cur = start;
      for (;;) {
        cells.push(cur);
        if (isNode(cur)) break;
        const next = neighbors(cur).find((n) => n !== prev);
        if (next === undefined) break;
        prev = cur;
        cur = next;
        if (cells.length > w * h) break; // safety
      }
      seen.add(key);
      seen.add(`${cells[cells.length - 1]}->${cells[cells.length - 2]}`);
      if (cells.length >= 2) segs.push(cells);
    }
  }

  // Direction (unit) leaving `cells[0]`, sampled a few cells in for stability.
  const headDir = (cells: number[]): [number, number] => {
    const k = Math.min(cells.length - 1, 4);
    const dx = X(cells[k]) - X(cells[0]);
    const dy = Y(cells[k]) - Y(cells[0]);
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  };

  // --- 2. Adjacency of segments at each node. --------------------------------
  const incident = new Map<number, { si: number; atStart: boolean }[]>();
  const add = (node: number, si: number, atStart: boolean) => {
    const list = incident.get(node) ?? [];
    list.push({ si, atStart });
    incident.set(node, list);
  };
  segs.forEach((c, si) => {
    add(c[0], si, true);
    add(c[c.length - 1], si, false);
  });

  // --- 3. Chain segments straight through junctions. -------------------------
  const used = new Array(segs.length).fill(false);
  const oriented = (si: number, atStart: boolean) =>
    atStart ? segs[si] : [...segs[si]].reverse();

  const buildChain = (si: number, atStart: boolean): [number, number][] => {
    used[si] = true;
    const cells = oriented(si, atStart);
    for (;;) {
      const end = cells[cells.length - 1];
      if (degI(end) === 1) break; // real stroke terminal
      // Direction arriving at the junction (pointing in).
      const k = Math.min(cells.length - 1, 4);
      let ix = X(end) - X(cells[cells.length - 1 - k]);
      let iy = Y(end) - Y(cells[cells.length - 1 - k]);
      const il = Math.hypot(ix, iy) || 1;
      ix /= il;
      iy /= il;
      // Pick the unused continuation that bends the least.
      let best = -1, bestStart = true, bestDot = -2;
      for (const inc of incident.get(end) ?? []) {
        if (used[inc.si]) continue;
        const [lx, ly] = headDir(oriented(inc.si, inc.atStart));
        const dot = ix * lx + iy * ly; // ~1 == dead straight
        if (dot > bestDot) {
          bestDot = dot;
          best = inc.si;
          bestStart = inc.atStart;
        }
      }
      // Only chain through a junction when the continuation is genuinely straight
      // (≲55° bend). A loose threshold welds a bowl onto a stem (B, R) or a bar
      // (e, A); the centerline then kinks at the junction and the satin throws fan
      // into a spray. Breaking there yields a clean column per stroke — the throws
      // stay parallel and the crossing column covers the junction.
      if (best < 0 || bestDot < 0.55) break;
      used[best] = true;
      const more = oriented(best, bestStart);
      for (let i = 1; i < more.length; i++) cells.push(more[i]);
    }
    return cells.map((c) => [X(c), Y(c)] as [number, number]);
  };

  const lines: [number, number][][] = [];
  // Prefer strokes that begin at a real terminal so columns run end to end.
  segs.forEach((c, si) => {
    if (used[si]) return;
    if (degI(c[0]) === 1) lines.push(buildChain(si, true));
    else if (degI(c[c.length - 1]) === 1) lines.push(buildChain(si, false));
  });
  // Any leftover segments (junction-only cycles).
  segs.forEach((_, si) => {
    if (!used[si]) lines.push(buildChain(si, true));
  });

  // --- 4. Pure loops (all deg-2, no node) — e.g. the ring of an o. -----------
  const inSeg = new Uint8Array(w * h);
  for (const c of segs) for (const i of c) inSeg[i] = 1;
  const visited = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!skel[i] || inSeg[i] || visited[i]) continue;
    const line: [number, number][] = [];
    let cur = i, prev = -1;
    for (;;) {
      line.push([X(cur), Y(cur)]);
      visited[cur] = 1;
      const next = neighbors(cur).find((n) => n !== prev && !visited[n]);
      if (next === undefined) break;
      prev = cur;
      cur = next;
    }
    if (line.length >= 2) lines.push(line);
  }

  return lines.filter((l) => l.length >= 2);
}

/**
 * Distance from `o` along unit `dir` to the first crossing of any ring edge,
 * searching only up to `maxDist`. Returns `maxDist` when nothing is hit within
 * range — so a throw at a junction (where the perpendicular ray would otherwise
 * shoot clear across the glyph and out the far side) is capped instead of running
 * away. This lets us land each rail ON the true glyph outline rather than at the
 * distance-transform estimate, which is what makes the satin edge crisp.
 */
function rayHit(o: Point, dir: Point, rings: Path[], maxDist: number): number {
  let best = maxDist;
  for (const ring of rings) {
    const m = ring.length;
    for (let i = 0; i < m; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % m];
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const denom = dir.x * ey - dir.y * ex;
      if (Math.abs(denom) < 1e-9) continue; // ray parallel to edge
      const t = ((a.x - o.x) * ey - (a.y - o.y) * ex) / denom; // along ray
      const u = ((a.x - o.x) * dir.y - (a.y - o.y) * dir.x) / denom; // along edge
      if (t > 1e-4 && t < best && u >= -1e-6 && u <= 1 + 1e-6) best = t;
    }
  }
  return best;
}

/** Distance (mm) from point `p` to the nearest segment of polyline `line`. */
function distToPolyline(p: Point, line: Path): number {
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy || 1e-9;
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    if (d < best) best = d;
  }
  return best;
}

/**
 * MITER: clip a rail half-width so the rail never crosses into a neighbouring
 * column's territory. Where two columns meet, each owns the points nearer its own
 * centerline; the boundary is the bisector. A throw cast `half` mm off the
 * centerline along `dir` is pulled back to the bisector so the two columns ABUT
 * along a clean seam instead of overlapping (thread build-up) or fanning across
 * each other. Away from any junction the neighbours are far, so nothing is clipped.
 */
function clipToTerritory(c: Point, dir: Point, half: number, siblings: Path[]): number {
  if (siblings.length === 0 || half <= 0) return half;
  let t = half;
  for (let iter = 0; iter < 4; iter++) {
    const q = { x: c.x + dir.x * t, y: c.y + dir.y * t };
    let dSib = Infinity;
    for (const s of siblings) {
      const d = distToPolyline(q, s);
      if (d < dSib) dSib = d;
    }
    if (t <= dSib + 1e-3) break; // q is in our own territory (own dist t ≤ sibling dist)
    t = dSib; // pull back toward the bisector and re-test
  }
  // Carry a hair PAST the bisector (a seam allowance) so meeting columns overlap
  // by a sub-stitch sliver instead of leaving a pixel gap — a real mitred seam is
  // never a hairline butt. Capped at the true edge so it can't bulge the stroke.
  return Math.min(half, t + (t < half ? SEAM_ALLOWANCE_MM : 0));
}

/** Unit normal at point i of a centerline (average of adjacent segment normals). */
function normalAt(line: Point[], i: number, closed: boolean): Point {
  const n = line.length;
  const prev = closed ? line[(i - 1 + n) % n] : line[i > 0 ? i - 1 : i];
  const next = closed ? line[(i + 1) % n] : line[i < n - 1 ? i + 1 : i];
  const dx = next.x - prev.x;
  const dy = next.y - prev.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: -dy / len, y: dx / len };
}

/** Half-width (mm) sampled from the distance transform at a millimeter point. */
function halfWidthAtMm(dt: Float32Array, g: Grid, x: number, y: number): number {
  const gx = Math.round((x - g.ox) / g.cellMm);
  const gy = Math.round((y - g.oy) / g.cellMm);
  if (gx < 0 || gy < 0 || gx >= g.w || gy >= g.h) return g.cellMm;
  return Math.max(g.cellMm, dt[gy * g.w + gx] * g.cellMm);
}

/** Light moving-average smoothing of a width profile (keeps the column even). */
function smoothWidths(halves: number[], closed: boolean): number[] {
  const n = halves.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let k = -2; k <= 2; k++) {
      const j = closed ? (i + k + n) % n : i + k;
      if (j < 0 || j >= n) continue;
      sum += halves[j];
      count++;
    }
    out[i] = sum / count;
  }
  return out;
}

/** 3-tap moving average over a rail, preserving open endpoints (loops wrap). */
/** Index-preserving box smoothing over ±`win` samples — the heavy version for
 *  long traced bands (see the call site). Open ends stay pinned. */
function smoothRailWindowed(rail: Point[], closed: boolean, win: number): Point[] {
  const n = rail.length;
  if (n < 5) return rail;
  const out: Point[] = new Array(n);
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      out[i] = { ...rail[i] };
      continue;
    }
    // Near an open end, shrink the window so it stays symmetric (no drift).
    const w = closed ? win : Math.min(win, i, n - 1 - i);
    let sx = 0, sy = 0, c = 0;
    for (let k = -w; k <= w; k++) {
      const j = closed ? (i + k + n) % n : i + k;
      sx += rail[j].x;
      sy += rail[j].y;
      c++;
    }
    out[i] = { x: sx / c, y: sy / c };
  }
  return out;
}

/** Do two satin throws (as segments) properly cross? Shared endpoints (an
 *  already-collapsed fan pivot) don't count. */
function throwsCross(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  const d = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const eps = 1e-9;
  const d1 = d(a1, a2, b1);
  const d2 = d(a1, a2, b2);
  const d3 = d(b1, b2, a1);
  const d4 = d(b1, b2, a2);
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
         ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

function smoothRail(rail: Point[], closed: boolean): Point[] {
  const n = rail.length;
  if (n < 3) return rail;
  const out = rail.map((p) => ({ ...p }));
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) continue;
    const a = rail[closed ? (i - 1 + n) % n : i - 1];
    const b = rail[i];
    const c = rail[closed ? (i + 1) % n : i + 1];
    out[i] = { x: (a.x + 2 * b.x + c.x) / 4, y: (a.y + 2 * b.y + c.y) / 4 };
  }
  return out;
}

/** Arc-length moving average of a polyline: resample at a fine step, average each
 *  sample over ±`radiusMm` of arc, endpoints pinned (loops wrap). Used to take the
 *  trace's undulation out of a regularized line-art centerline — a stiffer low-pass
 *  than the light vertex smoothing every centerline already gets. */
function lowPassPath(path: Point[], radiusMm: number, closed: boolean): Point[] {
  const step = 0.4;
  const pts = resampleByDistance(path, step);
  const n = pts.length;
  if (n < 3) return path;
  const win = Math.max(1, Math.round(radiusMm / step));
  const out: Point[] = new Array(n);
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      out[i] = { ...pts[i] };
      continue;
    }
    // Near an open end the window shrinks symmetrically so the line can't drift.
    const w = closed ? win : Math.min(win, i, n - 1 - i);
    let sx = 0, sy = 0, c = 0;
    for (let k = -w; k <= w; k++) {
      const j = closed ? (i + k + n) % n : i + k;
      sx += pts[j].x;
      sy += pts[j].y;
      c++;
    }
    out[i] = { x: sx / c, y: sy / c };
  }
  return out;
}

/** Least-squares (Kåsa) circle fit. Returns the circle and the max radial
 *  deviation of the points from it, or null for degenerate input. */
function fitCircle(pts: Point[]): { cx: number; cy: number; r: number; maxDev: number } | null {
  const n = pts.length;
  if (n < 5) return null;
  // Solve [Sxx Sxy Sx; Sxy Syy Sy; Sx Sy n] · [A B C]ᵀ = [Sxz Syz Sz]
  // for x²+y² = A·x + B·y + C (center (A/2, B/2), r² = C + A²/4 + B²/4).
  let Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, Sxz = 0, Syz = 0, Sz = 0;
  for (const p of pts) {
    const z = p.x * p.x + p.y * p.y;
    Sx += p.x; Sy += p.y; Sxx += p.x * p.x; Syy += p.y * p.y; Sxy += p.x * p.y;
    Sxz += p.x * z; Syz += p.y * z; Sz += z;
  }
  const m = [
    [Sxx, Sxy, Sx],
    [Sxy, Syy, Sy],
    [Sx, Sy, n],
  ];
  const v = [Sxz, Syz, Sz];
  // Gaussian elimination with partial pivoting (3×3).
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
    if (Math.abs(m[piv][col]) < 1e-9) return null;
    [m[col], m[piv]] = [m[piv], m[col]];
    [v[col], v[piv]] = [v[piv], v[col]];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r][col] / m[col][col];
      for (let c = col; c < 3; c++) m[r][c] -= f * m[col][c];
      v[r] -= f * v[col];
    }
  }
  const A = v[0] / m[0][0];
  const B = v[1] / m[1][1];
  const C = v[2] / m[2][2];
  const cx = A / 2;
  const cy = B / 2;
  const r2 = C + cx * cx + cy * cy;
  if (!(r2 > 0)) return null;
  const r = Math.sqrt(r2);
  let maxDev = 0;
  for (const p of pts) {
    maxDev = Math.max(maxDev, Math.abs(Math.hypot(p.x - cx, p.y - cy) - r));
  }
  return { cx, cy, r, maxDev };
}

/** Angular span (deg) a polyline covers around a center, plus which 1° bins it
 *  touches (for union-of-arcs coverage). */
function arcBins(pts: Point[], cx: number, cy: number): Uint8Array {
  const bins = new Uint8Array(360);
  const angOf = (p: Point) => {
    let a = (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI;
    if (a < 0) a += 360;
    return a;
  };
  for (let i = 1; i < pts.length; i++) {
    const a0 = angOf(pts[i - 1]);
    const a1 = angOf(pts[i]);
    // Walk the short way between consecutive samples.
    let d = a1 - a0;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    const steps = Math.max(1, Math.ceil(Math.abs(d)));
    for (let s = 0; s <= steps; s++) {
      let a = a0 + (d * s) / steps;
      if (a < 0) a += 360;
      bins[Math.floor(a) % 360] = 1;
    }
  }
  return bins;
}

/** An exact circle polyline (closed: first point repeated last). */
function circlePath(cx: number, cy: number, r: number, stepMm = 0.8): Point[] {
  const n = Math.max(24, Math.ceil((2 * Math.PI * r) / stepMm));
  const pts: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}

/** Straight-snap a centerline to its exact chord when every point sits within
 *  the (regularize-scaled) tolerance of it. Shared by pass 1 and the annulus
 *  clipper (whose leftover tails deserve the same treatment). */
/** A turn at least this sharp (degrees, measured over CORNER_WIN_MM either
 *  side) is a CORNER that splits a centerline into separate strokes. */
const CORNER_SPLIT_DEG = 60;
const CORNER_WIN_MM = 1.5;

/** Split a CLOSED centerline (first point repeated last) at its hard corners.
 *  A skeleton loop starts at an arbitrary cell, usually mid-side, so its turns
 *  are measured on the ring unrolled past its seam; it is then cut open at a
 *  corner. A loop without one (a circle, an oval) stays whole. */
function splitLoopAtCorners(loop: Point[]): { pieces: Point[][]; split: boolean } {
  const ring = loop.slice(0, -1);
  const n = ring.length;
  if (n < 3) return { pieces: [loop], split: false };
  const first = splitAtCorners([...ring, ...ring, ...ring]);
  // The first cut that lies inside the middle lap is a true corner of the ring.
  let at = 0;
  for (const piece of first.slice(0, -1)) {
    at += piece.length - 1;
    if (at >= n) break;
  }
  if (first.length < 2 || at < n || at >= 2 * n) return { pieces: [loop], split: false };
  const k = at % n;
  return { pieces: splitAtCorners([...ring.slice(k), ...ring.slice(0, k), ring[k]]), split: true };
}

/** Spline a simplified centerline WITHOUT letting it leave the skeleton. The
 *  simplified path keeps only the two ends of a 20mm side; where a curve follows,
 *  the spline's tangent at the shared point swings the whole side outward (a mug's
 *  wall bulged over a millimetre). The raw skeleton knows how far each stretch
 *  really bows off its chord, so the spline's bow is scaled back to that: a
 *  straight side stays straight, a gentle curve keeps its curve. */
const SPLINE_BOW_MIN_MM = 0.1;
function splineAlong(piece: Point[], raw: Point[]): Point[] {
  const out = smoothPath(piece, { maxSegmentMm: 0.8 });
  if (piece.length < 3) return out;
  const same = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-6;
  const meanBow = (pts: Point[], a: Point, b: Point): number => {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (!pts.length || len < 1e-9) return 0;
    return pts.reduce((t, p) => t + ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len, 0) / pts.length;
  };
  const closed = same(raw[0], raw[raw.length - 1]);
  const ring = closed ? raw.slice(0, -1) : raw;
  let ri = ring.findIndex((p) => same(p, piece[0]));
  let oi = 0;
  for (let k = 1; k < piece.length && ri >= 0; k++) {
    const a = piece[k - 1];
    const b = piece[k];
    const real: Point[] = [];
    let walked = 0;
    do {
      ri = closed ? (ri + 1) % ring.length : ri + 1;
      walked++;
      if (ri < ring.length && !same(ring[ri], b)) real.push(ring[ri]);
    } while (ri < ring.length && walked <= ring.length && !same(ring[ri], b));
    let oj = oi + 1;
    while (oj < out.length - 1 && !same(out[oj], b)) oj++;
    const bow = meanBow(out.slice(oi + 1, oj), a, b);
    if (Math.abs(bow) > SPLINE_BOW_MIN_MM) {
      const scale = Math.max(0, Math.min(1, meanBow(real, a, b) / bow));
      const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      for (let i = oi + 1; i < oj; i++) {
        const t = ((out[i].x - a.x) * (b.x - a.x) + (out[i].y - a.y) * (b.y - a.y)) / l2;
        const fx = a.x + (b.x - a.x) * t;
        const fy = a.y + (b.y - a.y) * t;
        out[i] = { x: fx + (out[i].x - fx) * scale, y: fy + (out[i].y - fy) * scale };
      }
    }
    oi = oj;
  }
  return out;
}

/** Where a straight bar REALLY lies, read off the outline: the chord moved to the
 *  middle of the ink, and the bar's half-width. A snapped chord runs through its
 *  two END points, and those are the least reliable: a skeleton cuts its corners,
 *  so a mug's 37mm rim ended on the line's inner edge, lay tilted across it and
 *  sewed at half its width. Each end is centred on its own; medians ignore the
 *  rows where other strokes join. */
function measureBar(bar: Point[], oriented: Path[]): { ends: [Point, Point]; shift: number; half: number } | null {
  const a = bar[0];
  const b = bar[bar.length - 1];
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < STRAIGHT_SNAP_MIN_MM) return null;
  const n = { x: -(b.y - a.y) / len, y: (b.x - a.x) / len };
  const rows: { off: number; half: number }[] = [];
  const MAX_HALF = 6;
  for (const p of resampleByDistance([a, b], 0.4)) {
    if (!inside(p.x, p.y, oriented)) continue;
    const up = rayHit(p, n, oriented, MAX_HALF);
    const down = rayHit(p, { x: -n.x, y: -n.y }, oriented, MAX_HALF);
    if (up < MAX_HALF && down < MAX_HALF) rows.push({ off: (up - down) / 2, half: (up + down) / 2 });
  }
  if (rows.length < 6) return null;
  const mid = (v: number[]) => v.sort((x, y) => x - y)[v.length >> 1];
  // Median offset of the first and last third, carried out to the two ends.
  const third = Math.floor(rows.length / 3);
  const o1 = mid(rows.slice(0, third).map((q) => q.off));
  const o2 = mid(rows.slice(-third).map((q) => q.off));
  const lean = (o2 - o1) / 4;
  const at = (p: Point, o: number): Point => ({ x: p.x + n.x * o, y: p.y + n.y * o });
  return {
    ends: [at(a, o1 - lean), at(b, o2 + lean)],
    shift: Math.max(Math.abs(o1 - lean), Math.abs(o2 + lean)),
    half: mid(rows.map((q) => q.half)),
  };
}

/** Split an open centerline at its hard corners (see CORNER_SPLIT_DEG). */
function splitAtCorners(path: Point[]): Point[][] {
  if (path.length < 3) return [path];
  const dir = (i: number, sign: 1 | -1): [number, number] | null => {
    let d = 0, j = i;
    while (j + sign >= 0 && j + sign < path.length && d < CORNER_WIN_MM) {
      d += Math.hypot(path[j + sign].x - path[j].x, path[j + sign].y - path[j].y);
      j += sign;
    }
    if (j === i || d < CORNER_WIN_MM * 0.6) return null; // too close to an end to judge
    const dx = (path[j].x - path[i].x) * sign, dy = (path[j].y - path[i].y) * sign;
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  };
  const turn = path.map((_, i) => {
    const a = dir(i, -1), b = dir(i, 1);
    return a && b ? (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1]))) * 180) / Math.PI : 0;
  });
  // One cut per corner: the sharpest vertex of each run of sharp vertices
  // lying within one measuring window of each other (a simplified path's
  // two bottom corners are ADJACENT vertices but 12mm apart — two corners).
  const cuts: number[] = [];
  for (let i = 1; i < path.length - 1; i++) {
    if (turn[i] < CORNER_SPLIT_DEG) continue;
    let k = i;
    while (
      k + 1 < path.length - 1 &&
      turn[k + 1] >= CORNER_SPLIT_DEG &&
      Math.hypot(path[k + 1].x - path[k].x, path[k + 1].y - path[k].y) <= CORNER_WIN_MM
    )
      k++;
    let best = i;
    for (let m = i; m <= k; m++) if (turn[m] > turn[best]) best = m;
    cuts.push(best);
    i = k;
  }
  if (!cuts.length) return [path];
  const out: Point[][] = [];
  let start = 0;
  for (const c of cuts) {
    out.push(path.slice(start, c + 1));
    start = c;
  }
  out.push(path.slice(start));
  return out;
}

function maybeStraightSnap(center: Point[], regularize: boolean): Point[] {
  if (center.length <= 2) return center;
  const a = center[0];
  const b = center[center.length - 1];
  const chord = Math.hypot(b.x - a.x, b.y - a.y);
  if (chord < STRAIGHT_SNAP_MIN_MM) return center;
  const devTol = regularize
    ? Math.min(REGULARIZE_SNAP_DEV_MAX_MM, Math.max(STRAIGHT_SNAP_MAX_DEV_MM, chord * REGULARIZE_SNAP_DEV_FRAC))
    : STRAIGHT_SNAP_MAX_DEV_MM;
  let maxDev = 0;
  for (const p of center) {
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (chord * chord)));
    maxDev = Math.max(maxDev, Math.hypot(p.x - (a.x + (b.x - a.x) * t), p.y - (a.y + (b.y - a.y) * t)));
    if (maxDev > devTol) return center;
  }
  return [a, b];
}

/** A skeleton branch is a closed loop (o, e-counter, …) if its ends meet. */
function isLoop(branch: [number, number][]): boolean {
  if (branch.length < 8) return false;
  const [ax, ay] = branch[0];
  const [bx, by] = branch[branch.length - 1];
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by)) <= 1.6;
}

export interface MedialOptions {
  density: number;
  /** grid cell size in mm (default 0.4). */
  cellMm?: number;
  /** pull-compensation scale (fabric multiplier); 0 disables it (default 0). */
  pullScale?: number;
  /** Treat the region as auto-traced LINE ART (a cartoon's pen strokes): smooth
   *  the centerlines harder, snap long near-straight strokes to exact chords,
   *  and hold each column to a constant width (its own median) so the trace's
   *  bead-and-pinch noise never reaches the satin. */
  regularize?: boolean;
}

/**
 * mm a rail is pushed past the sampled stroke edge so the satin fully covers the
 * boundary instead of leaving a thin gap where the distance transform rounds in.
 */
const OVERSHOOT_MM = 0.1;

/** One satin stroke: the smoothed centerline (for underlay), throws, and the
 *  stroke's representative (median) full width in mm. */
export interface SatinColumn {
  centerline: Path;
  throws: Path;
  /** The throws BEFORE fan densification — what the throw selector produced on
   *  its own. The satin-acceptance gate judges THESE: densification papers over
   *  caustic pitch gaps on a genuine stroke, but it must not lift a borderline
   *  BLOB (whose columns structurally miss part of the shape) over the
   *  acceptance bar — a compact tongue blob sewed 0.93 real coverage as
   *  gate-passing satin exactly that way, where the old rejection fell back to
   *  tatami and covered fully. */
  gateThrows: Path;
  widthMm: number;
  /** The two smoothed edge rails of the stroke (aligned, equal length). Lets a
   *  caller fill the column with parallel passes ALONG the stroke (between the
   *  rails) instead of satin throws ACROSS it — a clean solid band that never fans
   *  into a starburst on a wide ring. */
  left: Path;
  right: Path;
}

/**
 * Just the throws per skeleton branch (back-compat for coverage checks/tests).
 */
export function medialSatin(rings: Path[], opts: MedialOptions): Path[] {
  return medialColumns(rings, opts).map((c) => c.throws);
}

/**
 * Build satin columns down the medial axis of a fill region — one per skeleton
 * branch — returning each stroke's smoothed centerline (for a centerline
 * underlay) and its throws. Width tracks the real stroke (so serifs and tapers
 * stay covered) and closed loops (the ring of an o, the bowl of an e) are
 * stitched all the way around. Returns `[]` if the region is too
 * small/degenerate to skeletonize (the caller then falls back to a reliable fill).
 */
export function medialColumns(rings: Path[], opts: MedialOptions): SatinColumn[] {
  const cellMm = opts.cellMm ?? 0.4;
  const oriented = orientByDepth(rings);
  const grid = rasterize(oriented, cellMm);
  if (!grid) return [];

  const dt = distanceTransform(grid);
  const skel = thin(grid);
  const branches = traceSkeleton(skel, grid.w, grid.h);

  // Pass 1 — clean centerline per skeleton branch.
  const prepped: { center: Path; loop: boolean; straight: boolean }[] = [];
  for (const branch of branches) {
    if (branch.length < 2) continue;
    let loop = isLoop(branch);
    // Raw centerline in mm from the skeleton cells.
    const raw: Point[] = branch.map(([gx, gy]) => ({
      x: grid.ox + gx * cellMm,
      y: grid.oy + gy * cellMm,
    }));
    if (loop) raw.push({ ...raw[0] }); // close the ring

    // Prune thinning spurs and stray stubs — tiny branches that aren't real
    // strokes (they otherwise stitch as little floating boxes).
    if (polylineLength(raw) < MIN_BRANCH_MM) continue;

    // Clean the centerline: drop the pixel staircase, then smooth it. Regularized
    // line-art gets a stiffer low-pass on top — a cartoon stroke's undulation is
    // trace noise, and the pen line a digitizer would draw through it is smooth.
    // Corners are found on the simplified path BEFORE smoothing: smoothPath
    // rounds a 90° corner over millimetres, and no turn survives it.
    const simplified = douglasPeucker(raw, cellMm * 1.2);
    if (simplified.length < 2) continue;
    // CORNER SPLIT (before any low-pass): a branch that turns a hard corner —
    // a window frame's left side, bottom and right side came out as ONE
    // U-shaped branch — is several strokes. Smoothed whole, the regularizer
    // cut both corners, the centerline drifted ~1.7mm into the window (the
    // outline "sagged"), and its width measured 0.14mm so it sewed as a thin
    // run. Each side becomes its own column; junction mends close the corner.
    // Only for REGULARIZED centerlines (line art, lettering): their stiff
    // low-pass is what cuts a corner; other skeletons (turned fills, plain
    // satin) keep their corners whole and their proven geometry.
    // A closed outline (a box, a mug, a frame) has corners too: cut there, its
    // sides are open strokes. Left whole, the smoothing bowed a mug's straight
    // rim 3mm clear of the drawn line.
    let pieces = [simplified];
    if (opts.regularize && loop) {
      const cut = splitLoopAtCorners(simplified);
      pieces = cut.pieces;
      if (cut.split) loop = false;
    } else if (opts.regularize) {
      pieces = splitAtCorners(simplified);
    }
    for (const piece of pieces) {
      if (pieces.length > 1 && polylineLength(piece) < MIN_BRANCH_MM) continue;
      const cartoonScale = !!opts.regularize && polylineLength(piece) >= REGULARIZE_MIN_BRANCH_MM;
      let center = cartoonScale ? splineAlong(piece, raw) : smoothPath(piece, { maxSegmentMm: 0.8 });
      if (center.length < 2) continue;
      if (opts.regularize && center.length > 2 && polylineLength(center) >= REGULARIZE_MIN_BRANCH_MM) {
        center = lowPassPath(center, REGULARIZE_SMOOTH_MM, loop);
      }
      // STRAIGHT-SNAP: a branch whose every point lies within a trace-noise bow
      // of its own end-to-end chord IS a straight stroke (a ladder rail segment,
      // a rung, a window bar) — replace it with the exact chord so the satin lies
      // dead straight. Endpoints are preserved, so junction meeting points don't
      // move; loops and genuinely curved branches (which bow far past the
      // tolerance) are untouched. Regularized line-art snaps more eagerly (the
      // allowance grows with the chord): a long wavy rail is a straight bar.
      if (!loop) center = maybeStraightSnap(center, !!opts.regularize);
      // (Not on a letter's short strokes: there most rows lie in the junctions.)
      if (cartoonScale && center.length === 2) {
        const bar = measureBar(center, oriented);
        // A row on the ink is at most a half-width off centre, and carrying the
        // lean out to the end adds up to half again; more is not this bar.
        if (bar && bar.shift <= 1.5 * bar.half) center = bar.ends;
      }
      prepped.push({ center, loop, straight: center.length === 2 });
    }
  }

  // Pass 1⅛ — split chained branches at CONTESTED junction kinks. In a Y the
  // tracer welds one arm onto the tail (each bends only ~30°, inside the
  // chaining threshold), leaving a KINKED chain: its satin throws fan into a
  // spray at the elbow while the other arm's column piles on top — a scribble
  // on fabric. Junction-cluster pixel noise makes this impossible to judge
  // reliably at trace time, but down here in smoothed mm space the signature
  // is unmistakable: the chain turns hard at the very point where ANOTHER
  // branch's terminal abuts (the junction). A straight pass-through — a T's
  // crossbar, a K or R stem, a crescent spine with rungs — has no kink there
  // and is never touched. Split the chain at the elbow; each stroke then gets
  // its own clean column and the residual fill patches the junction core.
  {
    const KINK_SPLIT_DEG = 25;
    const KINK_WIN_MM = 1.5;
    const ABUT_TOL_MM = Math.max(1.2, cellMm * 3);
    // Direction of travel through vertex i: sampled ~KINK_WIN_MM behind (-1)
    // or ahead (+1), so the pixel staircase can't fake a turn.
    const travelDir = (path: Path, i: number, sign: 1 | -1): [number, number] | null => {
      let dist = 0, j = i;
      while (j + sign >= 0 && j + sign < path.length && dist < KINK_WIN_MM) {
        dist += Math.hypot(path[j + sign].x - path[j].x, path[j + sign].y - path[j].y);
        j += sign;
      }
      if (j === i) return null;
      const dx = (path[j].x - path[i].x) * sign;
      const dy = (path[j].y - path[i].y) * sign;
      const l = Math.hypot(dx, dy) || 1;
      return [dx / l, dy / l];
    };
    for (let pi = 0; pi < prepped.length; pi++) {
      const p = prepped[pi];
      if (p.loop || p.straight || p.center.length < 3) continue;
      // Junction meeting points: every OTHER open branch's terminals.
      const terminals: Point[] = [];
      for (let qi = 0; qi < prepped.length; qi++) {
        const q = prepped[qi];
        if (qi === pi || q.loop) continue;
        terminals.push(q.center[0], q.center[q.center.length - 1]);
      }
      if (!terminals.length) continue;
      let splitAt = -1, worst = KINK_SPLIT_DEG;
      for (let i = 1; i < p.center.length - 1; i++) {
        const din = travelDir(p.center, i, -1);
        const dout = travelDir(p.center, i, 1);
        if (!din || !dout) continue;
        const turn = (Math.acos(Math.max(-1, Math.min(1, din[0] * dout[0] + din[1] * dout[1]))) * 180) / Math.PI;
        if (turn < worst) continue;
        const v = p.center[i];
        if (!terminals.some((t) => Math.hypot(t.x - v.x, t.y - v.y) <= ABUT_TOL_MM)) continue;
        worst = turn;
        splitAt = i;
      }
      if (splitAt < 0) continue;
      const head = p.center.slice(0, splitAt + 1);
      const tail = p.center.slice(splitAt);
      if (polylineLength(head) < MIN_BRANCH_MM || polylineLength(tail) < MIN_BRANCH_MM) continue;
      prepped[pi] = { center: maybeStraightSnap(head, !!opts.regularize), loop: false, straight: false };
      prepped[pi].straight = prepped[pi].center.length === 2;
      prepped.push({ center: maybeStraightSnap(tail, !!opts.regularize), loop: false, straight: false });
      prepped[prepped.length - 1].straight = prepped[prepped.length - 1].center.length === 2;
      pi--; // the shortened head may hide a second contested elbow
    }
  }

  // Pass 1¼ — ANNULUS detection (regularized line art only). A drawn ring — a
  // tire around its hub, a round window frame — has a circular HOLE with a
  // near-constant ink wall around it. The skeleton often chains the ring into
  // neighbouring strokes (so no single branch is the circle), but the hole
  // geometry is unambiguous: fit the hole, profile the wall by ray-casting from
  // the center, and when the wall holds its median around most of the circle,
  // sew ONE exact circular column down the wall's middle and clip every other
  // branch out of the annulus band (the ring covers it; the leftover tails are
  // re-snapped). This is what makes a wheel a complete, precise ring.
  if (opts.regularize) {
    const annulusRings: { center: Path; loop: boolean; straight: boolean }[] = [];
    for (let hi = 0; hi < oriented.length; hi++) {
      const ring = oriented[hi];
      // A hole is contained in an odd number of other rings.
      const probe = ring[0];
      let depth = 0;
      for (let j = 0; j < oriented.length; j++) {
        if (j !== hi && inside(probe.x, probe.y, [oriented[j]])) depth++;
      }
      if (depth % 2 === 0) continue;
      // Judge the whole OUTLINE, not its vertices: a cleaned straight side is two
      // vertices, so a D-shaped hole (a mug's handle) scored as a perfect circle.
      const fit = fitCircle(resampleByDistance([...ring, ring[0]], 0.5));
      if (!fit) continue;
      if (fit.r < CIRCLE_SNAP_MIN_R_MM || fit.r > CIRCLE_SNAP_MAX_R_MM) continue;
      const tol = Math.min(CIRCLE_SNAP_DEV_MAX_MM, Math.max(CIRCLE_SNAP_DEV_MIN_MM, fit.r * CIRCLE_SNAP_DEV_FRAC));
      if (fit.maxDev > tol) continue;
      // Wall profile: crossings along K rays from the center. The crossing
      // nearest the fitted radius is the hole edge; the next one out is the
      // outer edge of the wall (or far away, at a junction opening).
      const K = 72;
      const walls: number[] = [];
      for (let k = 0; k < K; k++) {
        const ang = (k / K) * 2 * Math.PI;
        const dir = { x: Math.cos(ang), y: Math.sin(ang) };
        const ts: number[] = [];
        for (const r2 of oriented) {
          const m = r2.length;
          for (let i = 0; i < m; i++) {
            const a = r2[i];
            const b = r2[(i + 1) % m];
            const ex = b.x - a.x;
            const ey = b.y - a.y;
            const denom = dir.x * ey - dir.y * ex;
            if (Math.abs(denom) < 1e-9) continue;
            const t = ((a.x - fit.cx) * ey - (a.y - fit.cy) * ex) / denom;
            const u = ((a.x - fit.cx) * dir.y - (a.y - fit.cy) * dir.x) / denom;
            if (t > 1e-4 && u >= -1e-6 && u <= 1 + 1e-6) ts.push(t);
          }
        }
        ts.sort((x, y) => x - y);
        let hIdx = -1;
        let hBest = Infinity;
        ts.forEach((t, i2) => {
          const d = Math.abs(t - fit.r);
          if (d < hBest) {
            hBest = d;
            hIdx = i2;
          }
        });
        walls.push(hIdx >= 0 && hBest <= tol + 0.6 && hIdx + 1 < ts.length ? ts[hIdx + 1] - ts[hIdx] : NaN);
      }
      const finite = walls.filter((x) => isFinite(x)).sort((x, y) => x - y);
      if (finite.length < K * ANNULUS_MIN_GOOD_FRAC) continue;
      const med = finite[finite.length >> 1];
      if (med < ANNULUS_WALL_MIN_MM || med > ANNULUS_WALL_MAX_MM) continue;
      const good = walls.filter((x) => isFinite(x) && Math.abs(x - med) <= Math.max(0.5, med * ANNULUS_WALL_TOL_FRAC)).length;
      if (good < K * ANNULUS_MIN_GOOD_FRAC) continue;

      annulusRings.push({ center: circlePath(fit.cx, fit.cy, fit.r + med / 2), loop: true, straight: false });

      // Clip existing branches out of the annulus band; the ring column owns it.
      const bandLo = fit.r - 0.3;
      const bandHi = fit.r + med + 0.3;
      const inBand = (p: Point) => {
        const d = Math.hypot(p.x - fit.cx, p.y - fit.cy);
        return d >= bandLo && d <= bandHi;
      };
      for (let pi = prepped.length - 1; pi >= 0; pi--) {
        const br = prepped[pi];
        if (!br.center.some(inBand)) continue;
        const dense2 = resampleByDistance(br.center, 0.4);
        const subs: Point[][] = [];
        let cur: Point[] = [];
        for (const p of dense2) {
          if (inBand(p)) {
            if (cur.length) {
              subs.push(cur);
              cur = [];
            }
          } else {
            cur.push(p);
          }
        }
        if (cur.length) subs.push(cur);
        const entries = subs
          .filter((s2) => polylineLength(s2) >= MIN_BRANCH_MM)
          .map((s2) => {
            const c2 = maybeStraightSnap(smoothPath(douglasPeucker(s2, 0.3), { maxSegmentMm: 0.8 }), true);
            return { center: c2, loop: false, straight: c2.length === 2 };
          })
          .filter((e) => e.center.length >= 2);
        prepped.splice(pi, 1, ...entries);
      }
    }
    prepped.push(...annulusRings);
  }

  // Pass 1½ — CIRCLE-SNAP + WELD (regularized line art only). A cartoon's round
  // features — tire walls, hubs, round window frames, wheel arches — skeletonize
  // into wobbly arcs, chopped wherever another stroke meets the ring. A hand
  // digitizer draws the circle. So: snap every near-circular branch onto its
  // least-squares circle, and weld arcs of the SAME circle back into one closed
  // circular stroke that sews as a single complete ring of radial satin.
  if (opts.regularize) {
    type ArcFit = { idx: number; cx: number; cy: number; r: number; n: number; bins: Uint8Array };
    const fits: ArcFit[] = [];
    prepped.forEach((p, idx) => {
      const pts = p.center;
      if (pts.length < 5) return;
      const fit = fitCircle(pts);
      if (!fit) return;
      if (fit.r < CIRCLE_SNAP_MIN_R_MM || fit.r > CIRCLE_SNAP_MAX_R_MM) return;
      const tol = Math.min(CIRCLE_SNAP_DEV_MAX_MM, Math.max(CIRCLE_SNAP_DEV_MIN_MM, fit.r * CIRCLE_SNAP_DEV_FRAC));
      if (fit.maxDev > tol) return;
      const bins = arcBins(pts, fit.cx, fit.cy);
      let span = 0;
      for (let i = 0; i < 360; i++) span += bins[i];
      if (!p.loop && span < CIRCLE_SNAP_MIN_SPAN_DEG) return; // a short chord fits any circle
      if (p.loop) {
        // A closed near-circular loop IS the circle.
        prepped[idx] = { center: circlePath(fit.cx, fit.cy, fit.r), loop: true, straight: false };
        return;
      }
      fits.push({ idx, cx: fit.cx, cy: fit.cy, r: fit.r, n: pts.length, bins });
    });

    // Group open arcs by circle identity, largest-radius first.
    fits.sort((a, b) => b.r - a.r);
    const grouped = new Set<number>();
    const drop = new Set<number>();
    for (let i = 0; i < fits.length; i++) {
      if (grouped.has(i)) continue;
      const group = [i];
      grouped.add(i);
      for (let j = i + 1; j < fits.length; j++) {
        if (grouped.has(j)) continue;
        const a = fits[i], b = fits[j];
        if (
          Math.hypot(a.cx - b.cx, a.cy - b.cy) <= Math.max(1.0, a.r * 0.15) &&
          Math.abs(a.r - b.r) <= Math.max(0.6, a.r * 0.12)
        ) {
          group.push(j);
          grouped.add(j);
        }
      }
      if (group.length < 2) continue;
      // Union coverage of the group's arcs around the (weighted) common circle.
      let wc = 0, cx = 0, cy = 0, r = 0;
      for (const g of group) {
        const f = fits[g];
        cx += f.cx * f.n; cy += f.cy * f.n; r += f.r * f.n; wc += f.n;
      }
      cx /= wc; cy /= wc; r /= wc;
      const union = new Uint8Array(360);
      for (const g of group) {
        const b = arcBins(prepped[fits[g].idx].center, cx, cy);
        for (let k = 0; k < 360; k++) if (b[k]) union[k] = 1;
      }
      let cover = 0;
      for (let k = 0; k < 360; k++) cover += union[k];
      if (cover < CIRCLE_WELD_MIN_COVER_DEG) continue;
      // Weld: the first member becomes the full circle; the rest are dropped
      // (the ring covers them, junction chops included).
      prepped[fits[group[0]].idx] = { center: circlePath(cx, cy, r), loop: true, straight: false };
      for (let k = 1; k < group.length; k++) drop.add(fits[group[k]].idx);
    }

    // Lone qualifying arcs (a wheel arch, a partial frame) snap ONTO their
    // fitted circle — perfectly round, endpoints kept on the circle at their
    // original angles, winding preserved.
    for (let i = 0; i < fits.length; i++) {
      const f = fits[i];
      if (drop.has(f.idx)) continue;
      const cur = prepped[f.idx];
      if (cur.loop) continue; // already welded to a full circle
      const pts = cur.center;
      const angOf = (p: Point) => Math.atan2(p.y - f.cy, p.x - f.cx);
      // Signed total sweep along the original polyline.
      let sweep = 0;
      for (let k = 1; k < pts.length; k++) {
        let d = angOf(pts[k]) - angOf(pts[k - 1]);
        if (d > Math.PI) d -= 2 * Math.PI;
        if (d < -Math.PI) d += 2 * Math.PI;
        sweep += d;
      }
      const a0 = angOf(pts[0]);
      const steps = Math.max(4, Math.ceil((Math.abs(sweep) * f.r) / 0.8));
      const arc: Point[] = [];
      for (let s = 0; s <= steps; s++) {
        const a = a0 + (sweep * s) / steps;
        arc.push({ x: f.cx + f.r * Math.cos(a), y: f.cy + f.r * Math.sin(a) });
      }
      prepped[f.idx] = { center: arc, loop: false, straight: false };
    }

    if (drop.size) {
      for (const idx of [...drop].sort((a, b) => b - a)) prepped.splice(idx, 1);
    }
  }

  // Pass 2 — build longest-first, each MITERED against the longer strokes (the
  // multi-way junction solver: the dominant stroke runs through, branches abut).
  // Skipped for a huge auto-digitized region (many branches) where the pairwise
  // miter would be costly and crisp junctions matter less than for lettering —
  // EXCEPT for regularized line art, where clean abutment (columns that meet
  // instead of overlapping) is exactly the hand-digitized look being asked for.
  const miter = prepped.length <= MITER_MAX_BRANCHES || !!opts.regularize;
  const order = prepped
    .map((_, i) => i)
    .sort((a, b) => polylineLength(prepped[b].center) - polylineLength(prepped[a].center));
  const columns: SatinColumn[] = [];
  const higher: Path[] = [];
  for (const i of order) {
    const { center, loop, straight } = prepped[i];
    const col = buildColumn(center, loop, oriented, grid, dt, cellMm, opts, true, true, miter ? higher.slice() : [], straight, prepped.length === 1);
    if (col) columns.push(col);
    if (miter) higher.push(douglasPeucker(center, 0.5));
  }
  return dedupeColumns(columns, oriented, cellMm);
}

/**
 * The cleaned medial-axis branch centerlines (mm) — the raw skeleton LIMBS, before
 * the junction mitering `medialColumns` applies to make satin strokes. A Y, a
 * starfish, a cross each yield one polyline per limb. Used by `flowFill` to flow
 * fill rows perpendicular to every limb (where `medialColumns` would collapse them
 * into one dominant stroke). Stubs shorter than `MIN_BRANCH_MM` are pruned.
 */
export function skeletonBranches(rings: Path[], opts: { cellMm?: number } = {}): Path[] {
  const cellMm = opts.cellMm ?? 0.4;
  const oriented = orientByDepth(rings);
  const grid = rasterize(oriented, cellMm);
  if (!grid) return [];
  const branches = traceSkeleton(thin(grid), grid.w, grid.h);
  const out: Path[] = [];
  for (const branch of branches) {
    if (branch.length < 2) continue;
    const raw: Point[] = branch.map(([gx, gy]) => ({
      x: grid.ox + gx * cellMm,
      y: grid.oy + gy * cellMm,
    }));
    if (polylineLength(raw) < MIN_BRANCH_MM) continue;
    const center = smoothPath(douglasPeucker(raw, cellMm * 1.2), { maxSegmentMm: 0.8 });
    if (center.length >= 2) out.push(center);
  }
  return out;
}

/**
 * Build satin columns from EXPLICIT centerlines instead of an auto-traced
 * skeleton — the per-glyph authored decomposition for the flagship font. The
 * caller hands one open polyline per stroke (already in mm, in the region's
 * space); we rasterize the region just for the width/edge raycast, then build a
 * clean column down each stroke. No junction trimming or stub dropping is needed
 * because the author already split the glyph into real strokes that meet cleanly;
 * terminal extension still runs so caps are covered, and the engine's residual
 * fill closes any tiny junction patch. Returns `[]` if the region won't rasterize.
 */
export function columnsFromCenterlines(
  rings: Path[],
  centerlines: Path[],
  opts: MedialOptions,
): SatinColumn[] {
  const cellMm = opts.cellMm ?? 0.3;
  const oriented = orientByDepth(rings);
  const grid = rasterize(oriented, cellMm);
  if (!grid) return [];
  const dt = distanceTransform(grid);

  // Pass 1 — snap every seed onto the stroke's true medial. The authored seeds are
  // eyeballed 2-point strokes; densify, recenter each sample between the glyph
  // edges, and split off any run that strayed off the ink (grazed a counter / ran
  // past a cap). The geometry pins the approximate coordinates to the letterform.
  const centers: Path[] = [];
  for (const cl of centerlines) {
    const seedDense = bridgeOffInkGaps(resampleByDistance(cl, Math.max(0.25, cellMm)), oriented, grid, dt);
    for (const seg of snapToMedial(seedDense, oriented)) {
      const center = smoothPath(seg, { maxSegmentMm: 0.8 });
      if (center.length >= 2) centers.push(center);
    }
  }

  // Pass 2 — build each column MITERED against its neighbours, by PRIORITY: the
  // longest stroke runs THROUGH a junction (covering its core), shorter strokes
  // ABUT it. So each column is clipped only against the LONGER ones already built.
  // This is how a junction is digitized by hand — the main stroke is continuous,
  // the branches butt against it — and it leaves a clean star seam with no core
  // patch (the through-stroke fills the core, so the residual fill has nothing to
  // do there). The miter only needs each neighbour's rough path, so coarsen it.
  const order = centers
    .map((_, i) => i)
    .sort((a, b) => polylineLength(centers[b]) - polylineLength(centers[a]));
  const columns: SatinColumn[] = [];
  const higher: Path[] = []; // coarse centerlines of the longer strokes built so far
  for (const i of order) {
    const col = buildColumn(centers[i], false, oriented, grid, dt, cellMm, opts, true, false, higher.slice());
    if (col) columns.push(col);
    higher.push(douglasPeucker(centers[i], 0.5));
  }
  return columns;
}

/**
 * Re-route the OFF-INK stretches inside an authored seed through the ink.
 * Authored strokes are eyeballed in normalized glyph space, and some cut a
 * corner across a counter — a U's bowl authored as a V, a b/d/p/q bowl as a
 * chord, an A's crossbar a hair above the real bar. snapToMedial then split
 * the stroke at every off-ink stretch, leaving short stubs whose throws
 * scribbled (measured: 13–52% of those seeds lay off the ink, in 2–7 pieces).
 * Each interior gap (ink → off → ink) is replaced by the cheapest path through
 * the ink between its two on-ink ends, where cost favours the stroke's centre
 * ridge (high distance-transform) — so a bowl's seed follows the bowl and a
 * crossbar's follows the bar. Leading/trailing off-ink runs (a seed overshooting
 * a cap) are left alone: dropping them is right. A gap whose detour is absurd
 * (> 3× the chord + 3mm) is left as-is too.
 */
function bridgeOffInkGaps(seed: Point[], oriented: Path[], grid: Grid, dt: Float32Array): Point[] {
  if (seed.length < 3) return seed;
  const inInk = seed.map((p) => inside(p.x, p.y, oriented));
  if (inInk.every(Boolean)) return seed;
  const { w, h, cellMm, ox, oy, cells } = grid;
  const cellOf = (p: Point): number => {
    const gx = Math.round((p.x - ox) / cellMm);
    const gy = Math.round((p.y - oy) / cellMm);
    if (gx < 0 || gy < 0 || gx >= w || gy >= h) return -1;
    const i = gy * w + gx;
    if (cells[i]) return i;
    // The point is on the ink but its cell centre isn't — take an inside neighbour.
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      const x = gx + dx, y = gy + dy;
      if (x >= 0 && y >= 0 && x < w && y < h && cells[y * w + x]) return y * w + x;
    }
    return -1;
  };
  const ridgePath = (from: number, to: number, maxLenMm: number): Point[] | null => {
    const cost = new Float32Array(w * h).fill(Infinity);
    const len = new Float32Array(w * h).fill(Infinity);
    const came = new Int32Array(w * h).fill(-1);
    const open: number[] = [from];
    cost[from] = 0;
    len[from] = 0;
    while (open.length) {
      // Small grids (a glyph): a linear-scan priority queue is plenty.
      let bi = 0;
      for (let k = 1; k < open.length; k++) if (cost[open[k]] < cost[open[bi]]) bi = k;
      const cur = open[bi];
      open[bi] = open[open.length - 1];
      open.pop();
      if (cur === to) break;
      const cx = cur % w, cy = (cur / w) | 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const x = cx + dx, y = cy + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const ni = y * w + x;
          if (!cells[ni]) continue;
          const step = (dx && dy ? Math.SQRT2 : 1) * cellMm;
          const nl = len[cur] + step;
          if (nl > maxLenMm) continue;
          // Ridge preference: a cell deep inside the stroke is cheap, an edge cell dear.
          const nc = cost[cur] + step * (1 + 3 / (1 + dt[ni] / 3));
          if (nc < cost[ni]) {
            if (cost[ni] === Infinity) open.push(ni);
            cost[ni] = nc;
            len[ni] = nl;
            came[ni] = cur;
          }
        }
    }
    if (came[to] < 0 && to !== from) return null;
    const out: Point[] = [];
    for (let i = to; i !== -1; i = came[i]) out.push({ x: ox + (i % w) * cellMm, y: oy + ((i / w) | 0) * cellMm });
    return out.reverse();
  };
  const result: Point[] = [];
  let i = 0;
  while (i < seed.length) {
    if (inInk[i] || result.length === 0) {
      result.push(seed[i]);
      i++;
      continue;
    }
    // An off-ink stretch after some ink: find where the ink resumes.
    let j = i;
    while (j < seed.length && !inInk[j]) j++;
    if (j >= seed.length) break; // trailing overshoot — leave it to snapToMedial (dropped)
    const a = seed[i - 1];
    const b = seed[j];
    const ca = cellOf(a);
    const cb = cellOf(b);
    const chord = Math.hypot(b.x - a.x, b.y - a.y);
    const path = ca >= 0 && cb >= 0 ? ridgePath(ca, cb, 3 * chord + 3) : null;
    if (path && path.length >= 2) result.push(...path.slice(1, -1));
    else for (let k = i; k < j; k++) result.push(seed[k]); // no sensible route: keep the gap
    i = j;
  }
  return result;
}

/**
 * Snap a seed centerline onto the stroke's true medial. At each point we cast a
 * ray perpendicular to the local tangent to both glyph edges; if both are found
 * within a stroke's width the point is moved to their midpoint (so it sits dead
 * centre of the stroke). Points outside the ink — where an eyeballed seed grazed
 * a counter or ran past the cap — are dropped, splitting the seed onto only the
 * part that's really inside the stroke. This lets the authored coordinates be
 * approximate; the geometry pins them to the real letterform.
 */
function snapToMedial(seed: Point[], oriented: Path[]): Point[][] {
  const MAX_HALF = 6; // mm — never reach across to a far stroke at a junction
  // Pass 1 — per seed point: is it on the ink, and where are the two edges
  // across the local normal?
  type Probe = { p: Point; inInk: boolean; nx: number; ny: number; span: number; off: number; hit: boolean };
  const probes: Probe[] = seed.map((p, i) => {
    const a = seed[Math.max(0, i - 1)];
    const b = seed[Math.min(seed.length - 1, i + 1)];
    let tx = b.x - a.x;
    let ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl;
    ty /= tl;
    const nx = -ty;
    const ny = tx;
    if (!inside(p.x, p.y, oriented)) return { p, inInk: false, nx, ny, span: 0, off: 0, hit: false };
    const hitP = rayHit(p, { x: nx, y: ny }, oriented, MAX_HALF);
    const hitM = rayHit(p, { x: -nx, y: -ny }, oriented, MAX_HALF);
    const hit = hitP < MAX_HALF && hitM < MAX_HALF;
    return { p, inInk: true, nx, ny, span: hitP + hitM, off: (hitP - hitM) / 2, hit };
  });
  // JUNCTION ROWS: where another stroke joins (an E's bar meeting its stem),
  // the ray on that side runs down the joining stroke, so the "midpoint" lies
  // inside the branch — recentring there jogged the stem's centerline into
  // every bar and its throws fanned diagonally. A row spanning well beyond the
  // stroke's own typical width is a junction: it takes the offset interpolated
  // from the clean rows either side, so the stroke runs straight through.
  // The stroke's OWN width is read from the narrow end of the spans (lower
  // quartile), not the median: junction rows only ever WIDEN a span, and on a
  // short bar most of the seed lies inside the stem it joins — a 4.6mm E's
  // top bar had more junction rows than clean ones, the median WAS a junction
  // span, every row read as clean, and the bar's centerline dove down the stem.
  const spans = probes.filter((q) => q.hit).map((q) => q.span).sort((x, y) => x - y);
  const ownSpan = spans.length ? spans[Math.floor(spans.length * 0.25)] : 0;
  const clean = probes.map((q) => q.hit && (ownSpan <= 0 || q.span <= ownSpan * JUNCTION_SPAN_MUL));
  const offAt = (i: number): number | null => {
    if (clean[i]) return probes[i].off;
    let l = i - 1;
    while (l >= 0 && !clean[l]) l--;
    let r = i + 1;
    while (r < probes.length && !clean[r]) r++;
    if (l >= 0 && r < probes.length) return probes[l].off + ((probes[r].off - probes[l].off) * (i - l)) / (r - l);
    if (l >= 0) return probes[l].off;
    if (r < probes.length) return probes[r].off;
    return probes[i].hit ? probes[i].off : null; // no clean row at all: legacy recentre
  };
  // Pass 2 — move each on-ink point by its (possibly interpolated) offset;
  // off-ink points split the seed into separate runs, as before.
  const segs: Point[][] = [];
  let cur: Point[] = [];
  const flush = () => {
    if (cur.length >= 2) segs.push(cur);
    cur = [];
  };
  for (let i = 0; i < probes.length; i++) {
    const { p, inInk, nx, ny } = probes[i];
    if (!inInk) {
      flush(); // seed strayed off the ink → end this run, start a fresh one
      continue;
    }
    const off = offAt(i);
    const q = off === null ? { ...p } : { x: p.x + nx * off, y: p.y + ny * off };
    const last = cur[cur.length - 1];
    if (!last || Math.hypot(q.x - last.x, q.y - last.y) > 1e-3) cur.push(q);
  }
  flush();
  return segs;
}

/**
 * Lay one satin column down a single centerline: sample it densely, raycast each
 * rail to the true outline, place throws with density compensation. Shared by the
 * auto (skeleton) and authored paths. `trimJunctions` enables the skeleton-only
 * clean-up (drop junction stubs, pull ballooning/curling junction ends back);
 * authored strokes skip it. Returns `null` if the stroke is too small/degenerate.
 */
function buildColumn(
  center: Point[],
  loop: boolean,
  oriented: Path[],
  grid: Grid,
  dt: Float32Array,
  cellMm: number,
  opts: MedialOptions,
  trimJunctions: boolean,
  dropStubs: boolean,
  siblings: Path[] = [],
  straightBar = false,
  soloBranch = false,
): SatinColumn | null {
  // Densely sample the centerline, build both rails, then place throws with
  // DENSITY COMPENSATION: advance until whichever rail (the outer one on a
  // curve) has moved one stitch spacing, so the convex edge stays evenly
  // covered instead of fanning into gaps and the concave edge naturally packs
  // tighter — the hallmark of crisp, professional satin. Throws are cast
  // perpendicular off the centerline so they never fan at curves/junctions.
  const density = Math.max(0.1, opts.density);
  let dense = resampleByDistance(center, Math.max(0.05, density / 4));
  if (loop && dense.length > 1) {
    const a = dense[0];
    const b = dense[dense.length - 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) > 1e-6) dense.push({ ...a });
  }
  if (dense.length < 2) return null;

  let halves = smoothWidths(
    dense.map((p) => halfWidthAtMm(dt, grid, p.x, p.y) + OVERSHOOT_MM),
    loop,
  );

  // Typical stroke half-width for this column (median of the DT samples). Where
  // strokes meet — B's bowls into the stem, e's bowl into the bar — the inscribed
  // circle balloons, so the raw DT half spikes and the perpendicular ray bolts
  // clear across the glyph; the throws there fan into a spray. Capping each rail
  // a little past the typical width keeps the column the width of its own stroke;
  // the crossing column covers the junction blob. This is what kills the fan.
  const dtHalves = halves.map((h) => Math.max(0, h - OVERSHOOT_MM)).sort((a, b) => a - b);
  let medHalfDt = dtHalves[dtHalves.length >> 1] ?? 0;
  let widthLo = REGULARIZE_WIDTH_LO;
  if (straightBar && opts.regularize && polylineLength(center) >= REGULARIZE_MIN_BRANCH_MM) {
    const bar = measureBar(center, oriented);
    if (bar && Math.abs(bar.half - medHalfDt) <= 2 * cellMm) {
      medHalfDt = bar.half;
      widthLo = MEASURED_BAR_WIDTH_LO;
    }
  }
  // The width cap exists to stop rays bolting across JUNCTION balloons. A
  // SINGLE-branch region (an arch band, a lone stroke) has no junctions — but
  // it does have bends, where the smoothed centerline cuts the corner and the
  // true outer edge sits well past 1.4x the median half-width; the tight cap
  // there clips the rail short and leaves a bare crescent along the apex. Give
  // solo branches the slack to reach their real edge.
  const capMul = soloBranch ? 2.2 : 1.4;
  const widthCap = medHalfDt > 0 ? medHalfDt * capMul : Infinity;
  // A STRAIGHT-SNAPPED auto branch is a straight BAR (a ladder rail, a rung, a
  // window mullion): its true width is constant, and the per-sample DT widths
  // only carry the trace's boundary noise into the rails. Flatten to the
  // median so both rails come out dead straight and parallel. (Authored font
  // strokes never take this path — their width variation is deliberate.)
  if (straightBar && medHalfDt > 0) {
    halves = halves.map(() => medHalfDt + OVERSHOOT_MM);
  }
  // Regularized LINE ART holds every stroke near constant width: a cartoon's pen
  // line doesn't bead and pinch — that's the trace talking. Clamp the width
  // profile to a narrow band around the column's own median so the satin edge
  // draws the line the artist meant. (Genuine junction balloons were already
  // capped above; genuine terminal tapers get trimmed/extended below.)
  const regularBand = opts.regularize && medHalfDt > 0;
  if (regularBand && !straightBar) {
    const lo = medHalfDt * REGULARIZE_WIDTH_LO;
    const hi = medHalfDt * REGULARIZE_WIDTH_HI;
    halves = halves.map((h) => Math.min(hi, Math.max(lo, h - OVERSHOOT_MM)) + OVERSHOOT_MM);
  }

  // Drop junction-stub branches: the little segment at the very center of a Y
  // (a meeting R's stem, bowl and leg) is short and as wide as it is long, not a
  // real stroke. Satining it casts a spray of crossing throws. If a branch isn't
  // elongated (length < ~1.4× its own width) skip it — the strokes that cross
  // the junction already cover that patch. (Loops are always real; authored
  // strokes are trusted.)
  //
  // CRUCIAL REFINEMENT: the length test alone misfires on SHORT REAL STROKES.
  // A T's crossbar or a serif is only ~1.5–2× as long as it is wide, and the
  // junction balloon inflates the median width, so the naive test read it as a
  // stub and silently dropped a third of the letter (coverage then failed and
  // the whole glyph fell back to chewed tatami). The reliable distinction: a
  // real stroke has at least one FREE TERMINAL at the glyph outline, where the
  // width pinches back to the stroke's own half — a junction-center stub is
  // ballooned at BOTH ends. Only drop when both ends are fat.
  if (dropStubs && !loop && medHalfDt > 0 && polylineLength(center) < 2 * medHalfDt * 1.4) {
    // Robust "true stroke half": the lean quartile, immune to junction bloat.
    const leanHalf = dtHalves[Math.floor(dtHalves.length * 0.25)] ?? medHalfDt;
    const endFat = (i: number) => halves[i] - OVERSHOOT_MM > leanHalf * 1.3;
    if (endFat(0) && endFat(halves.length - 1)) return null;
  }

  // Trim JUNCTION ends. A real stroke terminal sits at the glyph outline (small
  // local width, the centerline running straight into the edge); a junction end
  // runs deep into where strokes merge — there the width BALLOONS and the
  // centerline CURLS hard to follow the skeleton into the other stroke. Either
  // one makes the throws fan, so pull each free end back to where the column is
  // both normal width and reasonably straight. The crossing column (plus the
  // residual fill the engine lays over any uncovered junction patch) covers the
  // little wedge we drop. (Loops have no free ends; authored strokes are clean.)
  if (trimJunctions && !loop && medHalfDt > 0 && dense.length >= 6) {
    const fat = medHalfDt * 1.25;
    const minKeep = Math.max(3, Math.floor(dense.length * 0.3));
    // Turn angle (deg) of the centerline at sample i — high near a junction curl.
    const turnAt = (i: number): number => {
      if (i <= 0 || i >= dense.length - 1) return 0;
      const ax = dense[i].x - dense[i - 1].x, ay = dense[i].y - dense[i - 1].y;
      const bx = dense[i + 1].x - dense[i].x, by = dense[i + 1].y - dense[i].y;
      const la = Math.hypot(ax, ay) || 1, lb = Math.hypot(bx, by) || 1;
      const dot = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
      return (Math.acos(dot) * 180) / Math.PI;
    };
    const kink = 7; // deg per ~quarter-stitch step — a hard curl into a junction
    // (a normal bowl turns ~2°/step at this sampling; a junction curl ≳10°).
    let lo = 0;
    let hi = dense.length - 1;
    while (hi - lo + 1 > minKeep && (halves[lo] - OVERSHOOT_MM > fat || turnAt(lo + 1) > kink)) lo++;
    while (hi - lo + 1 > minKeep && (halves[hi] - OVERSHOOT_MM > fat || turnAt(hi - 1) > kink)) hi--;
    if (lo > 0 || hi < dense.length - 1) {
      dense = dense.slice(lo, hi + 1);
      halves = halves.slice(lo, hi + 1);
    }
  }

  // Extend TERMINAL ends out to the stroke cap. Skeleton thinning stops about
  // half a stroke width short of a flat/round terminal, so the cap is left bare
  // and would otherwise be patched with an ugly little tatami zig-zag. Push each
  // free end along its tangent until it reaches the outline — but only at a TRUE
  // terminal (the cap is close ahead); never out of a trimmed junction, where
  // there's open glyph ahead. The perpendicular throws then cover the cap with
  // clean satin. (Loops have no free ends.)
  if (!loop && dense.length >= 2) {
    const extendEnd = (atStart: boolean) => {
      const i0 = atStart ? 0 : dense.length - 1;
      const i1 = atStart ? 1 : dense.length - 2;
      let ux = dense[i0].x - dense[i1].x;
      let uy = dense[i0].y - dense[i1].y;
      const tl = Math.hypot(ux, uy) || 1;
      ux /= tl;
      uy /= tl;
      const localHalf = Math.max(cellMm, halves[i0] - OVERSHOOT_MM);
      // Don't extend a JUNCTION end (a neighbouring column is close) — extending
      // there pushes the stroke into the meeting and overshoots. Only extend a
      // free terminal, where the cap sits just ahead with no sibling nearby.
      if (siblings.length) {
        let dSib = Infinity;
        for (const s of siblings) dSib = Math.min(dSib, distToPolyline(dense[i0], s));
        if (dSib < localHalf * 2) return;
      }
      const ahead = rayHit(dense[i0], { x: ux, y: uy }, oriented, localHalf * 2 + cellMm);
      if (ahead <= localHalf * 1.4 + cellMm) {
        const ext = ahead - cellMm * 0.5;
        if (ext > cellMm * 0.5) {
          // Extend with a CHAIN at the column's own sampling step, not a single
          // far tip point. One point left a single long end segment, so the
          // throw selector placed ONE over-wide row across the whole cap
          // (pitch opened 0.38 → 0.65–1.0 mm at measured glyph terminals — a
          // bare band at every stroke end). Chained samples keep cap rows at
          // normal pitch right through the terminal.
          const end = { x: dense[i0].x, y: dense[i0].y };
          const h0 = atStart ? halves[0] : halves[halves.length - 1];
          const step = Math.max(0.05, density / 4);
          const n = Math.max(1, Math.ceil(ext / step));
          for (let k = 1; k <= n; k++) {
            const d = (ext * k) / n;
            const p = { x: end.x + ux * d, y: end.y + uy * d };
            if (atStart) {
              dense.unshift(p); // increasing d unshifts → the tip lands at index 0
              halves.unshift(h0);
            } else {
              dense.push(p);
              halves.push(h0);
            }
          }
        }
      }
    };
    extendEnd(true);
    extendEnd(false);
  }

  // Width-driven pull compensation (docs/stitch-logic.md §6): widen each rail
  // by half the auto pull-comp for the local stroke width so the sewn column
  // matches the drawn stroke. `pullScale` carries the fabric multiplier; 0
  // leaves the rails on the true stroke edge.
  const pullScale = opts.pullScale ?? 0;
  const leftRaw: Point[] = [];
  const rightRaw: Point[] = [];
  for (let i = 0; i < dense.length; i++) {
    const nrm = normalAt(dense, i, loop);
    const c = dense[i];
    const dtHalf = Math.max(0, halves[i] - OVERSHOOT_MM); // distance-transform estimate
    const comp = pullScale > 0 ? autoPullCompMm(2 * dtHalf, pullScale) / 2 : 0;
    // Land each rail ON the real glyph edge: cast a ray perpendicular off the
    // centerline and stop at the outline. Each side is solved independently so
    // asymmetric strokes (serifs, tapers) sit true. The ray is capped a little
    // past the DT estimate so it can reach an edge the grid rounded short, but
    // can't bolt across the glyph at a junction; if it misses (concave seam) we
    // fall back to the DT half. When the ray HITS, the rail already sits exactly
    // on the glyph edge, so it gets only pull compensation; only the DT FALLBACK
    // adds the small overshoot, because the DT estimate sits a hair inside.
    const cap = Math.min(dtHalf * 1.6 + cellMm, widthCap);
    const hitL = rayHit(c, nrm, oriented, cap);
    const hitR = rayHit(c, { x: -nrm.x, y: -nrm.y }, oriented, cap);
    let halfL = Math.min(hitL < cap ? hitL : dtHalf + OVERSHOOT_MM, widthCap) + comp;
    let halfR = Math.min(hitR < cap ? hitR : dtHalf + OVERSHOOT_MM, widthCap) + comp;
    // Regularized line art: the ray landed on the trace's noisy edge — clamp each
    // rail into the constant-width band so the satin edge stays a clean pen line
    // (the miter below still pulls a rail back where columns meet).
    if (regularBand) {
      const rLo = medHalfDt * widthLo + comp;
      const rHi = medHalfDt * REGULARIZE_WIDTH_HI + OVERSHOOT_MM + comp;
      halfL = Math.min(rHi, Math.max(rLo, halfL));
      halfR = Math.min(rHi, Math.max(rLo, halfR));
    }
    // MITER: pull each rail back to the bisector with any neighbouring column so
    // meeting strokes abut along a clean seam instead of overlapping or fanning.
    const negNrm = { x: -nrm.x, y: -nrm.y };
    halfL = clipToTerritory(c, nrm, halfL, siblings);
    halfR = clipToTerritory(c, negNrm, halfR, siblings);
    leftRaw.push({ x: c.x + nrm.x * halfL, y: c.y + nrm.y * halfL });
    rightRaw.push({ x: c.x - nrm.x * halfR, y: c.y - nrm.y * halfR });
  }
  // Lightly smooth each rail so the satin edge reads as a clean line instead of
  // a faintly wobbly one (the distance transform samples width on a grid). A
  // 3-tap average barely moves coverage but visibly crisps the column edges.
  //
  // LONG columns — a crest's border ring, an arch band — get a real low-pass on
  // top: their edges come from a hand-drawn/traced outline whose ±0.2-0.3mm
  // waviness reads as a LUMPY, beaded band when each rail sample rides the
  // noise independently (both edges pulse, so the width pulses too). A ~1.6mm
  // window redraws the edge as the clean curve the artist meant. Lettering
  // strokes stay on the 3-tap: their width variation is deliberate (serifs,
  // tapers) and their columns are far shorter than the threshold. The window
  // is index-preserving, so throw i still spans left[i]-right[i].
  const RAIL_LOWPASS_MIN_LEN_MM = 40;
  const RAIL_LOWPASS_HALF_MM = 0.8;
  const longBand = polylineLength(dense) >= RAIL_LOWPASS_MIN_LEN_MM;
  const railWin = longBand ? Math.max(2, Math.round(RAIL_LOWPASS_HALF_MM / Math.max(0.05, density / 4))) : 0;
  const left = railWin ? smoothRailWindowed(leftRaw, loop, railWin) : smoothRail(leftRaw, loop);
  const right = railWin ? smoothRailWindowed(rightRaw, loop, railWin) : smoothRail(rightRaw, loop);

  // Auto-spacing: tighten rows on wide columns (narrow lettering strokes, the
  // common case, keep the drawn density — see autoSatinDensity).
  const sortedHalf = [...halves].sort((p, q) => p - q);
  const medHalf = sortedHalf[sortedHalf.length >> 1] ?? 0;
  const step = autoSatinDensity(density, Math.max(0, 2 * (medHalf - OVERSHOOT_MM)));

  // Choose throw positions so neither rail's gap exceeds the stitch spacing.
  const idx: number[] = [0];
  let last = 0;
  for (let i = 1; i < dense.length; i++) {
    const dl = Math.hypot(left[i].x - left[last].x, left[i].y - left[last].y);
    const dr = Math.hypot(right[i].x - right[last].x, right[i].y - right[last].y);
    if (Math.max(dl, dr) >= step) {
      idx.push(i);
      last = i;
    }
  }
  if (idx[idx.length - 1] !== dense.length - 1) idx.push(dense.length - 1);

  // ANTI-CROSSING: on a tight bend (an arch crown, a hairpin) the inside rail
  // moves backward between successive throws, so neighbouring throws CROSS and
  // the bend sews as a sprayed X-hatch instead of satin. Where two consecutive
  // throws intersect, pin the inside endpoint just past the previous one — the
  // bend sews as a clean hand-digitized fan sharing a near-pivot. The advance
  // must stay TINY: a large forced step (0.32mm was tried) compounds around a
  // sustained curve — each nudge pushes the inner point ahead of its natural
  // position, the next throw crosses again, and the whole ladder progressively
  // TILTS into a skewed lattice (a small C glyph's arm sheared this way). A
  // near-zero step is safe for the zigzag: consecutive penetrations always
  // alternate rails, so shared pivots are never adjacent in the sequence and
  // the short-stitch dedup can't touch them.
  const MIN_INNER_ADV_MM = 0.05;
  const chosenL = idx.map((i) => ({ ...left[i] }));
  const chosenR = idx.map((i) => ({ ...right[i] }));
  // Compare each throw against the LAST ACCEPTED one (not merely its immediate
  // neighbour): at an S-bend the lagging side flips mid-curve, and per-step
  // pinning alternated sides and left a crossing lattice anyway (a 9mm wedge
  // petal sewed 37% of its throws crossed). Pin once; if the throw STILL
  // crosses the accepted front, DROP it — a dropped throw is a hair of extra
  // pitch that the density compensation already bounds, while a crossed throw
  // is a visible defect on fabric.
  const keep: number[] = idx.length ? [0] : [];
  for (let k = 1; k < idx.length; k++) {
    const p = keep[keep.length - 1];
    if (throwsCross(chosenL[p], chosenR[p], chosenL[k], chosenR[k])) {
      const dl = Math.hypot(chosenL[k].x - chosenL[p].x, chosenL[k].y - chosenL[p].y);
      const dr = Math.hypot(chosenR[k].x - chosenR[p].x, chosenR[k].y - chosenR[p].y);
      // The outer side's direction is the trustworthy "forward" at a bend.
      if (dl <= dr) {
        const ux = (chosenR[k].x - chosenR[p].x) / (dr || 1);
        const uy = (chosenR[k].y - chosenR[p].y) / (dr || 1);
        chosenL[k] = { x: chosenL[p].x + ux * MIN_INNER_ADV_MM, y: chosenL[p].y + uy * MIN_INNER_ADV_MM };
      } else {
        const ux = (chosenL[k].x - chosenL[p].x) / (dl || 1);
        const uy = (chosenL[k].y - chosenL[p].y) / (dl || 1);
        chosenR[k] = { x: chosenR[p].x + ux * MIN_INNER_ADV_MM, y: chosenR[p].y + uy * MIN_INNER_ADV_MM };
      }
      if (throwsCross(chosenL[p], chosenR[p], chosenL[k], chosenR[k])) {
        // Still folded: SHARE the previous inner hole exactly — a hand-style
        // radial fan spoke. A shared endpoint is no longer a proper crossing,
        // and the zero advance can't compound into the tilted lattice a
        // forced forward step produced. Dropping instead thinned sustained
        // tight curls (a fist's spiral, a small ear ring) to a 1–2mm ladder —
        // every other throw of the whole arc died here.
        //
        // The lagging side is chosen by advance — but at a fan pivot the inner
        // rail WOBBLES (ray hits on a tight inner curve oscillate ±0.2-0.4mm),
        // and a wobble spike can make the true inner side look like the bigger
        // advance. Sharing the wrong side leaves the crossing in place, and the
        // old drop then opened a 2-3× pitch gap at the OUTER rail — the ground
        // colour showed through radial V-slits at the sewn letter's shoulder
        // (measured on the wave-2 corpus C). So when the advance-picked share
        // still crosses, share the OTHER side before giving up.
        if (dl <= dr) chosenL[k] = { ...chosenL[p] };
        else chosenR[k] = { ...chosenR[p] };
        if (throwsCross(chosenL[p], chosenR[p], chosenL[k], chosenR[k])) continue; // degenerate — drop
      }
    }
    // A throw can clear its immediate predecessor yet still lie across an
    // EARLIER accepted throw (fan wrap-around on a >90° bend — a wedge petal
    // kept 16 such mid-air crossings). Test the last few accepted throws;
    // near-pivot fan-mates (segments meeting within a thread's width) are the
    // deliberate hand-style fan and stay.
    let folded = false;
    for (let b = keep.length - 1; b >= 0 && b >= keep.length - 6; b--) {
      const q = keep[b];
      if (!throwsCross(chosenL[q], chosenR[q], chosenL[k], chosenR[k])) continue;
      const dmin = Math.min(
        Math.hypot(chosenL[q].x - chosenL[k].x, chosenL[q].y - chosenL[k].y),
        Math.hypot(chosenL[q].x - chosenR[k].x, chosenL[q].y - chosenR[k].y),
        Math.hypot(chosenR[q].x - chosenL[k].x, chosenR[q].y - chosenL[k].y),
        Math.hypot(chosenR[q].x - chosenR[k].x, chosenR[q].y - chosenR[k].y),
      );
      if (dmin > 0.2) {
        folded = true;
        break;
      }
    }
    if (folded) continue;
    keep.push(k);
  }

  // FAN DENSIFICATION — the coverage guarantee the throw selector alone can't
  // give. The rails are built by casting perpendicular rays off the centerline;
  // where a bend's boundary radius comes close to the rail distance (a letter
  // bowl's outer shoulder turning under the stroke width) the ray hits sit on
  // a CAUSTIC and jump 3-4× the sampling step between consecutive samples.
  // Consecutive throws then leave a stretch of rail with no endpoint at all —
  // the sewn glyph shows ground colour through radial V-slits (the wave-2
  // corpus C: 1.09mm² of slits at its shoulders, each one under the mend
  // pass's 0.5mm² patch floor). Enforce the density-compensation invariant
  // directly: wherever consecutive kept throws leave more than ~1.4 spacings
  // of rail uncovered, insert interpolated throws so neither rail's pitch ever
  // opens past the spacing. Interpolants of two non-crossing spokes stay
  // between them, and on a curve the chord they ride cuts inside the true
  // boundary only by the sagitta of a sub-mm chord (a few hundredths of a mm).
  const seated: [Point, Point][] = keep.map((k) => [chosenL[k], chosenR[k]]);
  const dense2: [Point, Point][] = seated.length ? [seated[0]] : [];
  const lerpPt = (a: Point, b: Point, t: number): Point => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  for (let j = 1; j < seated.length; j++) {
    const [pl, pr] = dense2[dense2.length - 1];
    const [cl, cr] = seated[j];
    const gapL = Math.hypot(cl.x - pl.x, cl.y - pl.y);
    const gapR = Math.hypot(cr.x - pr.x, cr.y - pr.y);
    const gap = Math.max(gapL, gapR);
    // FAN gaps only: one rail pivots (tiny advance) while the other opens, and
    // the two spokes still point the same way. When BOTH rails leap the column
    // is transitioning across a junction or a deliberate fold-back drop —
    // bridging that would lay a second layer over the crossing column that
    // already covers it (a script ligature junction measured a density-danger
    // cell exactly there). And when the spokes are far from parallel the rail
    // correspondence has flipped (a loop column's bowtie) — interpolants would
    // sweep across the region interior (a crescent tongue sewed a spray of
    // long spokes through its counter this way).
    const la = Math.hypot(cr.x - cl.x, cr.y - cl.y) || 1;
    const lb = Math.hypot(pr.x - pl.x, pr.y - pl.y) || 1;
    const parallel =
      ((cr.x - cl.x) * (pr.x - pl.x) + (cr.y - cl.y) * (pr.y - pl.y)) / (la * lb) > 0.5;
    if (gap > step * 1.4 && Math.min(gapL, gapR) <= step && parallel) {
      const n = Math.min(8, Math.ceil(gap / step) - 1);
      for (let s = 1; s <= n; s++) {
        const t = s / (n + 1);
        const il = lerpPt(pl, cl, t);
        const ir = lerpPt(pr, cr, t);
        // Every interpolated spoke must stay ON the stroke: its midpoint off
        // the ink means the chord left the region (a concave stretch) — skip
        // that one rather than sew across open ground.
        const mid = lerpPt(il, ir, 0.5);
        if (!inside(mid.x, mid.y, oriented)) continue;
        dense2.push([il, ir]);
      }
    }
    dense2.push([cl, cr]);
  }
  // Level fan pivots (a bend's shared inner holes become alternating short
  // stitches — no drilled pivot), then chain the pairs into the all-crossings
  // zigzag (staggeredSatin's zigzag mode: throw AND return both cross the
  // column, the commercial topology); split any over-wide throw into scattered
  // sub-stitches (split satin, no seam).
  const leveled = levelFanPivots(dense2);
  const capped = staggeredSatin(leveled, MAX_THROW_MM, { scatter: true, zigzag: true });
  if (capped.length < 2) return null;
  // The gate throws: the selector's own (undensified) output, for acceptance
  // coverage — see SatinColumn.gateThrows.
  const gateThrows =
    dense2.length === seated.length
      ? capped
      : staggeredSatin(levelFanPivots(seated), MAX_THROW_MM, { scatter: true, zigzag: true });
  // Representative stroke width = median rail-to-rail span (drop the edge
  // overshoot we added), used to decide satin-vs-fill upstream.
  const sorted = [...halves].sort((p, q) => p - q);
  const medianHalf = sorted[sorted.length >> 1] ?? 0;
  const widthMm = Math.max(0, 2 * (medianHalf - OVERSHOOT_MM));
  return { centerline: center, throws: capped, gateThrows, widthMm, left, right };
}

/**
 * Drop redundant columns by COVERAGE. The skeleton tracer sometimes emits two
 * columns over the same stroke (a bowl traced both as a full loop and as an arc);
 * both pile into the junction and their throws fan and cross. Keeping the longest
 * columns first and discarding any that add almost no NEW covered area leaves one
 * clean column per stroke — while preserving COMPLEMENTARY columns (a stem and a
 * bowl whose centerlines pass close but cover different width), which a naive
 * centerline-distance test would wrongly merge and leave the glyph under-covered.
 */
function dedupeColumns(cols: SatinColumn[], oriented: Path[], cellMm: number): SatinColumn[] {
  if (cols.length <= 1) return cols;
  const grid = rasterize(oriented, cellMm);
  if (!grid) return cols;
  const { w, h, ox, oy } = grid;
  const covered = new Uint8Array(w * h);
  // Cells a column's throws sweep through (with a ~thread-width radius), as a set.
  const footprint = (c: SatinColumn): number[] => {
    const cells = new Set<number>();
    const mark = (x: number, y: number) => {
      const gx = Math.round((x - ox) / cellMm);
      const gy = Math.round((y - oy) / cellMm);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const cx = gx + dx;
          const cy = gy + dy;
          if (cx >= 0 && cy >= 0 && cx < w && cy < h) cells.add(cy * w + cx);
        }
    };
    // Judge redundancy on the selector's OWN throws (gateThrows): fan
    // densification thickens a column's footprint at bends, and that inflated
    // footprint made a genuinely COMPLEMENTARY second column look redundant
    // (a tongue blob lost its upper column and sewed a 2.6mm² bare patch).
    for (let i = 1; i < c.gateThrows.length; i++) {
      const a = c.gateThrows[i - 1];
      const b = c.gateThrows[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cellMm * 0.75)));
      for (let s = 0; s <= steps; s++) mark(a.x + ((b.x - a.x) * s) / steps, a.y + ((b.y - a.y) * s) / steps);
    }
    return [...cells];
  };
  const order = cols.map((_, i) => i).sort((a, b) => polylineLength(cols[b].centerline) - polylineLength(cols[a].centerline));
  const kept: SatinColumn[] = [];
  for (const i of order) {
    const cells = footprint(cols[i]);
    if (cells.length === 0) continue;
    let fresh = 0;
    for (const c of cells) if (!covered[c]) fresh++;
    // Keep a column only if a real share of its footprint is new ground; otherwise
    // it just retraces stitches already laid. (The first/biggest always passes.)
    if (kept.length > 0 && fresh / cells.length < 0.3) continue;
    for (const c of cells) covered[c] = 1;
    kept.push(cols[i]);
  }
  return kept;
}

/**
 * Fraction of the region actually covered by a set of stitch runs (0..1). We
 * rasterize the region, then mark every cell a stitch segment passes through (and
 * its neighbors). A well-formed satin covers nearly all of the glyph; a broken
 * one — a missing branch, a column that wandered off — leaves big gaps, which is
 * exactly when the engine should fall back to a plain fill.
 */
export function satinCoverage(rings: Path[], runs: Path[], cellMm = 0.5): number {
  const oriented = orientByDepth(rings);
  const grid = rasterize(oriented, cellMm);
  if (!grid) return 0;
  const { w, h, ox, oy, cells } = grid;

  let total = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i]) total++;
  if (total === 0) return 0;

  const covered = new Uint8Array(w * h);
  const mark = (x: number, y: number) => {
    const gx = Math.round((x - ox) / cellMm);
    const gy = Math.round((y - oy) / cellMm);
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const cx = gx + dx;
        const cy = gy + dy;
        if (cx >= 0 && cy >= 0 && cx < w && cy < h) covered[cy * w + cx] = 1;
      }
  };

  for (const run of runs) {
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1];
      const b = run[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cellMm * 0.75)));
      for (let s = 0; s <= steps; s++) {
        mark(a.x + ((b.x - a.x) * s) / steps, a.y + ((b.y - a.y) * s) / steps);
      }
    }
  }

  let hit = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i] && covered[i]) hit++;
  return hit / total;
}

/**
 * The parts of a region the satin DIDN'T cover, as polygons (mm) — the small
 * patches at stroke crossings and junctions where columns are trimmed back so
 * they don't fan. The engine tatami-fills these so a self-crossing script loop
 * (the 'l' in "hello") or a 3-way meeting never shows a bare hole. We rasterize
 * the region, paint the sewn satin paths with a thread-width brush, morphological-
 * OPEN the leftover so the thin slivers between satin rows don't count, then trace
 * what remains. Returns `[]` when satin covered everything.
 */
export function residualRegions(rings: Path[], sewn: Path[], cellMm = 0.3, minAreaMm2?: number): Path[] {
  const oriented = orientByDepth(rings);
  const grid = rasterize(oriented, cellMm);
  if (!grid) return [];
  const { w, h, ox, oy, cells } = grid;

  // Mark every cell the sewn satin passes through, plus a one-cell halo (≈ the
  // thread's own width), so adjacent throws read as solid and only true gaps stay.
  const covered = new Uint8Array(w * h);
  const mark = (x: number, y: number) => {
    const gx = Math.round((x - ox) / cellMm);
    const gy = Math.round((y - oy) / cellMm);
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const cx = gx + dx;
        const cy = gy + dy;
        if (cx >= 0 && cy >= 0 && cx < w && cy < h) covered[cy * w + cx] = 1;
      }
  };
  for (const run of sewn) {
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1];
      const b = run[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cellMm * 0.75)));
      for (let s = 0; s <= steps; s++) mark(a.x + ((b.x - a.x) * s) / steps, a.y + ((b.y - a.y) * s) / steps);
    }
  }

  // Uncovered interior, then DILATE so a thin junction gap grows into a fillable
  // patch and overlaps the satin edge a hair (the satin sits on top, so the
  // overlap is invisible — but it guarantees no white nick is left). A later
  // by-AREA filter drops the tiny inter-row specks; we deliberately don't erode,
  // which would erase the very junction slivers we need to close.
  let mask: Uint8Array = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (cells[i] && !covered[i]) mask[i] = 1;
  mask = dilateMask(mask, w, h);
  // Keep only cells still inside the region (dilation can spill onto a covered or
  // outside cell).
  for (let i = 0; i < w * h; i++) if (mask[i] && !cells[i]) mask[i] = 0;

  let any = false;
  for (let i = 0; i < w * h; i++) if (mask[i]) { any = true; break; }
  if (!any) return [];

  // Default floor ignores inter-row specks; a caller chasing bare TIPS (a
  // pennant's point beyond a turned fill's last row) may lower it.
  const minArea = minAreaMm2 ?? Math.max(2.2, (3 * cellMm) ** 2);
  return marchingSquares(mask, w, h)
    .map((ring) => simplify(ring.map((p) => ({ x: ox + p.x * cellMm, y: oy + p.y * cellMm })), cellMm * 0.9))
    .filter((r) => r.length >= 3 && Math.abs(polygonArea(r)) >= minArea);
}

/**
 * {@link residualRegions} as PATCHES: each an outer contour plus the holes
 * inside it, grouped by nesting depth. The contour tracer returns outer and
 * hole contours alike, and filling each as its own solid flooded the open
 * middle of any band-shaped leftover — a frame line the satin missed filled
 * the whole page inside it with tatami (59m of thread on a framed badge).
 * Patches below the area floor (net of holes) are dropped.
 */
export function residualPatches(rings: Path[], sewn: Path[], cellMm = 0.3, minAreaMm2?: number): Path[][] {
  const contours = residualRegions(rings, sewn, cellMm, 0);
  if (contours.length === 0) return [];
  const area = contours.map((r) => Math.abs(polygonArea(r)));
  const depth = contours.map((r, i) =>
    contours.reduce((d, o, j) => d + (j !== i && area[j] > area[i] && pointInRing(r[0], o) ? 1 : 0), 0),
  );
  const patches = new Map<number, Path[]>();
  contours.forEach((r, i) => {
    if (depth[i] % 2 === 0) patches.set(i, [r]);
  });
  contours.forEach((r, i) => {
    if (depth[i] % 2 === 0) return;
    // attach the hole to the smallest outer that contains it
    let best = -1;
    patches.forEach((_, j) => {
      if (area[j] > area[i] && pointInRing(r[0], contours[j]) && (best < 0 || area[j] < area[best])) best = j;
    });
    if (best >= 0) patches.get(best)!.push(r);
  });
  const minArea = minAreaMm2 ?? Math.max(2.2, (3 * cellMm) ** 2);
  return [...patches.values()].filter(
    (p) => Math.abs(polygonArea(p[0])) - p.slice(1).reduce((s, h) => s + Math.abs(polygonArea(h)), 0) >= minArea,
  );
}

/** 4-connected dilation: set any empty cell with a set orthogonal neighbour. */
function dilateMask(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = mask.slice();
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      if (mask[j * w + i]) continue;
      const up = j > 0 && mask[(j - 1) * w + i];
      const dn = j < h - 1 && mask[(j + 1) * w + i];
      const lt = i > 0 && mask[j * w + i - 1];
      const rt = i < w - 1 && mask[j * w + i + 1];
      if (up || dn || lt || rt) out[j * w + i] = 1;
    }
  return out;
}
