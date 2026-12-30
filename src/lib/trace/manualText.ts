/**
 * USER-DRIVEN text replacement — the professional move that OCR can't do.
 *
 * Auto-OCR fails exactly where a crest needs help: small, stylized, rotated, or
 * low-resolution text. So instead of guessing the string, we let the user TYPE
 * it (one line per text element, in reading order). We then find the traced
 * glyph CLUSTER each line refers to, read its position, size and ANGLE straight
 * from the geometry, and drop in authored font lettering that sews perfectly —
 * the same crisp satin the app's lettering tool produces, because nothing is
 * traced. This is the single biggest quality unlock for logos and crests.
 *
 * Pure and headless-testable: given the user's lines, the traced objects and a
 * font, it returns the lettering objects to add and the rough traced ids to drop.
 */
import type { Font } from "opentype.js";
import type { EmbObject, Path, Point } from "../../types/project";
import { layoutText } from "../text/layout";
import { applyMatrix, pathsBounds, pointInRing } from "../geometry";
import { polygonArea } from "./classify";
import { SMALL_TEXT_WARN_MM } from "./smallDetail";
import { splitFillRegions } from "../engine/fill";
import { guidedLetterObjects, type GuidedLetter } from "./guidedText";
import { makeObjectFromPaths } from "../objects";

/** A text-like cluster the UI can highlight and ask the user to name. Stable id,
 *  an oriented preview quad (mm, for the overlay), and the geometry placement
 *  needs. */
export interface DetectedTextCluster {
  id: string;
  angleDeg: number;
  heightMm: number;
  lengthMm: number;
  cx: number;
  cy: number;
  colorId: string;
  /** four corners (mm) of the oriented box, for drawing the highlight. */
  quad: Point[];
  /** traced object ids this cluster's glyphs belong to (dropped when replaced). */
  removeIds: string[];
  /** how many glyph-sized shapes the cluster grouped (≈ letters). Optional so
   *  hand-built clusters (tests, callers) stay valid. */
  glyphCount?: number;
  /** lettering size (mm, ≈ capital height), measured letter by letter across the
   *  baseline — unlike heightMm, not stretched by ascenders PLUS descenders. */
  letterHeightMm?: number;
  /** how far outside the box a retype may still clear old outlines (mm). Set on
   *  stacked lines, where the default margin would reach the next line's i-dots. */
  clearMarginMm?: number;
  /** Set when the letters march along a CIRCLE (arched badge text): the
   *  circle's centre, the radius through the letters' middles, the reading
   *  direction's start angle and signed sweep (radians, y-down screen), and
   *  whether the text sits on the TOP of the circle (letters pointing out) or
   *  the bottom (upright, letters pointing in). lengthMm is the arc length. */
  arc?: TextArc;
}

export interface TextArc {
  cx: number;
  cy: number;
  r: number;
  startRad: number;
  sweepRad: number;
  top: boolean;
}

/** Position of `p` along an arc cluster (mm from the reading start) and its
 *  radial offset from the letters' middle line (mm, + outward). */
export function arcCoords(arc: TextArc, p: Point): { along: number; cross: number } {
  const th = Math.atan2(p.y - arc.cy, p.x - arc.cx);
  let d = (th - arc.startRad) * Math.sign(arc.sweepRad || 1);
  // unwrap into (-π, π] around the arc's middle, then measure from the start
  const half = Math.abs(arc.sweepRad) / 2;
  d = ((((d - half) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI)) - Math.PI + half;
  return { along: d * arc.r, cross: Math.hypot(p.x - arc.cx, p.y - arc.cy) - arc.r };
}

/** Point on an arc cluster at arc length `along` and radial offset `cross`. */
export function arcPoint(arc: TextArc, along: number, cross: number): Point {
  const th = arc.startRad + Math.sign(arc.sweepRad || 1) * (along / arc.r);
  const rr = arc.r + cross;
  return { x: arc.cx + rr * Math.cos(th), y: arc.cy + rr * Math.sin(th) };
}

export interface ManualTextOptions {
  /** What the user typed for each detected cluster, keyed by cluster id. Empty or
   *  missing → that cluster is left as the plain trace. */
  assignments: Record<string, string>;
  clusters: DetectedTextCluster[];
  objects: EmbObject[];
  font: Font;
  fontId?: string;
}

export interface ManualTextResult {
  textObjects: EmbObject[];
  removeIds: string[];
  /** Number of clusters the user named and were placed. */
  placed: number;
  /** The clusters actually replaced — lets applyManualText remove only the
   *  glyph regions inside them (not whole objects) and close the letter-shaped
   *  holes they leave in the fills beneath. */
  replaced?: DetectedTextCluster[];
  /** true when the new lettering's shapes differ from the traced glyphs (a
   *  font re-set), so the holes under the old glyphs must be closed. */
  closeHoles?: boolean;
}

/** One glyph-scale piece: a connected region of a traced fill, tagged with the
 *  object it came from (so the whole object can be dropped when replaced). */
interface GlyphPiece {
  objectId: string;
  colorId: string;
  cx: number;
  cy: number;
  dim: number;
  area: number;
  /** every vertex of the region (mm), so the cluster frame can measure the true
   *  extent perpendicular to the run axis instead of an axis-aligned square (a
   *  square projected onto a 45° cross-axis inflates cap height by √2). */
  pts: Point[];
  /** the region's outer outline (its largest ring), for the counter test. */
  outer: Path;
}

/** A detected cluster of small glyph-like shapes: its member object ids, oriented
 *  frame (centre, axis angle, extents along/across the run), and dominant ink. */
interface Cluster {
  ids: string[];
  cx: number;
  cy: number;
  angleRad: number; // direction the text RUNS (baseline), from PCA
  lengthMm: number; // extent along the run
  heightMm: number; // extent across the run (cap height)
  colorId: string;
  /** centre projected onto the cross-axis, for reading-order sorting. */
  order: number;
}

const DEFAULT_MIN_HEIGHT_MM = 3;
/** A glyph shape is small and compact — a letter, not a logo mark. */
const GLYPH_MAX_DIM_MM = 16;
const GLYPH_MIN_AREA_MM2 = 0.4;
/** Two glyph shapes join a cluster when their gap is under this multiple of the
 *  local glyph size (letter spacing is a fraction of cap height). */
const CLUSTER_GAP_FACTOR = 2.2;
/** …and only when they're the SAME size family — a big word and a small word
 *  can sit adjacent in one colour (a crest's CITY above ST LOUIS), and merging
 *  them would letter the small word at the big word's height. */
const CLUSTER_SIZE_RATIO = 1.9;
/** Word-shape gates (see wordLike in detectTextClusters): text taller than
 *  this isn't small stylized lettering needing a retype... */
const WORD_MAX_HEIGHT_MM = 15;
/** …a word is wider than tall… */
const WORD_MIN_ELONGATION = 1.5;
/** …its letters' centres sit on a line (RMS cross-axis residual as a fraction
 *  of the mean glyph size)… */
const WORD_MAX_CROSS_RESIDUAL = 0.35;
/** (a run this short must line up better: a paw's four toes nearly pass) */
const SHORT_WORD_GLYPHS = 4;
const SHORT_WORD_CROSS_RESIDUAL = 0.25;
/** …and at roughly even pitch (coefficient of variation of successive gaps). */
const WORD_MAX_GAP_CV = 0.6;

/** Arched words: the letters' centres must sit on a circle (RMS radial
 *  residual as a fraction of the mean glyph size, as for a line)… */
const ARC_MAX_RADIAL_RESIDUAL = 0.3;
/** …that curves for real — a near-straight run (radius > this many run
 *  lengths) is the line test's job… */
const ARC_MAX_RADIUS_PER_LENGTH = 3;
/** …and isn't a ring of blobs around a tiny centre (radius ≥ this many glyph
 *  sizes), nor more than this much of a full turn. */
const ARC_MIN_RADIUS_GLYPHS = 1.5;
const ARC_MAX_SWEEP_RAD = (300 * Math.PI) / 180;
/** Any three shapes sit on some circle, and a paw's four toes on a good one:
 *  an arched word needs this many letters to be believed. */
const ARC_MIN_GLYPHS = 5;
/** Share of a traced arc's length (which includes half a glyph of margin at
 *  each end) that retyped lettering is spread to cover. */
const ARC_FILL_SHARE = 0.92;

/** Algebraic (Kåsa) circle fit through points; null when degenerate. */
function fitCircle(pts: { x: number; y: number }[]): { cx: number; cy: number; r: number } | null {
  // minimise Σ (x² + y² + D x + E y + F)²
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  const n = pts.length;
  for (const { x, y } of pts) {
    const z = x * x + y * y;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z;
  }
  // normal equations  [sxx sxy sx; sxy syy sy; sx sy n] [D E F]ᵀ = -[sxz syz sz]ᵀ
  const A = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]];
  const b = [-sxz, -syz, -sz];
  const det = (m: number[][]) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const d0 = det(A);
  if (Math.abs(d0) < 1e-9) return null;
  const col = (k: number) => A.map((row, i) => row.map((v, j) => (j === k ? b[i] : v)));
  const D = det(col(0)) / d0, E = det(col(1)) / d0, F = det(col(2)) / d0;
  const cx = -D / 2, cy = -E / 2;
  const r2 = cx * cx + cy * cy - F;
  return r2 > 0 ? { cx, cy, r: Math.sqrt(r2) } : null;
}

/** Glyph-scale candidate PIECES: each connected region of a fill object judged
 *  on its own (a word's letters are separate rings inside one traced object, so
 *  the whole-object bbox spans the word — we must split into regions first).
 *  `wide` returns the pieces too big to be ONE letter instead (see joinTouching). */
function glyphCandidates(objects: EmbObject[], wide = false): GlyphPiece[] {
  const out: GlyphPiece[] = [];
  for (const o of objects) {
    if (o.type !== "fill") continue;
    for (const region of splitFillRegions(o.paths).flatMap(separateGlyphs)) {
      const b = pathsBounds(region);
      if (!b) continue;
      const w = b.maxX - b.minX;
      const h = b.maxY - b.minY;
      const dim = Math.max(w, h);
      if (dim > GLYPH_MAX_DIM_MM !== wide || dim <= 0) continue;
      const area = region.reduce((s, r) => s + Math.abs(polygonArea(r)), 0);
      if (area < GLYPH_MIN_AREA_MM2) continue;
      const outer = region.reduce((m, r) => (Math.abs(polygonArea(r)) > Math.abs(polygonArea(m)) ? r : m), region[0]);
      out.push({ objectId: o.id, colorId: o.colorId, cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, dim, area, pts: region.flat(), outer });
    }
  }
  return out;
}

/**
 * One candidate per SOLID outline. splitFillRegions joins outers whose bounding
 * boxes merely overlap (right for fills: touching blobs sew as one), but kerned
 * or compression-blurred letters overlap that way without touching — a JPEG
 * badge's "E","S","T" arrived as one 12mm blob, failed the glyph-size test,
 * and the word lost its first letters. Outlines that genuinely cross were
 * already welded into one solid by splitFillRegions, so splitting per solid
 * only separates letters that are really separate. Counters go with the solid
 * that contains them.
 */
function separateGlyphs(region: Path[]): Path[][] {
  const signed = (r: Path) => {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j].x - r[i].x) * (r[j].y + r[i].y);
    return a / 2;
  };
  const solids = region.filter((r) => signed(r) > 0);
  if (solids.length <= 1) return [region];
  const holes = region.filter((r) => signed(r) <= 0);
  const glyphs = solids.map((r) => [r]);
  for (const h of holes) {
    const k = solids.findIndex((r) => pointInRing(h[0], r));
    (glyphs[k] ?? glyphs[0]).push(h);
  }
  return glyphs;
}

/** Glyph candidates that can be LETTERS, i.e. without the letters' counters.
 *
 *  The page colour inside a D, O or A traces as a glyph-sized fill of its own,
 *  and a word's counters line up like a word — they were offered as a text
 *  area, read ("ADO" inside MEADOW) and sewn as white satin lettering over the
 *  real word. A shape whose centre lies inside a LARGER glyph's outer outline
 *  (of another object) is that glyph's counter. */
function letterCandidates(objects: EmbObject[]): GlyphPiece[] {
  const all = glyphCandidates(objects);
  return all.filter(
    (c) =>
      !all.some(
        (g) =>
          g.objectId !== c.objectId &&
          g.area > c.area &&
          Math.abs(c.cx - g.cx) <= g.dim &&
          Math.abs(c.cy - g.cy) <= g.dim &&
          pointInRing({ x: c.cx, y: c.cy }, g.outer),
      ),
  );
}

/** Lettering size (mm) as a person would call it — roughly the CAPITAL height —
 *  from the glyphs' own extents under `across` (a point's position
 *  perpendicular to the baseline). Upper quartile: in capitals every letter is
 *  that tall, in lowercase the "d", "l" and "p" are, while a median would
 *  report the x-height. The whole line's extent is no measure either:
 *  ascenders PLUS descenders stretch a 3.5mm tagline to 4.8mm. */
function letterSize(glyphs: GlyphPiece[], across: (p: Point) => number): number {
  const heights = glyphs
    .map((g) => {
      let lo = Infinity, hi = -Infinity;
      for (const p of g.pts) {
        const v = across(p);
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      return hi - lo;
    })
    .sort((a, b) => a - b);
  return heights[Math.floor((heights.length - 1) * 0.75)];
}

/** A small line needs this many letters (a run of 3–4 marks is as likely a paw
 *  or a feather row as a word)… */
const SMALL_LINE_MIN_GLYPHS = 5;
/** …spanning this many letter-heights… */
const SMALL_LINE_MIN_ASPECT = 3;
/** …with no gap wider than this many letter-heights. */
const SMALL_LINE_MAX_GAP = 3;
/** A small line's tallest glyph (a "j" or "Q") over its lettering size. */
const SMALL_LINE_TALL_RATIO = 1.6;

/**
 * Lines of lettering that DID trace but are too small to read once stitched:
 * the lettering size (mm) of each, smallest first. Level lines are found
 * row by row rather than from the text areas, so a line too broken up to be
 * offered for re-typing — the smallest ones — still gets its warning. Angled
 * and arched lines come from the text areas, which measure along their own
 * baseline.
 */
export function smallTextLines(objects: EmbObject[]): number[] {
  const out: number[] = [];
  const byColor = new Map<string, { g: GlyphPiece; y0: number; y1: number; x0: number; x1: number }[]>();
  for (const g of letterCandidates(objects)) {
    const b = pathsBounds([g.outer]);
    if (!b || b.maxY - b.minY > SMALL_TEXT_WARN_MM * SMALL_LINE_TALL_RATIO) continue;
    const list = byColor.get(g.colorId) ?? [];
    list.push({ g, y0: b.minY, y1: b.maxY, x0: b.minX, x1: b.maxX });
    byColor.set(g.colorId, list);
  }
  for (const pieces of byColor.values()) {
    const rows: { y0: number; y1: number; m: typeof pieces }[] = [];
    for (const p of [...pieces].sort((a, b) => a.g.cy - b.g.cy)) {
      const row = rows.find((r) => p.g.cy >= r.y0 && p.g.cy <= r.y1);
      if (row) {
        row.m.push(p);
        row.y0 = Math.min(row.y0, p.y0);
        row.y1 = Math.max(row.y1, p.y1);
      } else rows.push({ y0: p.y0, y1: p.y1, m: [p] });
    }
    for (const r of rows) {
      const h = letterSize(r.m.map((p) => p.g), (q) => q.y);
      const byX = [...r.m].sort((a, b) => a.x0 - b.x0);
      let run: typeof pieces = [];
      let reach = -Infinity;
      const flush = () => {
        const glyphs = run.map((p) => p.g);
        if (glyphs.length >= SMALL_LINE_MIN_GLYPHS && varied(glyphs)) {
          const lh = letterSize(glyphs, (q) => q.y);
          if (lh < SMALL_TEXT_WARN_MM && reach - run[0].x0 >= SMALL_LINE_MIN_ASPECT * lh) out.push(lh);
        }
        run = [];
        reach = -Infinity;
      };
      for (const p of byX) {
        if (run.length > 0 && p.x0 - reach > SMALL_LINE_MAX_GAP * h) flush();
        run.push(p);
        reach = Math.max(reach, p.x1);
      }
      flush();
    }
  }
  for (const c of detectTextClusters(objects, 0)) {
    // level lines were measured above
    const tilted = c.arc !== undefined || Math.abs(Math.sin((c.angleDeg * Math.PI) / 180)) > SMALL_LINE_LEVEL_SIN;
    if (!tilted || (c.glyphCount ?? 0) < SMALL_LINE_MIN_GLYPHS || c.letterHeightMm === undefined) continue;
    if (c.letterHeightMm < SMALL_TEXT_WARN_MM) out.push(c.letterHeightMm);
  }
  return out.sort((a, b) => a - b);
}
/** Lines within ~10° of level count as level. */
const SMALL_LINE_LEVEL_SIN = 0.17;

/** Group glyph candidates into runs by spatial proximity (single-link). */
function clusterGlyphs(cands: ReturnType<typeof glyphCandidates>): number[][] {
  const n = cands.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // Letters of one word share a thread color; linking across colors chained
      // a cartoon's unrelated same-size blobs into phantom "words".
      if (cands[i].colorId !== cands[j].colorId) continue;
      const gap = Math.hypot(cands[i].cx - cands[j].cx, cands[i].cy - cands[j].cy);
      const size = (cands[i].dim + cands[j].dim) / 2;
      const ratio = Math.max(cands[i].dim, cands[j].dim) / Math.max(1e-6, Math.min(cands[i].dim, cands[j].dim));
      if (gap <= size * CLUSTER_GAP_FACTOR && ratio <= CLUSTER_SIZE_RATIO) union(i, j);
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(i);
  }
  // A word is ≥3 glyphs: two similar blobs near each other (a cartoon's two
  // fists, a pair of eyes) are far too common to offer as "text".
  return [...groups.values()].filter((g) => g.length >= 3);
}

/** Words further apart than this many letter-heights on one level are separate
 *  text areas (two columns), not one line with a space in it. */
const LINE_MAX_GAP = 1.5;
/** A split only stands when its lines account for this share of the group: a
 *  block of text is ALL lines, a cartoon's blobs leave most of themselves out. */
const SPLIT_MIN_SHARE = 0.8;
/** Lines sloping less than ~12° are checked for a level baseline… */
const LEVEL_MAX_SIN = 0.2;
/** …feet, or tops, within this share of a letter-height count as aligned… */
const LEVEL_FEET_TOL = 0.06;
/** …and this share of the letters must be. */
const LEVEL_MIN_SHARE = 0.5;
/** A piece of several touching letters stands as tall as its line, within this
 *  share of the line's height… */
const WIDE_HEIGHT_TOL = 0.15;
/** …and leaves at least a quarter of its box empty. */
const WIDE_MAX_FILL = 0.75;
/** A capital or an "l" beside x-height letters stands up to this much taller… */
const CAPITAL_MAX_RATIO = 1.9;
/** …at letter spacing (share of the line's height), not word spacing: an icon
 *  next to a word keeps its distance… */
const CAPITAL_MAX_GAP = 0.3;
/** …and a word has only a couple of them at either end. More is another word. */
const CAPITAL_MAX_COUNT = 3;
/** A line's own slope may differ from the block's by about 10°. */
const LINE_MAX_SKEW_SIN = 0.17;
/** Letters vary in area; bricks, scales and beads repeat one shape (coefficient
 *  of variation). A row of repeats is a pattern, not a line of text. */
const LETTER_AREA_MIN_CV = 0.12;

const varied = (g: GlyphPiece[]): boolean => {
  const mean = g.reduce((s, c) => s + c.area, 0) / g.length;
  return Math.sqrt(g.reduce((s, c) => s + (c.area - mean) ** 2, 0) / g.length) >= LETTER_AREA_MIN_CV * mean;
};

/** Extent of a glyph along the direction (dx, dy). */
function extent(g: GlyphPiece, dx: number, dy: number): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const p of g.pts) {
    const v = p.x * dx + p.y * dy;
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return [lo, hi];
}

/** Split a glyph group into the parallel lines it holds, reading at `angle`,
 *  each with its extent across the lines. */
function splitLines(members: number[], cands: GlyphPiece[], angle: number): { members: number[]; lo: number; hi: number }[] {
  const ux = Math.cos(angle), uy = Math.sin(angle);
  const g = members
    .map((i) => {
      const [lo, hi] = extent(cands[i], -uy, ux);
      const [a0, a1] = extent(cands[i], ux, uy);
      return { i, lo, hi, mid: (lo + hi) / 2, a0, a1 };
    })
    .sort((a, b) => a.mid - b.mid);
  // A glyph joins the line whose band holds its middle.
  const rows: { lo: number; hi: number; m: typeof g }[] = [];
  for (const q of g) {
    const row = rows.find((r) => q.mid >= r.lo && q.mid <= r.hi);
    if (row) {
      row.m.push(q);
      row.lo = Math.min(row.lo, q.lo);
      row.hi = Math.max(row.hi, q.hi);
    } else rows.push({ lo: q.lo, hi: q.hi, m: [q] });
  }
  const out: { members: number[]; lo: number; hi: number }[] = [];
  for (const r of rows) {
    const h = letterSize(r.m.map((q) => cands[q.i]), (p) => p.y * ux - p.x * uy);
    let run: number[] = [];
    let reach = -Infinity;
    for (const q of [...r.m].sort((a, b) => a.a0 - b.a0)) {
      if (run.length > 0 && q.a0 - reach > LINE_MAX_GAP * h) {
        out.push({ members: run, lo: r.lo, hi: r.hi });
        run = [];
      }
      run.push(q.i);
      reach = Math.max(reach, q.a1);
    }
    out.push({ members: run, lo: r.lo, hi: r.hi });
  }
  return out;
}

/** The direction lettering marches in a block of lines: letters sit closer to
 *  their neighbours in the word than to the next line, so average the
 *  directions (undirected, hence doubled angles) to each nearest neighbour. */
function marchAngle(members: number[], cands: GlyphPiece[]): number {
  let c = 0, s = 0;
  for (const i of members) {
    let best = Infinity, dx = 0, dy = 0;
    for (const j of members) {
      if (j === i) continue;
      const x = cands[j].cx - cands[i].cx, y = cands[j].cy - cands[i].cy;
      const d = x * x + y * y;
      if (d < best) [best, dx, dy] = [d, x, y];
    }
    const a = 2 * Math.atan2(dy, dx);
    c += Math.cos(a);
    s += Math.sin(a);
  }
  return Math.atan2(s, c) / 2;
}

/** Oriented frame of a glyph group via PCA on the member centres. */
function frameOf(members: number[], cands: ReturnType<typeof glyphCandidates>, angle?: number): Cluster {
  let cx = 0, cy = 0;
  for (const i of members) {
    cx += cands[i].cx;
    cy += cands[i].cy;
  }
  cx /= members.length;
  cy /= members.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const i of members) {
    const dx = cands[i].cx - cx;
    const dy = cands[i].cy - cy;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  // Principal axis = the direction the letters march along.
  let angleRad = angle ?? 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // A single-glyph-wide column (all centres nearly coincident) has no reliable
  // axis — fall back to the members' own tallest extent orientation.
  if (Math.abs(sxx - syy) < 1e-6 && Math.abs(sxy) < 1e-6) angleRad = 0;
  // Project every member's ACTUAL ink vertices onto the along/cross axes for the
  // run's extents. Using the real polygon (not an axis-aligned square footprint)
  // makes the cross extent — the cap height — exact at any run angle; the old
  // square-corner projection inflated it by √2 (≈+41%) at 45°, so diagonal crest
  // text was re-typed ~40% too tall.
  const ux = Math.cos(angleRad), uy = Math.sin(angleRad);
  let loA = Infinity, hiA = -Infinity, loC = Infinity, hiC = -Infinity;
  const colorArea = new Map<string, number>();
  const objIds = new Set<string>();
  for (const i of members) {
    for (const p of cands[i].pts) {
      const a = (p.x - cx) * ux + (p.y - cy) * uy;
      const cc = -(p.x - cx) * uy + (p.y - cy) * ux;
      loA = Math.min(loA, a); hiA = Math.max(hiA, a);
      loC = Math.min(loC, cc); hiC = Math.max(hiC, cc);
    }
    colorArea.set(cands[i].colorId, (colorArea.get(cands[i].colorId) ?? 0) + cands[i].area);
    objIds.add(cands[i].objectId);
  }
  let colorId = cands[members[0]].colorId, best = -1;
  for (const [cid, a] of colorArea) {
    if (a > best) {
      best = a;
      colorId = cid;
    }
  }
  return {
    ids: [...objIds],
    cx, cy, angleRad,
    lengthMm: hiA - loA,
    heightMm: hiC - loC,
    colorId,
    order: 0,
  };
}

let clusterSeq = 0;

/** Detect text-like clusters in a traced result: rows of similar-sized compact
 *  glyph shapes. Each is returned with a stable id and an oriented preview quad
 *  so the dialog can highlight it and ask the user what it says. Deterministic
 *  order (top-to-bottom, left-to-right) so ids are stable across a redraw. */
export function detectTextClusters(objects: EmbObject[], minHeightMm = DEFAULT_MIN_HEIGHT_MM): DetectedTextCluster[] {
  const cands = letterCandidates(objects);
  const groups = clusterGlyphs(cands);
  // A group is only a WORD when its members actually march like letters:
  // centres on a line (small cross-axis residual), the run wider than tall,
  // cap height in lettering range, and roughly even spacing. A cartoon's
  // fists/feet/eyes pass the loose proximity link but fail these.
  const wordLike = (members: number[], c: Cluster): boolean => {
    // the LETTERS' size: with its tails, a 12mm "happy" stands 16mm
    const sin = Math.sin(c.angleRad), cos = Math.cos(c.angleRad);
    if (letterSize(members.map((i) => cands[i]), (q) => q.y * cos - q.x * sin) > WORD_MAX_HEIGHT_MM) return false;
    if (c.lengthMm / Math.max(1e-6, c.heightMm) < WORD_MIN_ELONGATION) return false;
    const ux = Math.cos(c.angleRad), uy = Math.sin(c.angleRad);
    const along: number[] = [];
    let residual2 = 0;
    let meanDim = 0;
    for (const i of members) {
      const dx = cands[i].cx - c.cx;
      const dy = cands[i].cy - c.cy;
      along.push(dx * ux + dy * uy);
      const cross = -dx * uy + dy * ux;
      residual2 += cross * cross;
      meanDim += cands[i].dim;
    }
    meanDim /= members.length;
    const rms = Math.sqrt(residual2 / members.length);
    if (rms > meanDim * (members.length <= SHORT_WORD_GLYPHS ? SHORT_WORD_CROSS_RESIDUAL : WORD_MAX_CROSS_RESIDUAL)) return false;
    // Spacing regularity: letters sit at roughly even pitch along the run.
    along.sort((a, b) => a - b);
    const gaps: number[] = [];
    for (let i = 1; i < along.length; i++) gaps.push(along[i] - along[i - 1]);
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
    if (mean <= 1e-6) return false;
    const sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
    return sd / mean <= WORD_MAX_GAP_CV;
  };
  // ARCHED words (badge text around a circle) fail the line test by design;
  // they pass the same gates measured ALONG the circle instead.
  const arcFrame = (members: number[]): (Cluster & { arc: TextArc; arcRms: number }) | null => {
    const fit = fitCircle(members.map((i) => ({ x: cands[i].cx, y: cands[i].cy })));
    if (!fit) return null;
    let meanDim = 0;
    let res2 = 0;
    const th: number[] = [];
    for (const i of members) {
      meanDim += cands[i].dim;
      const d = Math.hypot(cands[i].cx - fit.cx, cands[i].cy - fit.cy) - fit.r;
      res2 += d * d;
      th.push(Math.atan2(cands[i].cy - fit.cy, cands[i].cx - fit.cx));
    }
    meanDim /= members.length;
    const arcRms = Math.sqrt(res2 / members.length);
    if (arcRms > meanDim * ARC_MAX_RADIAL_RESIDUAL) return null;
    if (fit.r < ARC_MIN_RADIUS_GLYPHS * meanDim) return null;
    // Angular order around the circle, unwrapped about the members' mean direction.
    const mx = th.reduce((s, t) => s + Math.cos(t), 0), my = th.reduce((s, t) => s + Math.sin(t), 0);
    const mid = Math.atan2(my, mx);
    const rel = th.map((t) => Math.atan2(Math.sin(t - mid), Math.cos(t - mid))).sort((a, b) => a - b);
    const span = rel[rel.length - 1] - rel[0];
    if (span <= 0 || span > ARC_MAX_SWEEP_RAD) return null;
    const lengthMm = span * fit.r + meanDim;
    if (fit.r > ARC_MAX_RADIUS_PER_LENGTH * lengthMm) return null;
    // Even pitch along the arc.
    const gaps: number[] = [];
    for (let k = 1; k < rel.length; k++) gaps.push((rel[k] - rel[k - 1]) * fit.r);
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
    if (mean <= 1e-6) return null;
    const sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
    if (sd / mean > WORD_MAX_GAP_CV) return null;
    // Letter height measured RADIALLY (axis-aligned boxes inflate tilted letters).
    let lo = Infinity, hi = -Infinity;
    for (const i of members)
      for (const q of cands[i].pts) {
        const d = Math.hypot(q.x - fit.cx, q.y - fit.cy);
        lo = Math.min(lo, d);
        hi = Math.max(hi, d);
      }
    const heightMm = hi - lo;
    if (heightMm > WORD_MAX_HEIGHT_MM || lengthMm / Math.max(1e-6, heightMm) < WORD_MIN_ELONGATION) return null;
    // Reading direction: over the TOP of the circle left→right is increasing
    // angle (y-down), along the bottom it is decreasing.
    const top = Math.sin(mid) < 0;
    const pad = meanDim / 2 / fit.r;
    const startRad = top ? mid + rel[0] - pad : mid + rel[rel.length - 1] + pad;
    const sweepRad = (top ? 1 : -1) * (span + 2 * pad);
    const arc: TextArc = { cx: fit.cx, cy: fit.cy, r: (lo + hi) / 2, startRad, sweepRad, top };
    const centre = arcPoint(arc, (Math.abs(sweepRad) * arc.r) / 2, 0);
    const tangent = mid + (top ? Math.PI / 2 : -Math.PI / 2);
    const ids = [...new Set(members.map((i) => cands[i].objectId))];
    return {
      cx: centre.x,
      cy: centre.y,
      angleRad: Math.atan2(Math.sin(tangent), Math.cos(tangent)),
      lengthMm: Math.abs(sweepRad) * arc.r,
      heightMm,
      colorId: cands[members[0]].colorId,
      ids,
      order: 0,
      arc,
      arcRms,
    };
  };
  /** RMS of member centres off the PCA line. */
  const lineRms = (members: number[], c: Cluster): number => {
    const ux = Math.cos(c.angleRad), uy = Math.sin(c.angleRad);
    let r2 = 0;
    for (const i of members) {
      const cross = -(cands[i].cx - c.cx) * uy + (cands[i].cy - c.cy) * ux;
      r2 += cross * cross;
    }
    return Math.sqrt(r2 / members.length);
  };
  // TOUCHING LETTERS (tight slab serifs, blurred JPEG edges) trace as one piece
  // too wide to be a letter: "THE OLD" offered only "OLD", and retyping it left
  // the traced "THE" beside new lettering. Extend a line over same-colour
  // neighbours that stand exactly as tall as it does.
  // …and over a lone letter such a piece cuts off from the rest of its word.
  const pieces = [...glyphCandidates(objects, true), ...cands];
  const joinTouching = <T extends Cluster>(line: T): T => {
    const ux = Math.cos(line.angleRad), uy = Math.sin(line.angleRad);
    const at = line.cx * ux + line.cy * uy, across = line.cy * ux - line.cx * uy;
    let lo = at - line.lengthMm / 2, hi = at + line.lengthMm / 2;
    const ids = new Set(line.ids);
    const rest = pieces.filter((w) => {
      if (w.colorId !== line.colorId) return false;
      const [c0, c1] = extent(w, -uy, ux);
      const [a0, a1] = extent(w, ux, uy);
      const tol = WIDE_HEIGHT_TOL * line.heightMm;
      return (
        Math.abs(c0 - (across - line.heightMm / 2)) <= tol &&
        Math.abs(c1 - (across + line.heightMm / 2)) <= tol &&
        // Fused letters leave gaps in their box; a bar or a panel fills it.
        // (area counts holes as ink, so take them back off the outline)
        (w.dim <= GLYPH_MAX_DIM_MM ||
          2 * Math.abs(polygonArea(w.outer)) - w.area < WIDE_MAX_FILL * (a1 - a0) * (c1 - c0))
      );
    });
    for (let grew = true; grew; ) {
      grew = false;
      for (const w of rest) {
        const [a0, a1] = extent(w, ux, uy);
        if (a0 > hi + LINE_MAX_GAP * line.heightMm || a1 < lo - LINE_MAX_GAP * line.heightMm) continue;
        if (a0 >= lo - 1e-6 && a1 <= hi + 1e-6 && ids.has(w.objectId)) continue;
        lo = Math.min(lo, a0);
        hi = Math.max(hi, a1);
        ids.add(w.objectId);
        grew = true;
      }
    }
    const mid = (lo + hi) / 2 - at;
    return { ...line, cx: line.cx + mid * ux, cy: line.cy + mid * uy, lengthMm: hi - lo, ids: [...ids] };
  };
  // THE CAPITAL of a word is much taller than the rest, so the size family
  // leaves it out: "Maisie" offered only "aisie", and retyping it sewed the
  // traced "M" beside a new "aisie". Take in taller letters that stand on the
  // same baseline at letter spacing.
  const joinCapitals = <T extends Cluster & { glyphCount: number; letterHeightMm: number }>(line: T): T => {
    const ux = Math.cos(line.angleRad), uy = Math.sin(line.angleRad);
    const at = line.cx * ux + line.cy * uy, across = line.cy * ux - line.cx * uy;
    let lo = at - line.lengthMm / 2, hi = at + line.lengthMm / 2;
    let top = across - line.heightMm / 2;
    const feet = across + line.heightMm / 2;
    const tol = WIDE_HEIGHT_TOL * line.heightMm;
    const taller = pieces.filter((w) => {
      if (w.colorId !== line.colorId) return false;
      const [c0, c1] = extent(w, -uy, ux);
      const [a0, a1] = extent(w, ux, uy);
      const h = c1 - c0;
      // (a solid block as wide as it is tall is a mark, not a letter)
      const solid = 2 * Math.abs(polygonArea(w.outer)) - w.area >= WIDE_MAX_FILL * (a1 - a0) * h && a1 - a0 > 0.6 * h;
      return Math.abs(c1 - feet) <= tol && c0 < top - tol && h <= CAPITAL_MAX_RATIO * line.heightMm && !solid;
    });
    const ids = new Set(line.ids);
    let count = 0;
    let tallest = line.letterHeightMm;
    for (let grew = true; grew; ) {
      grew = false;
      for (const w of taller) {
        const [a0, a1] = extent(w, ux, uy);
        const reach = CAPITAL_MAX_GAP * line.heightMm;
        if (a0 > hi + reach || a1 < lo - reach || (a0 >= lo - 1e-6 && a1 <= hi + 1e-6)) continue;
        const [c0, c1] = extent(w, -uy, ux);
        lo = Math.min(lo, a0);
        hi = Math.max(hi, a1);
        top = Math.min(top, c0);
        tallest = Math.max(tallest, c1 - c0);
        ids.add(w.objectId);
        count++;
        grew = true;
      }
    }
    if (count === 0 || count > CAPITAL_MAX_COUNT) return line;
    const a = (lo + hi) / 2, c = (top + feet) / 2;
    return { ...line, cx: a * ux - c * uy, cy: a * uy + c * ux, lengthMm: hi - lo, heightMm: feet - top, letterHeightMm: tallest, glyphCount: line.glyphCount + count, ids: [...ids] };
  };
  /** The line's frame. Lettering in artwork is level far more often than not,
   *  and the letters' centres are a poor judge of slope: the tails on one side
   *  of "happy" tilt it 5°, and it was re-typed crooked. When most letters
   *  stand on (or reach up to) one level, the line IS level. */
  const lineFrame = (g: number[]): Cluster & { level: boolean } => {
    const frame = frameOf(g, cands);
    if (Math.abs(Math.sin(frame.angleRad)) > LEVEL_MAX_SIN) return { ...frame, level: false };
    const tol = LEVEL_FEET_TOL * letterSize(g.map((i) => cands[i]), (q) => q.y);
    const most = (v: number[]) => Math.max(...v.map((f) => v.filter((o) => Math.abs(o - f) <= tol).length));
    const ends = g.map((i) => extent(cands[i], 0, 1));
    // feet on the baseline, or tops at the x-height ("happy" is mostly tails)
    const aligned = Math.max(most(ends.map((x) => x[1])), most(ends.map((x) => x[0])));
    return aligned >= LEVEL_MIN_SHARE * g.length ? { ...frameOf(g, cands, 0), level: true } : { ...frame, level: false };
  };
  /** The same frame centred on the MIDDLE of the lettering. Its centre is the
   *  mean of the letters' centres (what the word test needs), which sits off
   *  the middle whenever wide and narrow letters are unevenly spread — so the
   *  box cut into the first letter and overshot the last. */
  const centred = (g: number[], f: Cluster): Cluster => {
    const ux = Math.cos(f.angleRad), uy = Math.sin(f.angleRad);
    let a0 = Infinity, a1 = -Infinity, c0 = Infinity, c1 = -Infinity;
    for (const i of g) {
      const [l, h] = extent(cands[i], ux, uy), [m, n] = extent(cands[i], -uy, ux);
      a0 = Math.min(a0, l); a1 = Math.max(a1, h); c0 = Math.min(c0, m); c1 = Math.max(c1, n);
    }
    const a = (a0 + a1) / 2, c = (c0 + c1) / 2;
    return { ...f, cx: a * ux - c * uy, cy: a * uy + c * ux };
  };
  const areaOf = (g: number[], arched = true) => {
    const frame = lineFrame(g);
    // An arc wins when the circle fits the letters clearly better than a line
    // (a strong arch can still squeak through the line test's tolerance).
    // Letters lined up level are no arch, though "happy" (one tall letter, then
    // tails) fits a circle nicely.
    const af = arched && !frame.level && g.length >= ARC_MIN_GLYPHS ? arcFrame(g) : null;
    if (af && af.heightMm >= minHeightMm && af.arcRms < 0.5 * lineRms(g, frame)) {
      const { cx, cy } = af.arc;
      return { ...af, glyphCount: g.length, letterHeightMm: letterSize(g.map((i) => cands[i]), (q) => Math.hypot(q.x - cx, q.y - cy)), clearMarginMm: undefined as number | undefined };
    }
    if (frame.heightMm >= minHeightMm && wordLike(g, frame)) {
      const ux = Math.cos(frame.angleRad), uy = Math.sin(frame.angleRad);
      const line = { ...joinTouching(centred(g, frame)), glyphCount: g.length, letterHeightMm: letterSize(g.map((i) => cands[i]), (q) => q.y * ux - q.x * uy) };
      return { ...joinCapitals(line), arc: undefined as TextArc | undefined, clearMarginMm: undefined as number | undefined };
    }
    return null;
  };
  type Area = NonNullable<ReturnType<typeof areaOf>>;
  // STACKED LINES of one colour sit as close as letters do, so they link into a
  // single group that is no word at all, and a two-line logo was offered no
  // text area. Read such a group as parallel lines, each judged on its own.
  const stackedLines = (g: number[]): Area[] => {
    let best: Area[] = [];
    let bestCount = SPLIT_MIN_SHARE * g.length;
    for (const angle of [0, marchAngle(g, cands)]) {
      const lines = splitLines(g, cands, angle);
      const found: Area[] = [];
      let count = 0;
      for (const l of lines) {
        if (l.members.length < 3 || !varied(l.members.map((i) => cands[i]))) continue;
        const area = areaOf(l.members, false);
        if (!area || Math.abs(Math.sin(area.angleRad - angle)) > LINE_MAX_SKEW_SIN) continue;
        const gap = Math.min(Infinity, ...lines.filter((o) => o.lo !== l.lo).map((o) => Math.max(o.lo - l.hi, l.lo - o.hi)));
        area.clearMarginMm = Math.min(REPLACE_MARGIN * area.heightMm, Math.max(0, gap / 2));
        found.push(area);
        count += l.members.length;
      }
      if (found.length > 1 && count >= bestCount) {
        best = found;
        bestCount = count + 1e-6;
      }
    }
    return best;
  };
  const raw = groups
    .flatMap((g) => {
      const whole = areaOf(g);
      return whole ? [whole] : stackedLines(g);
    })
    .sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  return raw.map((c, i) => {
    if (c.arc) {
      // Highlight/crop box: the corners around the arc band.
      const hc = c.heightMm / 2;
      const len = c.lengthMm;
      const pts: Point[] = [];
      for (let k = 0; k <= 16; k++) for (const cr of [-hc, hc]) pts.push(arcPoint(c.arc, (len * k) / 16, cr));
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      return {
        id: `txt-${i}-${clusterSeq++}`,
        angleDeg: (c.angleRad * 180) / Math.PI,
        heightMm: c.heightMm,
        lengthMm: c.lengthMm,
        cx: c.cx,
        cy: c.cy,
        colorId: c.colorId,
        quad: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }],
        removeIds: c.ids,
        glyphCount: c.glyphCount,
      letterHeightMm: c.letterHeightMm,
      clearMarginMm: c.clearMarginMm,
        arc: c.arc,
      };
    }
    const ca = Math.cos(c.angleRad), sa = Math.sin(c.angleRad);
    const hl = c.lengthMm / 2, hc = c.heightMm / 2;
    // Oriented box corners: centre ± half-length along run ± half-height across.
    const quad: Point[] = ([[hl, hc], [hl, -hc], [-hl, -hc], [-hl, hc]] as const).map(
      ([a, cc]) => ({ x: c.cx + a * ca - cc * sa, y: c.cy + a * sa + cc * ca }),
    );
    return {
      id: `txt-${i}-${clusterSeq++}`,
      angleDeg: (c.angleRad * 180) / Math.PI,
      heightMm: c.heightMm,
      lengthMm: c.lengthMm,
      cx: c.cx,
      cy: c.cy,
      colorId: c.colorId,
      quad,
      removeIds: c.ids,
      glyphCount: c.glyphCount,
      letterHeightMm: c.letterHeightMm,
      clearMarginMm: c.clearMarginMm,
    };
  });
}

/** Replace each user-named cluster with authored font lettering, rotated to the
 *  cluster's run angle and sized to its cap height. Clusters the user left blank
 *  keep their plain trace. */
export function placeManualText(opts: ManualTextOptions): ManualTextResult {
  const { assignments, clusters, font, fontId } = opts;
  const textObjects: EmbObject[] = [];
  const removeIds: string[] = [];
  const replaced: DetectedTextCluster[] = [];
  let placed = 0;
  for (const cl of clusters) {
    const text = (assignments[cl.id] ?? "").trim();
    if (!text) continue;
    if (cl.arc) {
      // ARCHED text sews along its own circle: the baseline is the arc at the
      // letters' feet (inner edge on the top of a circle, outer edge along the
      // bottom), sampled in reading order and run slightly long so the
      // centred layout never runs out of path. Stored as pathMm, so a re-edit
      // keeps the curve.
      const arc = cl.arc;
      const baseCross = arc.top ? -cl.heightMm / 2 : cl.heightMm / 2;
      const ext = cl.lengthMm * 0.25;
      const pathMm: Point[] = [];
      for (let k = 0; k <= 48; k++) pathMm.push(arcPoint(arc, -ext + ((cl.lengthMm + 2 * ext) * k) / 48, baseCross));
      // Span the traced arc: badge lettering is spaced out along its curve, and
      // a condensed face at zero tracking bunched in the middle of it. Spread
      // the letters to the traced length (never tighter than the font, never
      // more than a cap height apart).
      const natural = pathsBounds(layoutText({ text, font, fontId, heightMm: cl.heightMm, colorId: cl.colorId }).object.paths);
      const gaps = Math.max(1, [...text].length - 1);
      const letterSpacingMm = natural
        ? Math.min(
            cl.heightMm,
            // The length was measured at the letters' MIDDLE radius; the text
            // runs on its baseline circle, so scale to the same angle there.
            Math.max(0, (cl.lengthMm * ((arc.r + baseCross) / arc.r) * ARC_FILL_SHARE - (natural.maxX - natural.minX)) / gaps),
          )
        : 0;
      const { object } = layoutText({ text, font, fontId, heightMm: cl.heightMm, colorId: cl.colorId, name: text, pathMm, letterSpacingMm });
      if (object.paths.length === 0) continue;
      textObjects.push({
        ...object,
        text: { content: text, fontId: fontId ?? "oswald", heightMm: cl.heightMm, letterSpacingMm, pathMm },
      });
      removeIds.push(...cl.removeIds);
      replaced.push(cl);
      placed++;
      continue;
    }
    const { object } = layoutText({
      text,
      font,
      fontId,
      heightMm: cl.heightMm,
      colorId: cl.colorId,
      name: text,
    });
    if (object.paths.length === 0) continue;
    const rad = (cl.angleDeg * Math.PI) / 180;
    const ca = Math.cos(rad), sa = Math.sin(rad);
    const rotated = applyMatrix(object.paths, [ca, sa, -sa, ca, 0, 0]);
    const rb = pathsBounds(rotated)!;
    const dx = cl.cx - (rb.minX + rb.maxX) / 2;
    const dy = cl.cy - (rb.minY + rb.maxY) / 2;
    // A real TEXT object, not bare shapes: the engine's lettering handling
    // (overlap weld, regularized columns, one running-vs-satin decision per
    // word) keys on `text`, and the user can double-click to re-edit the words
    // later. An angled run stores its baseline as a straight path so a re-edit
    // keeps the angle (re-layout re-centres on the old centre).
    const angled = Math.abs(cl.angleDeg) > 2;
    const half = (cl.lengthMm / 2) * 1.2;
    textObjects.push({
      ...object,
      paths: rotated.map((r) => r.map((p) => ({ x: p.x + dx, y: p.y + dy }))),
      satinCenterlines: object.satinCenterlines
        ? applyMatrix(object.satinCenterlines, [ca, sa, -sa, ca, dx, dy])
        : undefined,
      text: {
        content: text,
        fontId: fontId ?? "oswald",
        heightMm: cl.heightMm,
        letterSpacingMm: 0,
        pathMm: angled
          ? [
              { x: cl.cx - half * ca, y: cl.cy - half * sa },
              { x: cl.cx + half * ca, y: cl.cy + half * sa },
            ]
          : undefined,
      },
    });
    removeIds.push(...cl.removeIds);
    replaced.push(cl);
    placed++;
  }
  return { textObjects, removeIds, placed, replaced, closeHoles: true };
}

/** Margin around a cluster's box, as a fraction of its cap height, within which
 *  a ring counts as part of the replaced text (ascenders, punctuation, the
 *  trace's own wobble). */
const REPLACE_MARGIN = 0.35;

/** True when every point of `ring` lies inside cluster `cl`'s oriented box,
 *  grown by REPLACE_MARGIN × its height. */
function ringInCluster(ring: Path, cl: DetectedTextCluster): boolean {
  if (cl.arc) {
    const m = REPLACE_MARGIN * cl.heightMm;
    return ring.every((p) => {
      const { along, cross } = arcCoords(cl.arc!, p);
      return Math.abs(cross) <= cl.heightMm / 2 + m && along >= -m && along <= cl.lengthMm + m;
    });
  }
  const rad = (cl.angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad), uy = Math.sin(rad);
  const m = REPLACE_MARGIN * cl.heightMm;
  const hl = cl.lengthMm / 2 + m;
  const hc = cl.heightMm / 2 + (cl.clearMarginMm ?? m);
  return ring.every((p) => {
    const dx = p.x - cl.cx, dy = p.y - cl.cy;
    return Math.abs(dx * ux + dy * uy) <= hl && Math.abs(-dx * uy + dy * ux) <= hc;
  });
}

/** Apply the result to a traced object list: drop rough glyphs, append clean
 *  lettering last (sewn on top).
 *
 *  Region-precise when the result names the replaced clusters: an object that
 *  owns glyphs loses only the rings INSIDE a replaced cluster (a white wrapper
 *  traced in the same object as white lettering keeps its wrapper), and when
 *  the lettering was re-set in a font, every other fill loses the rings nested
 *  inside the cluster (the letter-shaped holes and the islands in their
 *  counters) so the ground under the new type is solid instead of showing
 *  fabric wherever the new letterforms don't exactly cover the old ones. */
export function applyManualText(objects: EmbObject[], res: ManualTextResult): EmbObject[] {
  if (res.placed === 0) return objects;
  const drop = new Set(res.removeIds);
  const clusters = res.replaced;
  if (!clusters || clusters.length === 0) {
    return [...objects.filter((o) => !drop.has(o.id)), ...res.textObjects];
  }
  const inAny = (r: Path) => clusters.some((cl) => ringInCluster(r, cl));
  // The replaced glyphs' own rings: an island sitting INSIDE one of these is
  // that letter's COUNTER (the page showing through an A, R or O), traced as a
  // separate light object. Once the word is re-set in a narrower font those
  // islands no longer line up with any letter and poke out beside it.
  const removedGlyphRings: Path[] = [];
  for (const o of objects) if (drop.has(o.id)) for (const r of o.paths) if (inAny(r)) removedGlyphRings.push(r);
  const ringMid = (r: Path) => {
    let x = 0, y = 0;
    for (const p of r) {
      x += p.x;
      y += p.y;
    }
    return { x: x / r.length, y: y / r.length };
  };
  const isOldCounter = (r: Path) =>
    r.length >= 3 && inAny(r) && removedGlyphRings.some((g) => g !== r && pointInRing(ringMid(r), g));
  const kept: EmbObject[] = [];
  for (const o of objects) {
    if (drop.has(o.id)) {
      const rest = o.paths.filter((r) => !inAny(r));
      if (rest.length > 0 && rest.length < o.paths.length) kept.push({ ...o, paths: rest, nodes: undefined });
      else if (rest.length === o.paths.length) kept.push(o);
      continue;
    }
    if (res.closeHoles && o.type === "fill") {
      // Depth ≥ 1 = nested in another ring of the same object (a hole, or an
      // island inside a hole) — the cut-outs the old glyphs made.
      const nested = (i: number) =>
        o.paths.some((other, j) => j !== i && other.length >= 3 && o.paths[i].length > 0 && pointInRing(o.paths[i][0], other));
      const rest = o.paths.filter((r, i) => !(nested(i) && inAny(r)) && !isOldCounter(r));
      if (rest.length === 0) continue; // the object was only old counters
      kept.push(rest.length < o.paths.length ? { ...o, paths: rest, nodes: undefined } : o);
      continue;
    }
    kept.push(o);
  }
  return [...kept, ...res.textObjects];
}

/**
 * GUIDED mode: keep each cluster's ORIGINAL traced letterforms, but lay clean
 * font-topology satin down them (the professional "keep the client's type" move).
 * For a cluster whose traced letter regions line up 1:1 with the typed
 * characters (ignoring spaces), each region is guided by its character's font
 * skeleton. When the counts don't match — kerned serifs, split marks, an 'i'
 * dot — we DON'T guess a mapping; the cluster's objects are left as the plain
 * trace (still the original shape, just the engine's own skeleton). Honest
 * degradation over a wrong guess.
 */
export function placeGuidedText(opts: ManualTextOptions): ManualTextResult {
  const { assignments, clusters, objects, font, fontId } = opts;
  const byId = new Map(objects.map((o) => [o.id, o]));
  const textObjects: EmbObject[] = [];
  const removeIds: string[] = [];
  const replaced: DetectedTextCluster[] = [];
  let placed = 0;
  for (const cl of clusters) {
    const text = (assignments[cl.id] ?? "").replace(/\s+/g, "");
    if (!text) continue;
    const chars = [...text];
    // Traced letter regions in this cluster, ordered along the run axis.
    const rad = (cl.angleDeg * Math.PI) / 180;
    const ux = Math.cos(rad), uy = Math.sin(rad);
    const letters: { region: Path[]; along: number; box: { cx: number; cy: number } }[] = [];
    for (const id of cl.removeIds) {
      const obj = byId.get(id);
      if (!obj || obj.type !== "fill") continue;
      for (const region of splitFillRegions(obj.paths)) {
        const b = pathsBounds(region);
        if (!b) continue;
        const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
        const along = cl.arc ? arcCoords(cl.arc, { x: cx, y: cy }).along : (cx - cl.cx) * ux + (cy - cl.cy) * uy;
        letters.push({ region, along, box: { cx, cy } });
      }
    }
    letters.sort((a, b) => a.along - b.along);
    // Only guide when the letter count matches the typed characters — no guessing.
    if (letters.length !== chars.length) continue;
    const halfHeight = cl.heightMm / 2;
    // Each letter's along-run half-extent ≈ half the gap to its neighbours.
    const guided: GuidedLetter[] = letters.map((L, i) => {
      const prev = letters[i - 1]?.along ?? L.along - halfHeight;
      const next = letters[i + 1]?.along ?? L.along + halfHeight;
      const halfLen = Math.max(1, Math.min(L.along - prev, next - L.along));
      return {
        char: chars[i],
        rings: L.region,
        cx: L.box.cx,
        cy: L.box.cy,
        halfLen,
        halfHeight,
        // On an arc each letter turns with the circle's tangent at its spot.
        angleRad: cl.arc
          ? Math.atan2(L.box.cy - cl.arc.cy, L.box.cx - cl.arc.cx) + (cl.arc.top ? Math.PI / 2 : -Math.PI / 2)
          : rad,
        colorId: cl.colorId,
      };
    });
    const objs = guidedLetterObjects(guided, font, fontId ?? "", (rings, colorId, name) =>
      makeObjectFromPaths("fill", rings, colorId, name),
    );
    if (objs.length === 0) continue;
    textObjects.push(...objs);
    removeIds.push(...cl.removeIds);
    replaced.push(cl);
    placed++;
  }
  // Guided lettering follows the traced shapes exactly, so the holes under
  // them still match — only the glyph regions themselves are swapped.
  return { textObjects, removeIds, placed, replaced, closeHoles: false };
}

export { frameOf as _frameOf, glyphCandidates as _glyphCandidates, clusterGlyphs as _clusterGlyphs };
