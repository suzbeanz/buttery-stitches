import type {
  EmbObject,
  FabricProfile,
  Path,
  Point,
  Project,
} from "../../types/project";
import { resolveParams, fabricProfile } from "../../types/project";
import { effectiveProfile } from "./profile";
import { underlapObjects } from "../trace/underlap";
import { knockdownPass } from "../fix";
import { distance, railsFromCenterline, pathsBounds, offsetPolyline, pointInRings } from "../geometry";
import { runningStitch } from "./running";
import { autoPullCompMm, fillFromWideSatin, satinColumn } from "./satin";
import { tatamiFill, tatamiConcaveRuns, multiBlendFill, motifFill, motifRunAlong, carvePoints, splitFillRegions, autoFillAngleForRegions, autoFillAngle, crossStitchFill, embossThrows, embossCurvesForBounds } from "./fill";
import { contourFill } from "./contour";
import { medialColumns, columnsFromCenterlines, satinCoverage, residualPatches, type SatinColumn } from "./medial";
import { turningFill, flowFill, flowAlong, furFlowFill } from "./turning";
import { guidanceFieldFill, multiAngleFill } from "./field";
import { isSmallRoundFill, meanStrokeWidthMm, isBroadlyThick, splitComponents } from "./classify";
import { polygonArea } from "../trace/classify";
import { weldNonzero, ringsOverlap } from "../boolean";
import { columnUnderlay, fillUnderlayRuns, satinUnderlay, laydownRuns, LAYDOWN_MIN_AREA_MM2 } from "./underlay";
import { routeInkPieces, partitionInkComponents, type InkPiece } from "./inkroute";
import { MAX_SPARSE_SHARE, sparseShare } from "./sparse";
import { bareLength, orderStrokes, walkInk } from "./letterroute";
import { dropShortStitches, resampleByCount, splitLongTravels } from "./resample";

export * from "./running";
export * from "./satin";
export * from "./fill";
export * from "./resample";

/**
 * One needle event in the assembled design (millimeters).
 *  - `jump`: a travel move with no penetration (positions the needle).
 *  - `trim`: cut the thread before this event.
 *  - `underlay`: part of the stabilizing underlay pass (rendered dimmer).
 */
export interface EngineStitch {
  x: number;
  y: number;
  colorId: string;
  objectId: string;
  jump?: boolean;
  trim?: boolean;
  underlay?: boolean;
  /** a buried CONNECTOR stitch (a travel between shapes, hidden under coverage
   *  or inside same-colour ink) — drawn de-emphasised so the preview matches
   *  what fabric actually shows. */
  travel?: boolean;
  /** machine STOP after this point (appliqué: pause to lay/trim fabric). */
  stop?: boolean;
}

export interface DesignOptions {
  /** travels longer than this (mm) become a jump (default 3) */
  jumpThreshold?: number;
  /** travels longer than this (mm) also trim the thread (default 8) */
  trimThreshold?: number;
  /**
   * Insert automatic lock/tie stitches at the start of each thread run and
   * before every trim (default true). Disable in tests that assert raw counts.
   */
  lockStitches?: boolean;
}

/** Amplitude (mm) of a tie/lock stitch — a tiny zig back and forth. */
const TIE_AMPLITUDE = 0.8;
/** Smallest a tie tap may be (mm). A lock that bites only as far as a dense
 *  neighbour (~0.3 mm on tight fill/satin) punches nearly the anchor's own hole
 *  three times over → thread pile-up → machine JAM. So on a short neighbour we
 *  still throw a full segment along the run direction rather than collapsing in.
 *  A hair above the 0.5 mm inner-turn leveling floor: a tie is a deliberate
 *  sharp reversal, and a bite of exactly the floor left its survival to FP
 *  rounding — a leveled-away tap degraded the lock to a coincident double
 *  punch (caught by the fur-pipeline lock gate). */
const TIE_MIN_BITE = 0.55;
/** Number of penetrations in one tie/lock cluster. */
const TIE_COUNT = 3;
/** Stitch length (mm) for a travel run connecting nearby same-color shapes.
 *  Travels are hidden (under later coverage or inside same-colour ink), so the
 *  references run them LONG — longer travel stitches mean fewer perforations
 *  punched through the stitching they ride beneath. */
const TRAVEL_STITCH = 3.5;
/** Longest same-color gap (mm) we'll sew as a hidden travel UNDER later coverage
 *  rather than trim. Generous — home machines cannot cut mid-color (a "trim"
 *  jump just DRAGS a loose thread across the design; the sew-out that exposed
 *  this had a 62mm drag down a satin pole), while a covered travel is stitched
 *  flat and disappears under the later pass. Professional files bury travels of
 *  any length rather than jump; the cap only bounds truly pathological walks. */
const MAX_COVERED_TRAVEL = 150;
/** Longest EXPOSED (un-hidden) same-color gap still bridged with a stitched
 *  travel rather than trimmed. Kept small so touching elements connect but
 *  anything that would show as a thread slash across open fabric is cut. */
const EXPOSED_TRAVEL_MAX = 4;
/** Longest thread (mm) left lying between two LETTERS of a word. A plain hop may
 *  be 3mm, but between letters that is a bar of thread joining them up; under a
 *  millimetre the satin's own spread closes over it. */
const LETTER_BRIDGE_MAX_MM = 1;
/** Outlines this close (mm) are one shape: thread closes the gap. */
const SHAPES_TOUCH_MM = 0.3;
/** Longest thread (mm) left lying in the open between two separate SHAPES. */
const SHAPE_BRIDGE_MAX_MM = 1.5;
/** Longest gap (mm) bridged with a travel WITHIN one connected fill region (its
 *  own serpentine/spans), so a concave shape connects instead of trimming each
 *  row. Between separate regions, only a hidden or short gap travels. */
const INTRA_REGION_TRAVEL = 25;

/**
 * Build a small cluster of real penetrations that lock the thread at `anchor`.
 * The cluster zig-zags toward `toward` and back, ending on `anchor` so the
 * following (or preceding) stitching continues cleanly. The bite is the actual
 * distance to the neighboring penetration, capped at `TIE_AMPLITUDE` — so on
 * dense satin/fill the lock lands exactly ON the first real stitch (hidden under
 * it, never poking past the edge of a small shape), and on sparse running it's a
 * tidy ~0.8 mm tack. Genuine needle penetrations, never jumps, so the machine
 * actually fastens the thread instead of relying on tension alone.
 */
function tieStitches(anchor: Point, toward: Point): Point[] {
  const dx = toward.x - anchor.x;
  const dy = toward.y - anchor.y;
  const len = Math.hypot(dx, dy);
  // Aim the tie along the run direction; fall back to +x for a degenerate point.
  const ux = len > 1e-6 ? dx / len : 1;
  const uy = len > 1e-6 ? dy / len : 0;
  // Aim to hide under the real neighbor stitch, but never bite so short that the
  // taps pile sub-needle penetrations on the anchor (the jam): clamp to a safe band.
  const bite = Math.max(TIE_MIN_BITE, Math.min(TIE_AMPLITUDE, len > 1e-6 ? len : TIE_AMPLITUDE));
  const near: Point = { x: anchor.x + ux * bite, y: anchor.y + uy * bite };

  const out: Point[] = [];
  for (let i = 0; i < TIE_COUNT; i++) out.push(i % 2 === 0 ? near : { ...anchor });
  out.push({ ...anchor }); // always finish exactly on the anchor
  return out;
}

/** Mean rail-to-rail width (mm) of a satin column's rail pair, sampled at a few
 *  matched arc fractions — the width autoPullCompMm scales its comp by. */
function railPairWidth(left: Point[], right: Point[]): number {
  const n = 8;
  const ls = resampleByCount(left, n);
  const rs = resampleByCount(right, n);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.hypot(ls[i].x - rs[i].x, ls[i].y - rs[i].y);
  return sum / n;
}

/**
 * One continuous run of penetrations the needle sews without lifting. Underlay
 * and top layer are separate runs, and a fill yields a run per disjoint region,
 * so the assembler can jump between them instead of dragging one long stitch
 * (from an edge-run to the fill start, or across the gap between two letters).
 */
export interface StitchRun {
  pts: Point[];
  underlay: boolean;
  /** object-local connected-region index. Travels WITHIN a region connect (a
   *  fill's own serpentine); moves between regions (separate letters/blobs) trim
   *  unless hidden. Default 0 for single-region objects (running/satin). */
  region?: number;
  /** emit a machine STOP after this run (appliqué fabric placement/trim pause). */
  stopAfter?: boolean;
  /** disallow a BARE same-region travel into this run (one that isn't hidden under
   *  a fill). Set for satin columns: connectors between a glyph's columns must run
   *  hidden under the stitching or be trimmed, never slash across a counter. Tatami
   *  rows leave this false so a fill's own spans still bridge a notch. */
  noBareTravel?: boolean;
  /** TRIM across any gap into this run — never bridge it with a stitched travel, not
   *  even a hidden/buried one. Set for top-layer line-art (an outline, a ladder): the
   *  separate strokes shouldn't be linked by thread (a buried connector still shows
   *  where it crosses a gap between strokes), so a clean jump+trim is the right move. */
  trimGaps?: boolean;
  /** outline of the satin-column region this run belongs to (a letter): a hop
   *  between two of its runs walks along this ink instead of across an opening. */
  ink?: Path[];
  /** override thread color for this run (multi-blend's second color); defaults to
   *  the object's colorId. */
  colorId?: string;
}

/** Push a run if it has any penetrations. */
function addRun(
  runs: StitchRun[],
  pts: Point[],
  underlay: boolean,
  region = 0,
  noBareTravel = false,
  colorId?: string,
  trimGaps = false,
): void {
  if (pts.length > 0) runs.push({ pts, underlay, region, noBareTravel, colorId, trimGaps });
}

/**
 * Minimum fraction of a region a medial satin must cover to be used. Below this
 * the skeleton produced broken/scattered stitches, so we fall back to tatami.
 */
const MIN_SATIN_COVERAGE = 0.82;

/** Coverage bar for an AUTHORED decomposition (lower than the auto gate): the spec
 *  is trusted and the residual fill closes the small wedges where strokes are
 *  authored short of a junction. Below this the spec clearly didn't fit the glyph,
 *  so we fall back to the auto skeleton. */
const AUTHORED_MIN_COVERAGE = 0.65;

/** A region whose larger dimension is below this is a tittle/period/accent — sewn
 *  as one satin block across its long axis, not skeletonized into a cross. */
const SMALL_FEATURE_MM = 3.2;

/** Gradient fillStyle: the sparse edge is this multiple of the dense row spacing. */
const GRADIENT_FILL_MUL = 2.6;

/** Half-width (mm) of a carved relief groove: penetrations within this of a carve
 *  curve are skipped. Thin, so the float across the groove stays machine-safe. */
const CARVE_GROOVE_MM = 0.8;

/**
 * Greedily order a set of independent runs so each starts near where the last
 * ended, reversing a run when its far end is the closer one. Shortens the travel
 * (and so the jumps) between a region's satin strokes without changing any
 * stitch geometry.
 */
/** A round blob wider than this (mm, across its narrow side) sews as flat
 *  rows, not satin — see columnsFor in generateObjectRuns. */
const ROUND_SATIN_MAX_MM = 3.5;

/** Compact, near-elliptical outline: 4πA/P² ≥ 0.6, with P the CONVEX HULL's
 *  perimeter so traced jaggies and a highlight biting the edge don't count
 *  against it (a cartoon pupil scores ~0.8, a stroke < 0.4): a pupil, a dot,
 *  a nose — not a stroke, a letter or a curled shape (solidity gate). No size
 *  cap. */
function isRoundBlob(region: Path[]): boolean {
  const hull = convexHull(region[0]);
  let per = 0;
  for (let i = 0; i < hull.length; i++) per += distance(hull[i], hull[(i + 1) % hull.length]);
  // NET area: a ring band (an annulus) is a stroke and keeps its satin.
  const area = regionAreaMm2(region);
  const hullArea = Math.abs(polygonArea(hull));
  return per > 0 && hullArea > 0 && area / hullArea >= ROUND_MIN_SOLIDITY && (4 * Math.PI * area) / (per * per) >= 0.6;
}
/** Area ÷ hull area: a pupil less its highlight bite keeps ~0.85; an S, C or
 *  any curled serpentine shape falls well below. */
const ROUND_MIN_SOLIDITY = 0.8;

/** Andrew's monotone-chain convex hull. */
function convexHull(pts: Path): Path {
  const s = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (s.length < 3) return s;
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of s) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = s.length - 1; i >= 0; i--) {
    const p = s[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** Narrow-side span (mm) of a ring's bounding box. */
function roundSpanMm(ring: Path): number {
  const b = pathsBounds([ring]);
  return b ? Math.min(b.maxX - b.minX, b.maxY - b.minY) : 0;
}

/** Net area (mm²) of a residual patch: outer ring minus its holes. */
function patchNetArea(rings: Path[]): number {
  return Math.abs(polygonArea(rings[0])) - rings.slice(1).reduce((s, h) => s + Math.abs(polygonArea(h)), 0);
}

/** Net area (mm²) of a fill region: outer ring minus its holes. */
function regionAreaMm2(region: Path[]): number {
  if (region.length === 0) return 0;
  let a = Math.abs(polygonArea(region[0]));
  for (let i = 1; i < region.length; i++) a -= Math.abs(polygonArea(region[i]));
  return Math.max(0, a);
}

function orderByNearest(runs: Point[][], from: Point | null): Point[][] {
  const remaining = runs.filter((r) => r.length > 0);
  const out: Point[][] = [];
  let cursor = from;
  while (remaining.length > 0) {
    let best = 0;
    let bestReversed = false;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const r = remaining[i];
      if (!cursor) {
        best = i;
        bestReversed = false;
        break;
      }
      const head = r[0];
      const tail = r[r.length - 1];
      const dHead = Math.hypot(head.x - cursor.x, head.y - cursor.y);
      const dTail = Math.hypot(tail.x - cursor.x, tail.y - cursor.y);
      if (dHead < bestDist) {
        bestDist = dHead;
        best = i;
        bestReversed = false;
      }
      if (dTail < bestDist) {
        bestDist = dTail;
        best = i;
        bestReversed = true;
      }
    }
    const [chosen] = remaining.splice(best, 1);
    const run = bestReversed ? [...chosen].reverse() : chosen;
    out.push(run);
    cursor = run[run.length - 1];
  }
  return twoOptRuns(out, from);
}

/** Weight of a hop's length lying over pieces ALREADY sewn, relative to its
 *  plain length: such a hop sews as a visible line on the finished fill. */
const EXPOSED_HOP_WEIGHT = 6;
/** Largest piece count the exposure-aware reorder runs on (O(n³) worst case). */
const HIDE_ORDER_MAX_RUNS = 40;

/** A closed loop (an edge run) can be entered anywhere: rotate it to start at
 *  its point nearest `p` (and end back there). Open runs are returned as-is. */
export function enterLoopNear(run: Point[], p: Point | null): Point[] {
  if (!p || run.length < 3 || distance(run[0], run[run.length - 1]) > 0.5) return run;
  const ring = run.slice(0, -1);
  let k = 0;
  let bd = Infinity;
  ring.forEach((q, i) => {
    const d = distance(q, p);
    if (d < bd) [bd, k] = [d, i];
  });
  const rot = [...ring.slice(k), ...ring.slice(0, k)];
  return [...rot, rot[0]];
}

/**
 * Re-sequence a fill's pieces so the hops between them run over ground still
 * to be sewn (buried by the later rows) instead of across finished rows.
 * Nearest-neighbour leaves a small piece — the tip mend beside a cartoon eye —
 * for last, after everything around it is sewn: the hop to it then lies on the
 * finished fill (24mm of orange travel across a fox's face). Here each piece
 * is tried at every earlier slot (and both directions); a move is kept when
 * total hop length + EXPOSED_HOP_WEIGHT × hop length over already-sewn pieces
 * (plus the hop out to `exitTo`, the next region) drops. `after[i]` lists the
 * pieces that must precede piece i (an edge run follows the rows it caps).
 * Pure reordering — the pieces themselves are unchanged. Returns
 * [piece index, reversed] pairs.
 */
export function orderHidingTravelIdx(
  runs: Point[][],
  from: Point | null,
  after?: number[][],
  exitTo?: Point | null,
): [number, boolean][] {
  const n = runs.length;
  const identity = (): [number, boolean][] => {
    let cur = from;
    return runs.map((r, i) => {
      const rev = cur ? distance(cur, r[r.length - 1]) < distance(cur, r[0]) : false;
      cur = rev ? r[0] : r[r.length - 1];
      return [i, rev];
    });
  };
  if (n < 2 || n > HIDE_ORDER_MAX_RUNS) return identity();
  const CELL = 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of runs) for (const q of r) {
    if (q.x < minX) minX = q.x;
    if (q.y < minY) minY = q.y;
    if (q.x > maxX) maxX = q.x;
    if (q.y > maxY) maxY = q.y;
  }
  if (from) {
    minX = Math.min(minX, from.x); minY = Math.min(minY, from.y);
    maxX = Math.max(maxX, from.x); maxY = Math.max(maxY, from.y);
  }
  const w = Math.floor((maxX - minX) / CELL) + 2;
  const h = Math.floor((maxY - minY) / CELL) + 2;
  const cellOf = (x: number, y: number) => Math.floor((y - minY) / CELL) * w + Math.floor((x - minX) / CELL);
  // Cells each piece's stitching covers (its segments, sampled at half a cell).
  const cells = runs.map((r) => {
    const set = new Set<number>();
    for (let k = 0; k < r.length; k++) {
      const a = r[k], b = r[Math.min(k + 1, r.length - 1)];
      const m = Math.max(1, Math.ceil(distance(a, b) / (CELL / 2)));
      for (let j = 0; j <= m; j++) set.add(cellOf(a.x + ((b.x - a.x) * j) / m, a.y + ((b.y - a.y) * j) / m));
    }
    return [...set];
  });
  const sewnAt = new Int32Array(w * h);
  // Cost of a sequence of piece indices; each piece is entered from the end
  // nearer the cursor (as nearest-neighbour does).
  const cost = (seq: number[]): number => {
    sewnAt.fill(n + 1);
    let cursor = from;
    let total = 0;
    seq.forEach((pi, step) => {
      const r = enterLoopNear(runs[pi], cursor);
      let head = r[0], tail = r[r.length - 1];
      if (cursor && distance(cursor, tail) < distance(cursor, head)) [head, tail] = [tail, head];
      if (cursor) total += hop(cursor, head, step);
      for (const c of cells[pi]) if (sewnAt[c] > step) sewnAt[c] = step;
      cursor = tail;
    });
    // The way OUT matters too: ending far from the next region leaves the hop
    // there across everything just sewn.
    if (exitTo && cursor) total += hop(cursor, exitTo, n);
    return total;
  };
  // A hop's length plus the weighted length of it lying over cells sewn
  // before `step` (cells outside the grid count as open fabric).
  const hop = (a: Point, b: Point, step: number): number => {
    const d = distance(a, b);
    const m = Math.max(1, Math.ceil(d / (CELL / 2)));
    let over = 0;
    for (let j = 1; j < m; j++) {
      const x = a.x + ((b.x - a.x) * j) / m;
      const y = a.y + ((b.y - a.y) * j) / m;
      if (x < minX || y < minY || x > maxX || y > maxY) continue;
      if (sewnAt[cellOf(x, y)] < step) over++;
    }
    return d + EXPOSED_HOP_WEIGHT * ((d * over) / m);
  };
  // `after[i]`: pieces that must be sewn before piece i (an edge run caps the
  // rows it borders, so it follows them).
  const respects = (seq: number[]): boolean => {
    const pos = new Int32Array(n);
    seq.forEach((pi, k) => (pos[pi] = k));
    return seq.every((pi) => (after![pi] ?? []).every((q) => pos[q] < pos[pi]));
  };
  let seq = runs.map((_, i) => i);
  let best = cost(seq);
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (let from_ = n - 1; from_ > 0; from_--) {
      for (let to = 0; to < from_; to++) {
        const cand = [...seq];
        const [pi] = cand.splice(from_, 1);
        cand.splice(to, 0, pi);
        if (after && !respects(cand)) continue;
        const c = cost(cand);
        if (c < best - 0.5) {
          best = c;
          seq = cand;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  // Same nearest-end orientation the cost assumed.
  const out: [number, boolean][] = [];
  let cursor = from;
  for (const pi of seq) {
    const r = runs[pi];
    const rev = cursor ? distance(cursor, r[r.length - 1]) < distance(cursor, r[0]) : false;
    out.push([pi, rev]);
    cursor = rev ? r[0] : r[r.length - 1];
  }
  return out;
}

/** Largest run count we 2-opt; beyond this the O(n²) passes aren't worth it. */
const TWO_OPT_MAX_RUNS = 400;

/**
 * 2-opt refinement of an ordered set of REVERSIBLE runs (satin columns, fill
 * rows, tatami pieces): repeatedly reverse a sub-sequence when doing so shortens
 * the travel between pieces. Reversing a block flips both its order AND each run
 * (so we enter each from its other end); because run-to-run distance is
 * symmetric, only the two boundary connectors change, giving an O(1) delta per
 * candidate move. This is the "auto-branching" travel optimizer — it cuts the
 * jumps/trims a greedy nearest-neighbour order leaves on the table. Pure geometry.
 */
function twoOptRuns(runs: Point[][], from: Point | null): Point[][] {
  const n = runs.length;
  if (n < 3 || n > TWO_OPT_MAX_RUNS) return runs;
  const arr = runs.slice();
  const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const head = (r: Point[]) => r[0];
  const tail = (r: Point[]) => r[r.length - 1];
  let improved = true;
  let pass = 0;
  while (improved && pass++ < 8) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      const prevEnd = i === 0 ? from : tail(arr[i - 1]);
      for (let j = i + 1; j < n; j++) {
        const iStart = head(arr[i]);
        const jEnd = tail(arr[j]);
        const nextStart = j + 1 < n ? head(arr[j + 1]) : null;
        // Edges broken: prevEnd→iStart and jEnd→nextStart. After reversing the
        // block [i..j] (order + each run): prevEnd→jEnd and iStart→nextStart.
        const before =
          (prevEnd ? dist(prevEnd, iStart) : 0) + (nextStart ? dist(jEnd, nextStart) : 0);
        const after =
          (prevEnd ? dist(prevEnd, jEnd) : 0) + (nextStart ? dist(iStart, nextStart) : 0);
        if (after + 1e-6 < before) {
          const block = arr.slice(i, j + 1).reverse().map((r) => [...r].reverse());
          arr.splice(i, j - i + 1, ...block);
          improved = true;
        }
      }
    }
  }
  return arr;
}

/** Centroid of a region (mean of its outer ring) — its travel-routing anchor. */
function regionAnchor(region: Point[][]): Point {
  const ring = region[0] ?? [];
  if (ring.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of ring) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / ring.length, y: sy / ring.length };
}

/**
 * Order a fill's regions to minimise the travel between them (auto-branching at
 * the region level): a deterministic nearest-neighbour walk from the top-left
 * region, then 2-opt. Returns the index permutation. Regions otherwise sew in
 * arbitrary trace order, which strands far regions and racks up jumps/trims on
 * scattered fills (polka dots, multi-blob logos, sparse lettering).
 */
function orderByTravel(pts: Point[]): number[] {
  const n = pts.length;
  const idx = pts.map((_, i) => i);
  if (n <= 2 || n > TWO_OPT_MAX_RUNS) return idx;
  const d = (a: number, b: number) => Math.hypot(pts[a].x - pts[b].x, pts[a].y - pts[b].y);
  // Deterministic start: the top-left region.
  let start = 0;
  for (let i = 1; i < n; i++) {
    if (pts[i].y < pts[start].y - 1e-9 || (Math.abs(pts[i].y - pts[start].y) < 1e-9 && pts[i].x < pts[start].x)) start = i;
  }
  const used = new Array(n).fill(false);
  const order = [start];
  used[start] = true;
  for (let k = 1; k < n; k++) {
    const c = order[order.length - 1];
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      if (!used[i]) {
        const dd = d(c, i);
        if (dd < bd) {
          bd = dd;
          best = i;
        }
      }
    }
    order.push(best);
    used[best] = true;
  }
  let improved = true;
  let pass = 0;
  while (improved && pass++ < 8) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      const prev = i === 0 ? -1 : order[i - 1];
      for (let j = i + 1; j < n; j++) {
        const next = j + 1 < n ? order[j + 1] : -1;
        const a = order[i];
        const b = order[j];
        const before = (prev >= 0 ? d(prev, a) : 0) + (next >= 0 ? d(b, next) : 0);
        const after = (prev >= 0 ? d(prev, b) : 0) + (next >= 0 ? d(a, next) : 0);
        if (after + 1e-6 < before) {
          let lo = i;
          let hi = j;
          while (lo < hi) {
            const t = order[lo];
            order[lo] = order[hi];
            order[hi] = t;
            lo++;
            hi--;
          }
          improved = true;
        }
      }
    }
  }
  return order;
}

/**
 * Widest stroke (mm) that still reads as clean satin. With density compensation,
 * pull compensation, and staggered split satin all in place, columns up to this
 * width sew as smooth, shiny satin — which is what most lettering (script AND
 * regular capitals) wants. Genuinely broad strokes beyond this (heavy block
 * faces) still fall to a solid tatami fill, exactly like the printed letterform.
 */
const MAX_SATIN_STROKE_MM = 6;

/** AUTO fill style tries satin when the region's mean stroke width is at or
 *  under this (mm) — narrow columns (poles, stems, bars) read far cleaner as
 *  satin across than as a few lengthwise tatami cords. Kept under
 *  MAX_SATIN_STROKE_MM so the medial gates stay the final word. */
const AUTO_SATIN_MAX_WIDTH_MM = 4;

/** Minimum bare-patch area (mm²) worth covering behind a turned/field/flow fill.
 *  Smaller than satin's inter-row speck floor because a pennant/leaf TIP is only
 *  a couple of mm² yet is the shape's most visible feature. */
const TIP_PATCH_MIN_MM2 = 0.5;

/** A turned/field/flow fill must cover at least this fraction of its region or
 *  it falls back to tatami (residual patching handles small tips; this catches
 *  wholesale failures). */
const MIN_TURNED_COVERAGE = 0.85;

/** AUTO turning/flow requires the region to be thin nearly everywhere: no
 *  substantial interior farther than this (mm) from an edge. A crescent's
 *  12mm wall passes; a solid 33mm-wide ellipse is broadly thick and fills as
 *  flat tatami instead. */
const BAND_MAX_HALF_WIDTH_MM = 8;

/**
 * Medial-axis satin columns for a region, but only if they'd actually look good:
 * the strokes must be narrow enough to satin cleanly AND the satin must cover
 * the glyph. Otherwise returns `[]` so the caller lays a solid tatami fill —
 * shiny where it helps, crisp and solid where it doesn't, never sloppy.
 */
function acceptableSatin(
  region: Path[],
  density: number,
  pullScale: number,
  authored?: Path[],
  regularize = false,
): SatinColumn[] {
  // Adaptive skeleton resolution: a fixed 0.4 mm grid is far too coarse for small
  // lettering (a 2.5 mm stroke is barely 6 cells wide, so the skeleton staircases
  // and the rails wobble). Scale the cell to the region so a letter is resolved
  // finely while a big auto-digitized blob stays cheap. Clamped both ways; the
  // medial code caps total cells and falls back to fill if a region is enormous.
  // MULTI-COMPONENT region (a text object is one region with a component per
  // glyph): process each component through this whole pipeline independently.
  // As one blob, the grid is sized to the phrase while the strokes are
  // glyph-sized — small glyphs starve and dots produce no skeleton at all
  // (4mm lettering measured 0.77 coverage). Per component, every path below
  // (dot block, authored, medial) sees glyph-scale geometry. A component the
  // gate rejects contributes nothing here — the caller's residual patching
  // finds it as a bare region and closes it.
  const comps = splitComponents(region);
  if (comps.length > 1) {
    const all: SatinColumn[] = [];
    for (const comp of comps) {
      all.push(...acceptableSatin(comp, density, pullScale, authored, regularize));
    }
    return all;
  }
  const b = pathsBounds(region);
  const span = b ? Math.min(b.maxX - b.minX, b.maxY - b.minY) : 12;
  // Resolution must track the STROKE WIDTH, not just the bounding box: a
  // crest-sized border ring has a huge bbox but a ~2mm band, and at 0.4mm
  // cells that band is 5 cells wide — the thinned skeleton lands off-centre
  // (cell parity), the width caps then clip the far rail, and a bare strip
  // runs down the whole flank (measured: ring coverage 0.88 at 0.4mm cells vs
  // 0.996 at 0.15mm). width/14 keeps ~14 cells across any stroke.
  const strokeW = meanStrokeWidthMm(region);
  // Floor 0.06 (was 0.12): hairline strokes — 4mm lettering runs ~0.55mm —
  // need it to center their skeleton; span/60 keeps big regions coarse, so
  // the fine floor only ever engages on glyph-scale geometry.
  const cellMm = Math.max(
    0.06,
    Math.min(0.4, span / 60, strokeW > 0 ? strokeW / 14 : Infinity),
  );
  // Small feature (an i/j tittle, a period, an accent) OR a small round dot (a golf
  // ball, an eye): its medial axis is a tiny cross that satins as a criss-cross
  // mess, and tatami leaves rough little rows. Lay ONE clean satin block across its
  // long axis instead.
  if (b) {
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    if (Math.max(w, h) <= SMALL_FEATURE_MM || isSmallRoundFill(region)) {
      const cx = (b.minX + b.maxX) / 2;
      const cy = (b.minY + b.maxY) / 2;
      const centerline: Point[] =
        w >= h
          ? [{ x: b.minX + w * 0.18, y: cy }, { x: b.maxX - w * 0.18, y: cy }]
          : [{ x: cx, y: b.minY + h * 0.18 }, { x: cx, y: b.maxY - h * 0.18 }];
      const cols = columnsFromCenterlines(region, [centerline], { density, pullScale, cellMm });
      // The block must PROVE it covers, same bar as the medial gate below. A
      // true dot passes trivially — but a compact serpentine glyph (a 5mm S
      // fills 55% of its bbox, enough to fool isSmallRoundFill) is NOT a dot:
      // one straight block leaves its hooks bare and its throws crisscross the
      // bends. Let it fall through to its medial columns instead.
      if (cols.length && satinCoverage(region, cols.map((c) => c.gateThrows), Math.min(0.5, cellMm * 2.5)) >= MIN_SATIN_COVERAGE) {
        return cols;
      }
    }
  }
  // Authored decomposition (flagship font): lay a column down each hand-placed
  // centerline. The spec is trusted, and the engine's residual fill closes the
  // small wedges where strokes are authored short of a junction (W/M valleys), so
  // the bar is lower than the auto gate — but still high enough that a spec that
  // mostly missed (matched the wrong region, bad coords) falls back to the auto
  // skeleton rather than sewing something broken.
  if (authored && authored.length) {
    // Authored strokes COMPETE with the auto skeleton on measured coverage
    // (the same referee that picks turned-vs-flat fills). Hand-authored specs
    // and auto-derived glyph strokes both go through this: whichever sews
    // more of the region wins, with a small preference for the authored
    // candidate (its stroke ORDER and junction splits are deliberate).
    const cols = columnsFromCenterlines(region, authored, { density, pullScale, cellMm });
    const authoredCov = cols.length
      ? satinCoverage(region, cols.map((c) => c.gateThrows))
      : 0;
    if (authoredCov >= AUTHORED_MIN_COVERAGE) {
      const auto = medialColumns(region, { density, pullScale, cellMm, regularize });
      const autoCov = auto.length ? satinCoverage(region, auto.map((c) => c.gateThrows)) : 0;
      if (autoCov > authoredCov + 0.015) {
        // The auto skeleton measurably covers better here — take it.
        const widths = auto.map((c) => c.widthMm).sort((a, b) => a - b);
        if (widths[widths.length >> 1] <= MAX_SATIN_STROKE_MM && autoCov >= MIN_SATIN_COVERAGE) return auto;
      }
      return cols;
    }
  }
  const columns = medialColumns(region, { density, pullScale, cellMm, regularize });
  if (columns.length === 0) return [];
  // A solid CONVEX patch (the pink of a cat's ear) has no strokes: its skeleton
  // is a star of short arms, and columns down each of them cross in the middle
  // and fray at the rim. Flat rows are right there.
  if (!regularize && columns.length > 1 && region.length === 1 && convexShare(region[0]) > CONVEX_MIN_SHARE) return [];

  // Median stroke width across the glyph's strokes; bold/large faces fail this
  // and fall through to a solid fill.
  const widths = columns.map((c) => c.widthMm).sort((a, b) => a - b);
  const medianWidth = widths[widths.length >> 1];
  if (medianWidth > MAX_SATIN_STROKE_MM) return [];

  const coverage = satinCoverage(region, columns.map((c) => c.gateThrows));
  return coverage >= MIN_SATIN_COVERAGE ? columns : [];
}

/** A ring filling this much of its convex hull is a solid patch, not a stroke shape. */
const CONVEX_MIN_SHARE = 0.9;

/** Share of its convex hull that a ring fills (1 = convex). */
function convexShare(ring: Path): number {
  const area = Math.abs(polygonArea(convexHull(ring)));
  return area > 0 ? Math.abs(polygonArea(ring)) / area : 0;
}

/** Largest residual patch (mm, longest side) still sewn as one satin block
 *  instead of tatami rows — junction cores and crossing wedges are ~1-4mm. */
const PATCH_BLOCK_MAX_MM = 5;

/** A residual patch no wider than this (mm, across its principal axis) is a
 *  thin SLIVER hugging a column edge or curve apex — mended with quiet running
 *  passes along its spine. A satin block or tatami rows across it would lay
 *  visible stitches FIGHTING the column direction (the crown of an arch grew a
 *  sprayed web exactly this way). */
const PATCH_SLIVER_MAX_W_MM = 1.6;

/**
 * Principal axis of a ring via covariance: unit axis, centroid, and the spans
 * along (t) and across (s) the axis.
 */
function principalAxis(ring: Path): { ux: number; uy: number; cx: number; cy: number; spanT: number; spanS: number; tMin: number } {
  let cx = 0, cy = 0;
  for (const p of ring) { cx += p.x; cy += p.y; }
  cx /= ring.length; cy /= ring.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of ring) {
    const dx = p.x - cx, dy = p.y - cy;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ux = Math.cos(theta), uy = Math.sin(theta);
  let tMin = Infinity, tMax = -Infinity, sMin = Infinity, sMax = -Infinity;
  for (const p of ring) {
    const t = (p.x - cx) * ux + (p.y - cy) * uy;
    const s = -(p.x - cx) * uy + (p.y - cy) * ux;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  return { ux, uy, cx, cy, spanT: tMax - tMin, spanS: sMax - sMin, tMin };
}

/**
 * Mend a thin sliver patch with running passes down its spine (out and back —
 * a bean-like double so it actually reads solid), or null when the patch is
 * genuinely two-dimensional. The spine follows the sliver's own midline, so on
 * a curved crescent (an arch crown) the mend hugs the curve.
 */
function sliverMendRun(patch: Path, stitchLength: number, compactOk = false): Point[] | null {
  const ax = principalAxis(patch);
  // compactOk: LAST-RESORT mode for a line-art junction wedge — compact or
  // bent, so both the sliver gate below and the straight satin block decline
  // it, and line art has no tatami fallback: the wedge stayed a visible
  // pinhole at the joint (a cartoon's network kept 8 such holes >2mm²). The
  // bucket passes below follow the patch's own boundary per bucket, so they
  // fill a compact blob just as quietly; only the elongation demand is waived.
  if (compactOk) {
    if (ax.spanS > 4) return null;
  } else if (ax.spanS > PATCH_SLIVER_MAX_W_MM || ax.spanT < ax.spanS * 2) return null;
  // Long strips are beyond a mend's pay grade: a 20mm flank sliver needs the
  // tatami patch (proven to cover it); skinny spine passes on that length
  // follow the PCA axis of a gently CURVED strip and miss half of it. In
  // compactOk (line-art last resort) length is allowed — a beaned hairline
  // leaves a long thin flank strip down its whole branch and there is no
  // tatami behind it — but the result must PROVE it covers (below): on a
  // U-shaped strip the per-bucket midline lands between the arms, and that
  // failed mend must not sew.
  if (!compactOk && ax.spanT > 8) return null;
  // Enough passes that the mend actually reads solid (~0.45mm per thread).
  const passes = Math.max(2, Math.ceil(ax.spanS / 0.45));
  // Midline: bucket boundary points along the axis, midpoint of each bucket's
  // across-extents — follows a curved sliver instead of cutting its chord.
  const K = Math.max(2, Math.ceil(ax.spanT / 0.8));
  const lo: number[] = new Array(K).fill(Infinity);
  const hi: number[] = new Array(K).fill(-Infinity);
  for (const p of patch) {
    const t = (p.x - ax.cx) * ax.ux + (p.y - ax.cy) * ax.uy - ax.tMin;
    const s = -(p.x - ax.cx) * ax.uy + (p.y - ax.cy) * ax.ux;
    const k = Math.max(0, Math.min(K - 1, Math.floor((t / ax.spanT) * K)));
    if (s < lo[k]) lo[k] = s;
    if (s > hi[k]) hi[k] = s;
  }
  // One spine per pass, evenly spread across the sliver's width, alternating
  // direction so they chain without jumps — a miniature turned fill that hugs
  // the sliver's own curve.
  const all: Point[] = [];
  for (let j = 0; j < passes; j++) {
    const frac = (j + 0.5) / passes;
    const pass: Point[] = [];
    for (let k = 0; k < K; k++) {
      if (!isFinite(lo[k]) || !isFinite(hi[k])) continue;
      const t = ax.tMin + ((k + 0.5) / K) * ax.spanT;
      const s = lo[k] + (hi[k] - lo[k]) * frac;
      pass.push({ x: ax.cx + ax.ux * t - ax.uy * s, y: ax.cy + ax.uy * t + ax.ux * s });
    }
    if (pass.length < 2) continue;
    // No pitch ramp: a mend snakes tight turnarounds through junction wedges —
    // its stitch positions are load-bearing for the crossing gates, and a
    // 1-4mm mend has no visible curve entry to ease.
    const run = runningStitch(pass, Math.min(stitchLength, 1.8), false);
    if (j % 2 === 1) run.reverse();
    all.push(...run);
  }
  if (all.length < 2) return null;
  // Last-resort mends self-validate: accept only a mend that actually covers
  // its patch (a multi-lobed patch defeats the per-bucket midline — better
  // bare than a stray pass over already-covered ground).
  if (compactOk && satinCoverage([patch], [all], 0.3) < 0.7) return null;
  return all;
}

/**
 * One clean satin block down a small residual patch's principal axis, or null
 * when the patch is too big or the block doesn't actually cover it (then the
 * caller lays tatami as before). The axis comes from the ring's covariance —
 * junction wedges sit diagonally, so a bbox axis would miss the grain.
 */
function smallPatchSatinBlock(patch: Path, density: number, pullScale: number): Point[] | null {
  const b = pathsBounds([patch]);
  if (!b) return null;
  if (Math.max(b.maxX - b.minX, b.maxY - b.minY) > PATCH_BLOCK_MAX_MM) return null;
  let cx = 0, cy = 0;
  for (const p of patch) { cx += p.x; cy += p.y; }
  cx /= patch.length; cy /= patch.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of patch) {
    const dx = p.x - cx, dy = p.y - cy;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ux = Math.cos(theta), uy = Math.sin(theta);
  let tMin = Infinity, tMax = -Infinity;
  for (const p of patch) {
    const t = (p.x - cx) * ux + (p.y - cy) * uy;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  if (!(tMax - tMin > 0.4)) return null;
  // STRAIGHTNESS gate: a curved crescent (an S crown's bare tip) fills little
  // of its own principal-axis box, and a straight block across it sprays
  // throws over the counter and crosses itself. Only compact, box-filling
  // patches take the block; crescents fall through to quiet tatami rows.
  let sMin = Infinity, sMax = -Infinity;
  for (const q of patch) {
    const t = -(q.x - cx) * uy + (q.y - cy) * ux;
    if (t < sMin) sMin = t;
    if (t > sMax) sMax = t;
  }
  const boxArea = (tMax - tMin) * Math.max(0.01, sMax - sMin);
  if (Math.abs(polygonArea(patch)) < boxArea * 0.55) return null;
  // Inset the ends like the small-feature block so end throws stay inside.
  const inset = (tMax - tMin) * 0.18;
  const centerline: Point[] = [
    { x: cx + ux * (tMin + inset), y: cy + uy * (tMin + inset) },
    { x: cx + ux * (tMax - inset), y: cy + uy * (tMax - inset) },
  ];
  const cols = columnsFromCenterlines([patch], [centerline], { density, pullScale, cellMm: 0.15 });
  if (!cols.length) return null;
  const throws = cols.flatMap((c) => c.throws);
  // The block must actually cover the patch — a bent or forked leftover where
  // one straight block can't reach stays with tatami.
  if (satinCoverage([patch], [throws], 0.3) < 0.8) return null;
  return throws;
}

/** The object's authored satin centerlines whose mid-stroke point falls inside
 *  `region` (so each glyph's hand-authored strokes are matched to its own fill
 *  region). Uses the point at HALF the seed's arc length — not an endpoint, which
 *  for a 2-point stroke sits at a tip/junction and can read as outside the ink. */
function authoredForRegion(object: EmbObject, region: Path[]): Path[] {
  const all = object.satinCenterlines;
  if (!all || all.length === 0) return [];
  return all.filter((cl) => cl.length >= 2 && pointInRings(seedMidpoint(cl), region));
}

/** The point halfway along a polyline by arc length. */
function seedMidpoint(cl: Path): Point {
  let total = 0;
  for (let i = 1; i < cl.length; i++) total += distance(cl[i - 1], cl[i]);
  let half = total / 2;
  for (let i = 1; i < cl.length; i++) {
    const seg = distance(cl[i - 1], cl[i]);
    if (half <= seg) {
      const t = seg > 0 ? half / seg : 0;
      return { x: cl[i - 1].x + (cl[i].x - cl[i - 1].x) * t, y: cl[i - 1].y + (cl[i].y - cl[i - 1].y) * t };
    }
    half -= seg;
  }
  return cl[Math.floor(cl.length / 2)];
}

/**
 * A medial column thinner than this stitches as a single running line, not satin.
 * Kept low so genuinely fine strokes — script faces, serif hairlines, small text —
 * still get a COVERING satin column (crisp, filled) instead of a bare wireframe
 * line; only true hairlines run down the centerline. 0.7 keeps 4mm lettering
 * (≈0.55–0.65mm strokes) CONSISTENTLY on the centerline path — at 0.6 its
 * strokes straddled the threshold and mixed weak runs with bleeding satin.
 */
const RUNNING_COLUMN_MM = 0.75;
/** A lettering object sews ALL its strokes as satin when its median stroke is
 *  at least this wide (mm), and all as bean runs below — one decision per word
 *  (see textAllSatin). Equal to the line-art satin threshold: a 0.55mm stroke
 *  floored to RUNNING_COLUMN_MM reads as bold small type, not a blob. */
const TEXT_SATIN_MEDIAN_MIN_MM = 0.55;
/** Stitch length for hairline centerline runs: small-glyph curves need shorter
 *  steps than the general run default or the run cuts corners visibly. */
const HAIRLINE_RUN_STITCH_MM = 1.2;

/** Shortest line-art stroke (centerline mm) worth sewing — below this it's a
 *  medial spur/speck that just adds a trim. */
const LINE_ART_MIN_LEN_MM = 2.5;
/** Line-art strokes at/above this width (mm) sew as satin across the stroke (an
 *  outline band, a tire wall); thinner detail (a hairline, an antenna) is
 *  bean-retraced down its centerline instead — too narrow to satin, but a single
 *  pass reads weak. 0.7 (was 0.9): a traced cartoon's ink lines run 0.7–1.9mm
 *  and read as bold SOLID strokes — beaning the 0.7–0.9 band left a fifth of a
 *  cartoon's outline network under-covered. True hairlines still bean. */
const LINE_ART_SATIN_MIN_MM = 0.55;
/** Regularized line-art satin renders every stroke at least this wide (mm):
 *  cartoon ink at its measured 0.6mm reads wispy next to 1.8mm outlines, and
 *  any fill tucked under a stroke would peek past a satin narrower than the
 *  drawn ink. True hairlines (below the satin threshold) still bean. */
const LINE_ART_MIN_RENDER_MM = 0.8;
/** A thin line-art stroke is retraced forward/back/forward (bean / triple) so the
 *  hairline reads bold and dark instead of a single weak pass. */
const LINE_ART_BEAN_REPEATS = 3;

/** Strokes within this width ratio of a drawing's typical stroke are the
 *  SAME PEN and share one satin-vs-bean decision. */
const LINE_ART_SAME_PEN_RATIO = 1.8;

/**
 * Satin or bean per line-art stroke, decided per PEN, not per stroke: a
 * drawing's 3px lines measure ~0.35mm straight but ~0.6mm on a diagonal
 * (anti-aliasing), straddling LINE_ART_SATIN_MIN_MM — one diagonal of an X
 * sewed as a heavy satin bar beside a thin bean partner. Strokes within
 * LINE_ART_SAME_PEN_RATIO of the length-weighted median width take the
 * median's decision; a genuinely different weight (a 0.3mm whisker beside
 * 1.1mm outlines) keeps its own.
 */
function lineArtSatinDecisions(cols: SatinColumn[]): boolean[] {
  const own = cols.map((c) => c.widthMm >= LINE_ART_SATIN_MIN_MM);
  if (cols.length < 2) return own;
  const byWidth = cols.map((c) => ({ w: c.widthMm, len: polylineLength(c.centerline) })).sort((a, b) => a.w - b.w);
  const total = byWidth.reduce((s, x) => s + x.len, 0);
  let acc = 0;
  let median = byWidth[byWidth.length - 1].w;
  for (const x of byWidth) {
    acc += x.len;
    if (acc >= total / 2) {
      median = x.w;
      break;
    }
  }
  const penSatin = median >= LINE_ART_SATIN_MIN_MM;
  return cols.map((c, i) =>
    c.widthMm <= median * LINE_ART_SAME_PEN_RATIO && c.widthMm >= median / LINE_ART_SAME_PEN_RATIO ? penSatin : own[i],
  );
}

/** Arc length of a polyline (mm). */
function polylineLength(line: Point[]): number {
  let s = 0;
  for (let i = 1; i < line.length; i++) s += distance(line[i - 1], line[i]);
  return s;
}

/**
 * Min-stitch for SATIN runs. Satin is intentionally dense — its row spacing
 * (≈0.3–0.5 mm) is the gap between consecutive same-rail penetrations, below the
 * 0.5 mm general minimum, so thinning at 0.5 mm would shred a column into a sparse
 * zig-zag. But the floor must NOT go so low that the concave edge of a tight curve
 * packs thread (density compensation deliberately bunches the inner rail). At
 * 0.3 mm straight columns keep their full ~0.4 mm density while the sub-0.3 mm
 * inner-curve buildup that clogs the needle is merged away.
 */
const SATIN_MIN_STITCH = 0.3;

/**
 * Min-stitch for FILL TOP runs (tatami/turned/flow). A serpentine fill's
 * row-end connector is the same species as a satin rail step — one row spacing
 * long (0.30–0.45 mm at the density floor). Merging at the general 0.5 mm floor
 * swallowed the NEXT row's boundary penetration whenever the connector sat
 * under it, retracting row starts up to a full stitch inside the shape — the
 * serrated silhouette measured on the wave-2 corpus renders. Same value (and
 * the same needle-safety rationale) as {@link SATIN_MIN_STITCH}.
 */
const FILL_MIN_STITCH = 0.3;

/** Densest row spacing (mm) the engine will ever stitch — denser packs/jams. */
const MIN_SAFE_DENSITY = 0.3;

/** MACHINE-SAFETY geometry bound. An object whose coordinates are non-finite, or
 *  that spans more than this many mm on a side, is not a real design — it's
 *  corrupt/degenerate input (a bad import, a hand-edited project, an overflowed
 *  transform). Stepping across it would place hundreds of millions of stitches
 *  and hang/OOM the tab, and a NaN coordinate would leak a non-finite needle
 *  penetration into the design. Real designs live inside a hoop of at most a few
 *  hundred mm; this cap sits an order of magnitude beyond, so only pathological
 *  input trips it. Such an object generates no runs (skipped, not stitched). */
const MAX_OBJECT_SPAN_MM = 5000;

/** True only if every coordinate is finite and the geometry fits within a sane
 *  span — the precondition for stepping across it without hanging or leaking a
 *  non-finite stitch. A NaN point is invisible to a min/max bbox (all its
 *  comparisons are false), so every point is checked explicitly. */
function geometryIsSane(paths: Path[]): boolean {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let any = false;
  for (const path of paths) {
    for (const p of path) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
      any = true;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!any) return false;
  return maxX - minX <= MAX_OBJECT_SPAN_MM && maxY - minY <= MAX_OBJECT_SPAN_MM;
}

/** How far inside the boundary (mm) a broad fill's finishing edge run sits — far
 *  enough to bury the ragged tatami row-ends and any pull-comp overshoot, close
 *  enough that the fill still reads as filled all the way to its outline. */
const EDGE_RUN_INSET_MM = 0.4;
/** Stitch length (mm) for the edge run — short, so it hugs curves and corners. */
const EDGE_RUN_STITCH_MM = 2;

/** Signed area (shoelace) of a ring; sign encodes winding. */
function ringSignedArea(ring: Path): number {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += (ring[j].x + ring[i].x) * (ring[j].y - ring[i].y);
  }
  return s / 2;
}

/** Offset a closed ring INWARD (toward its interior) by `inset` mm — picks the
 *  offset direction that shrinks the area, so it works regardless of winding. */
function insetRingInward(ring: Path, inset: number): Path {
  const closed = distance(ring[0], ring[ring.length - 1]) < 1e-9 ? ring : [...ring, ring[0]];
  const a = offsetPolyline(closed, inset, true);
  const b = offsetPolyline(closed, -inset, true);
  return Math.abs(ringSignedArea(a)) <= Math.abs(ringSignedArea(b)) ? a : b;
}

/**
 * A finishing EDGE RUN for a broad fill: a clean running outline that traces each
 * boundary just inside the edge. Laid on TOP of the fill, it caps the slightly
 * ragged ends of tatami rows (and hides pull-comp overshoot) so the silhouette
 * reads crisp and rounded end-caps close — exactly the boundary pass a digitizer
 * walks around a fill by hand. Outer contours only (capping the visible edge);
 * holes are left to the fill's own clean scan boundary.
 */
function fillEdgeRuns(region: Path[], stitchLength: number): Point[][] {
  const out: Point[][] = [];
  for (const ring of region) {
    // Outer rings only — judged by NESTING, not winding: traced rings carry
    // no consistent orientation, and the winding test edge-ran a fox's two
    // eye HOLES (then hopped between them across the finished face) while
    // skipping the head's real silhouette.
    if (ring.length < 3 || !isOuterRing(ring, region)) continue;
    const inset = insetRingInward(ring, EDGE_RUN_INSET_MM);
    if (inset.length < 3) continue;
    out.push(runningStitch(inset, stitchLength));
  }
  return out;
}

/** A ring is OUTER when an even number of the region's other rings enclose it. */
function isOuterRing(ring: Path, region: Path[]): boolean {
  const probe = ring[0];
  let depth = 0;
  for (const other of region) {
    if (other === ring || other.length < 3) continue;
    if (insideEvenOdd(probe, [other])) depth++;
  }
  return depth % 2 === 0;
}

/** Remove SELF-LOOPS from a hairline run: where the path crosses itself within
 *  a short window (a skeleton hook at an S crown that survived tip-trimming),
 *  collapse the loop — the run continues from the crossing instead of sewing a
 *  visible jag. Windowed so two genuinely separate strokes of one letter that
 *  cross by design (a k, an x) are left alone. */
/** Intersection point of two crossing segments. */
function ix(a1: Point, a2: Point, b1: Point, b2: Point): Point {
  const d = (a2.x - a1.x) * (b2.y - b1.y) - (a2.y - a1.y) * (b2.x - b1.x);
  const t = d !== 0 ? ((b1.x - a1.x) * (b2.y - b1.y) - (b1.y - a1.y) * (b2.x - b1.x)) / d : 0.5;
  return { x: a1.x + (a2.x - a1.x) * t, y: a1.y + (a2.y - a1.y) * t };
}

/** Even-odd point-in-region. */
function insideEvenOdd(p: Point, rings: Path[]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
  }
  return inside;
}

function deloopRun(line: Point[], region?: Path[]): Point[] {
  // A splice joins out[j-1] straight to out[k], and that NEW chord can itself
  // cross segments laid before j-1 — the streaming pass never looks back at
  // it, so a collapsed scribble could leave a fresh crossing behind (a
  // cartoon's fill turnaround measured exactly this: 3 crossings surviving a
  // "de-looped" run that a second pass removed). Iterate to a fixpoint; two
  // passes settle every case seen, the bound is just a guard.
  let cur = line;
  for (let pass = 0; pass < 4; pass++) {
    const next = deloopOnce(cur, region);
    if (next.length === cur.length) return next;
    cur = next;
  }
  return cur;
}

function deloopOnce(line: Point[], region?: Path[]): Point[] {
  const out: Point[] = [];
  const crosses = (a1: Point, a2: Point, b1: Point, b2: Point): boolean => {
    const d = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    const e = 1e-9;
    const d1 = d(a1, a2, b1), d2 = d(a1, a2, b2), d3 = d(b1, b2, a1), d4 = d(b1, b2, a2);
    return ((d1 > e && d2 < -e) || (d1 < -e && d2 > e)) && ((d3 > e && d4 < -e) || (d3 < -e && d4 > e));
  };
  for (const pt of line) {
    out.push(pt);
    const k = out.length - 1;
    if (k < 3) continue;
    for (let j = Math.max(1, k - 10); j < k - 1; j++) {
      if (!crosses(out[j - 1], out[j], out[k - 1], out[k])) continue;
      // Near-pivot fan-mates (satin fans, shared-hole geometry) are deliberate:
      // segments meeting within a thread's width are not a loop.
      const dmin = Math.min(
        Math.hypot(out[j - 1].x - out[k - 1].x, out[j - 1].y - out[k - 1].y),
        Math.hypot(out[j - 1].x - out[k].x, out[j - 1].y - out[k].y),
        Math.hypot(out[j].x - out[k - 1].x, out[j].y - out[k - 1].y),
        Math.hypot(out[j].x - out[k].x, out[j].y - out[k].y),
      );
      if (dmin <= 0.25) continue;
      // Only collapse SHORT loops. Tip piles (the scribble this exists for)
      // are a few millimetres of thread; a LONG apparent loop is legitimate
      // geometry — a boustrophedon's boundary connector crossing its own rows
      // on a concave region. Splicing those ate a cartoon's entire pants fill
      // (hundreds of points) while "de-looping".
      let loopLen = 0;
      for (let q = j; q < k; q++) loopLen += Math.hypot(out[q + 1].x - out[q].x, out[q + 1].y - out[q].y);
      // Two families of genuine defects, two caps. A crossing whose
      // intersection lies OUTSIDE the region is a notch slash over bare
      // ground — collapse up to 12mm. A crossing INSIDE the fill is only a
      // defect when it's a tiny tip pile (≤4mm); longer inside "loops" are a
      // boundary connector legitimately crossing its own rows (or a mend's
      // rows) — splicing those ate a fill and then ate its mend.
      // No region info (satin emission, mend passes): keep the flat 12mm cap
      // that shipped green — tightening those sites to 4 let a script loop's
      // 5–12mm lead-in crossing survive to the fabric (corpus-script, team-arc).
      let maxLoop = 12;
      if (region) {
        const cx = ix(out[j - 1], out[j], out[k - 1], out[k]);
        maxLoop = insideEvenOdd(cx, region) ? 4 : 12;
      }
      if (loopLen > maxLoop) continue;
      out.splice(j, k - j); // collapse the loop between the crossing segments
      break;
    }
  }
  return out;
}

/** Retrace a running line `repeats` times (alternating direction) for a bean /
 *  triple stitch. The shared turnaround vertex is dropped each pass so no two
 *  consecutive penetrations coincide (they'd otherwise collapse). */
function beanPath(line: Point[], repeats: number): Point[] {
  if (line.length < 2) return line;
  let out = [...line];
  for (let i = 1; i < repeats; i++) {
    const pass = i % 2 === 1 ? [...line].reverse() : [...line];
    out = out.concat(pass.slice(1));
  }
  return out;
}

/** Narrowest measured column (mm) that widenThrows will widen — see there. */
const WIDEN_MIN_SOURCE_MM = 0.35;

/** Floor a satin column's rendered width at `minW` mm: each throw point is
 *  pushed away from its nearest centerline point. Applied to the THROWS only,
 *  so acceptance/coverage gates keep judging the measured geometry. */
function widenThrows(c: SatinColumn, minW: number): Point[] {
  // Only a real stroke is widened: a junction STUB measures near-zero width,
  // and scaling it by minW/width flung its throws millimetres past the glyph
  // (a 0.1mm stub → ×7.5). Below WIDEN_MIN_SOURCE_MM the column sews as-is.
  if (c.widthMm < WIDEN_MIN_SOURCE_MM || c.widthMm >= minW) return c.throws;
  const f = minW / c.widthMm - 1;
  return c.throws.map((q) => {
    let best = c.centerline[0];
    let bd = Infinity;
    for (let i = 1; i < c.centerline.length; i++) {
      const a = c.centerline[i - 1];
      const b2 = c.centerline[i];
      const dx = b2.x - a.x;
      const dy = b2.y - a.y;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((q.x - a.x) * dx + (q.y - a.y) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px2 = a.x + t * dx;
      const py2 = a.y + t * dy;
      const d = (q.x - px2) ** 2 + (q.y - py2) ** 2;
      if (d < bd) {
        bd = d;
        best = { x: px2, y: py2 };
      }
    }
    return { x: q.x + (q.x - best.x) * f, y: q.y + (q.y - best.y) * f };
  });
}

/**
 * The runs for a single object. Splitting a fill into its regions (and underlay
 * from top) here is what lets `generateDesign` jump between them. The `fabric`
 * profile bends density / pull-comp / underlay weight (docs/stitch-logic.md §8).
 */
export function generateObjectRuns(
  object: EmbObject,
  fabric: FabricProfile = fabricProfile(undefined),
  opts: { overSewn?: boolean } = {},
): StitchRun[] {
  // MACHINE-SAFETY gate: never step across non-finite or absurdly large
  // geometry. Doing so hangs/OOMs the tab (hundreds of millions of stitches) or
  // leaks a NaN needle penetration into the design. Corrupt/degenerate input is
  // dropped here rather than stitched.
  if (!geometryIsSane(object.paths)) return [];
  const p = resolveParams(object.type, object.params);
  // Professional size scaling, measured from a 9-size reference series of one
  // design (25→120mm): fill stitch length grows with the object's size and
  // saturates at the 4mm default — ~2.1mm at 25mm, ~2.9 at 50, ~3.9 at 80+ —
  // while ROW SPACING stays constant (the pros' apparent density thinning is
  // entirely the stitch length growing). A fixed 4mm at every size made small
  // designs read coarse. Only applies while the user hasn't set an explicit
  // fill stitch length; their value always wins.
  const fillStitchLength =
    object.params.fillStitchLength !== undefined
      ? p.fillStitchLength
      : adaptiveFillStitchLength(object.paths, p.fillStitchLength);
  // Hard machine-safety floor on row spacing: no matter what the user (or the
  // fabric multiplier) asks for, never pack rows tighter than this — denser than
  // ~0.3 mm just builds a ridge of thread that jams the needle. The validator
  // still WARNS on the requested density; this protects the actual stitch-out.
  const density = Math.max(MIN_SAFE_DENSITY, p.density * fabric.densityMul);
  const pullComp = p.pullComp * fabric.pullMul;
  // Push (lengthwise) distortion tracks fabric stretch like pull does.
  const pushComp = p.pushComp * fabric.pullMul;
  // Underlay heaviness: a per-object override wins over the fabric default.
  // Satin sewn ON TOP of earlier stitching gets one tier heavier: the ground
  // under it is a pile of thread, not fabric, and throws sink into it without
  // a firmer footing — the reference badge lays a dedicated scribble underlay
  // beneath every satin letter that sits on its long ring spokes.
  const baseWeight = p.underlayWeight === "auto" ? fabric.underlay : p.underlayWeight;
  const weight =
    opts.overSewn && baseWeight === "light"
      ? "standard"
      : opts.overSewn && baseWeight === "standard"
        ? "heavy"
        : baseWeight;
  // Explicit underlay TYPE: "auto" keeps the width/weight tiering; anything else
  // lays exactly the picked pass (see underlay.ts for the per-type mapping).
  const underlayType = p.underlayType;
  // Pile rides longer stitches above its loops; other fabrics keep the drawn
  // length. (The MIN floor in resample still protects against sub-mm stitches.)
  const stitchLength = p.stitchLength * fabric.stitchLenMul;
  const runs: StitchRun[] = [];

  if (object.type === "running") {
    // Raw (imported) stitches are emitted exactly as stored — no resampling, no
    // bean — so an imported design's penetrations are preserved verbatim.
    if (p.raw) {
      addRun(runs, (object.paths[0] ?? []).map((q) => ({ ...q })), false);
      return runs;
    }
    // Motif run: repeat a decorative motif along the line instead of a plain run.
    if (p.motifRun && p.motifRun !== "none") {
      const strokes = motifRunAlong(object.paths[0] ?? [], { motifId: p.motifRun, sizeMm: p.motifSizeMm });
      for (const stroke of strokes) addRun(runs, dropShortStitches(runningStitch(stroke, stitchLength, true), undefined, true), false);
      return runs;
    }
    const line = dropShortStitches(runningStitch(object.paths[0] ?? [], stitchLength, true), undefined, true);
    // Bean / triple stitch: retrace the line N times (forward/back/forward) for a
    // bold, durable outline. The repeats land in the same holes but are never
    // CONSECUTIVE (the turnarounds skip the shared vertex), so they survive the
    // coincident-collapse and read as a heavier line.
    addRun(runs, p.beanRepeats >= 3 ? beanPath(line, p.beanRepeats) : line, false);
    return runs;
  }

  if (object.type === "satin") {
    const [left, right] = object.paths;
    if (!left || !right) return runs;
    if (p.underlay) {
      for (const run of satinUnderlay(left, right, weight, underlayType)) {
        addRun(runs, dropShortStitches(run, SATIN_MIN_STITCH), true);
      }
    }
    // Width-driven AUTO pull compensation, matching the auto-digitize (medial)
    // path: wider columns gather the fabric more, so a hand-drawn/imported
    // column left on the default comp gets autoPullCompMm for its own measured
    // width instead of the flat default. An explicit user pullComp always wins.
    const satinPull =
      object.params.pullComp === undefined
        ? autoPullCompMm(railPairWidth(left, right), fabric.pullMul)
        : pullComp;
    let column = dropShortStitches(
      satinColumn(left, right, { density, pullComp: satinPull, push: pushComp }),
      SATIN_MIN_STITCH,
    );
    if (p.satinPattern && p.satinPattern !== "none") {
      // Pattern-within-satin: pin the throws down along a tiled motif so it
      // reads as relief in the column (same thread, same coverage).
      const b = pathsBounds([left, right]);
      if (b) {
        const curves = embossCurvesForBounds(b.minX, b.minY, b.maxX, b.maxY, p.satinPattern, p.motifSizeMm);
        column = embossThrows(column, curves);
      }
    }
    addRun(runs, column, false);
    return runs;
  }

  // Appliqué: stitch the OUTLINE as a placement run → STOP (operator lays the
  // appliqué fabric) → tackdown run → STOP (operator trims the excess) → satin
  // cover that finishes the raw edge. One object, the whole production sequence.
  if (p.applique) {
    // The cover column is APPLIQUE_COVER_MM wide — same width-driven auto comp
    // as any other satin unless the user pinned pullComp explicitly.
    const coverPull =
      object.params.pullComp === undefined
        ? autoPullCompMm(APPLIQUE_COVER_MM, fabric.pullMul)
        : pullComp;
    return appliqueRuns(object.paths, density, coverPull, stitchLength);
  }

  // fill — underlay then top, per connected region. Keeping each pass a separate
  // run lets the assembler jump between them. Strokes satin along their medial
  // axis (very thin ones run as a single line); broad areas use tatami; the
  // medial pass falls back to tatami where satin won't cover cleanly.
  const satin = p.fillStyle === "satin";
  const motifMode = p.fillStyle === "motif";
  const blendMode = p.fillStyle === "blend" && !!p.blendColorId;
  // Open decorative fills: the visible row texture IS the look (the commercial
  // reference animals are mostly this style), so no underlay beneath, no edge
  // run capping the row ends, and no residual mending of the deliberate gaps.
  const sketchStyle = p.fillStyle === "sketch" || p.fillStyle === "crosshatch";
  // Cross-stitch: a grid of X's, emitted on its own path below (no underlay,
  // edge run, mends or de-looping — every X crosses its own run on purpose).
  const crossMode = p.fillStyle === "cross";
  // LAYDOWN foundation (nap-flattening grid) — on by default for pile fabric,
  // forced on/off per object. The open decorative styles stay open.
  const wantLaydown =
    (p.laydown === "on" || (p.laydown === "auto" && fabric.laydown)) &&
    !motifMode &&
    !sketchStyle &&
    !crossMode &&
    !p.lineArt &&
    !p.sparkle;
  // WELD self-overlapping artwork first: connected-script lettering (and any
  // layered art) has rings that genuinely intersect, and the fill's even-odd
  // rule would punch phantom holes at every overlap — the stitch skeleton
  // then swirls around holes that don't exist in the art (a Pacifico phrase
  // sewed as scribble this way). Nonzero welding keeps overlapping solids
  // solid and opposite-winding counters open. Gated on actual ring
  // intersection so ordinary multi-ring objects are untouched.
  // TEXT OBJECTS ONLY: fonts guarantee nonzero winding semantics (outers one
  // direction, counters the other), so welding is safe and correct. Traced
  // artwork does NOT — its rings encode holes by containment, not winding,
  // and welding a cartoon's grazing outline network solidified the entire
  // figure into a black slab (the reported Smurf). Traced overlaps stay on
  // the even-odd path.
  const weldedPaths = object.text && ringsOverlap(object.paths)
    ? weldNonzero(object.paths, 0.12)
    : object.paths;
  const tracedRegions = splitFillRegions(weldedPaths, p.lineArt ? undefined : SHAPES_TOUCH_MM);
  // Sew the regions in travel-minimising order (auto-branching) rather than trace
  // order, so a scattered fill doesn't strand far regions and rack up jumps.
  const regionOrder = orderByTravel(tracedRegions.map(regionAnchor));
  const regions = regionOrder.map((i) => tracedRegions[i]);
  // ONE grain angle for the whole object so every tatami region flows the same
  // way — a word or multi-blob logo reads as a single piece, not a patchwork of
  // differently-angled letters (stitch-direction continuity). The user's Angle
  // field offsets it. A painted Direction (directionDeg) is an ABSOLUTE override:
  // the user has told us which way the stitches run, so skip the auto grain.
  // MULTI-ANGLE guides (Direction tool, Shift-drag): several [x,y,deg] anchors
  // whose angles the rows sweep between (Wilcom-style turning fill). Two or more
  // route to multiAngleFill below; exactly ONE degrades to a plain manual
  // direction at its angle. Precedence: angleGuides (≥2) > flowPath > directionDeg.
  const guideList = p.angleGuides && p.angleGuides.length > 0 ? p.angleGuides : null;
  const multiGuides = guideList && guideList.length >= 2 ? guideList : null;
  const singleGuideDeg = guideList && guideList.length === 1 ? guideList[0][2] : null;
  const manualDirection = p.directionDeg != null || singleGuideDeg != null;
  const tatamiAngle =
    singleGuideDeg != null
      ? singleGuideDeg
      : p.directionDeg != null
        ? p.directionDeg
        : autoFillAngleForRegions(regions, p.angle);
  // PER-REGION auto grain: the commercial reference designs angle each region
  // of a multi-part fill along its own flow (every fur lock its own direction)
  // instead of one shared grain. Only when the direction is fully automatic —
  // an explicit direction/guide always pins the whole object — and only for a
  // clearly elongated region (grainToFillAngle's elongation gate, via
  // autoFillAngle): a round region keeps the shared angle so a scattered set
  // of dots doesn't sew as a patchwork.
  const regionAutoAngle = (region: Path[]): number =>
    manualDirection || regions.length <= 1 ? tatamiAngle : autoFillAngle(region, p.angle);
  // A painted flow curve (normalized to the object's bbox) the rows follow. Map it
  // back to mm here so it rides the object's current position/size.
  const flowSpineMm: Point[] | null = (() => {
    if (!p.flowPath || p.flowPath.length < 2) return null;
    const b = pathsBounds(object.paths);
    if (!b) return null;
    const w = b.maxX - b.minX, h = b.maxY - b.minY;
    return p.flowPath.map(([nx, ny]) => ({ x: b.minX + nx * w, y: b.minY + ny * h }));
  })();
  // Multi-angle guides denormalized to mm — stored bbox-normalized (like flowPath)
  // so they ride the object's move/scale.
  const guidesMm: [number, number, number][] | null = (() => {
    if (!multiGuides) return null;
    const b = pathsBounds(object.paths);
    if (!b) return null;
    const w = b.maxX - b.minX, h = b.maxY - b.minY;
    return multiGuides.map(
      ([nx, ny, deg]) => [b.minX + nx * w, b.minY + ny * h, deg] as [number, number, number],
    );
  })();
  // AUTO fill style (user left the default): a NARROW region — a flag pole, a
  // stem, a border bar — also tries satin columns. Tatami on a 3 mm column lays
  // a handful of LENGTHWISE cords that read loose and bandy; a professional
  // digitizer always satins across a column that narrow. The acceptableSatin
  // gates (median stroke width, coverage) still decide; a region they reject
  // falls back to tatami exactly as before. An explicit fillStyle wins.
  const autoStyle = object.params.fillStyle === undefined;
  const columnsFor = (region: Path[]): SatinColumn[] =>
    // A ROUND region with a HOLE (a pupil and its highlight), or one too big to
  // cross with a single satin (a disc's medial skeleton collapses to a point
  // and its throws radiate as spokes), never satins:
    // the columns wrap radially around the hole and their ends meet in a
    // wedge — synthetic users found deformed eyes in 7 of 8 cartoons. It falls
    // through to flat rows, which leave the highlight a clean hole. Lettering
    // and line-art strokes (rings, counters) keep their satin.
    !object.text && !p.lineArt && isRoundBlob(region) && (region.length > 1 || roundSpanMm(region[0]) > ROUND_SATIN_MAX_MM)
      ? []
      : satin || (autoStyle && meanStrokeWidthMm(region) <= AUTO_SATIN_MAX_WIDTH_MM)
      ? acceptableSatin(
          region,
          density,
          fabric.pullMul,
          authoredForRegion(object, region),
          // Text gets the line-art REGULARIZED columns: constant width
          // around each stroke's median with stiffly-smoothed centerlines —
          // script faces bead-and-pinch without it.
          p.lineArt || !!object.text,
        )
      : [];
  // LETTERING CONSISTENCY: a word decides running-vs-satin ONCE, from the
  // median stroke width over all its letters. Per-stroke decisions straddle the
  // threshold at small sizes (Oswald at 4.6mm: 0.6mm bars, 0.8mm stems) and
  // sewed an E as thin runs beside a satin T. When the word is satin-weight,
  // every stroke is satin and the thin ones are widened to the satin floor —
  // the professional "embolden small type" move; a genuinely hairline word
  // stays a bean run throughout.
  const textColumns = object.text && !p.lineArt && !crossMode ? regions.map(columnsFor) : null;
  const textAllSatin = (() => {
    if (!textColumns) return null;
    const widths = textColumns.flat().map((c) => c.widthMm).sort((a, b) => a - b);
    if (widths.length === 0) return null;
    return widths[Math.floor(widths.length / 2)] >= TEXT_SATIN_MEDIAN_MIN_MM;
  })();
  regions.forEach((region, regionIdx) => {
    if (crossMode) {
      // Grid follows a painted Direction when there is one, else the Angle field
      // (0 = the classic square-on grid; cross-stitch is never auto-angled).
      const cells = crossStitchFill(region, {
        sizeMm: p.crossSizeMm,
        angle: singleGuideDeg ?? p.directionDeg ?? p.angle,
      });
      let crossCursor: Point | null = runs.length ? (runs[runs.length - 1].pts.at(-1) ?? null) : null;
      for (const run of orderByNearest(cells, crossCursor)) {
        // noBareTravel: the hop between rows/spans buries under the X's already
        // sewn or trims — never a loose float across a gap in the grid.
        addRun(runs, run, false, regionIdx, true);
        crossCursor = run[run.length - 1];
      }
      return;
    }
    const columns = textColumns ? textColumns[regionIdx] : columnsFor(region);
    const usingSatin = columns.length > 0;
    const firstRun = runs.length;
    const contour = !usingSatin && p.fillStyle === "contour";
    const travelMax = usingSatin ? 8 : 6;
    // Satin and contour rows are dense like satin; tatami's floor must clear its
    // own row-end connectors (one row spacing) so boundary penetrations survive.
    const minStitch = usingSatin || contour ? SATIN_MIN_STITCH : FILL_MIN_STITCH;
    // Tatami flows along the region's grain (its own for an elongated region of
    // a multi-part object, the object's shared one otherwise). Underlay follows
    // the same angle.
    const fillAngle = usingSatin ? p.angle : regionAutoAngle(region);

    let cursor: Point | null = null;
    if (wantLaydown && regionAreaMm2(region) >= LAYDOWN_MIN_AREA_MM2) {
      // Sewn FIRST, under everything (even the regular underlay): its job is to
      // press the loops flat before anything else lands on them.
      for (const run of orderByNearest(laydownRuns(region, fillAngle), cursor)) {
        for (const sub of splitLongTravels(run, travelMax)) {
          const u = dropShortStitches(sub);
          addRun(runs, u, true, regionIdx, true);
          if (u.length) cursor = u[u.length - 1];
        }
      }
    }
    if (p.underlay && !motifMode && !sketchStyle) {
      // Satin: tiered underlay per column (center / edge-walk / zig-zag by width).
      // Tatami: inset edge run + perpendicular pass(es). (Motif fills are open and
      // decorative — no underlay.)
      // Line-art hairlines render as bean retraces (their own reinforcement) —
      // only columns wide enough to satin get the tiered underlay beneath them.
      const ulColumns = p.lineArt
        ? columns.filter((c) => c.widthMm >= LINE_ART_SATIN_MIN_MM)
        : columns;
      // Line-art underlay is DEFERRED: it emits below, interleaved per network
      // component (underlay → mends → satin for each island in turn), so a
      // detached piece is entered once and finished — three separate global
      // passes each re-visited every island and paid a trim per visit.
      if (usingSatin && p.lineArt) {
        /* handled in the line-art emission block below */
      } else {
      const ulRuns = usingSatin
        ? ulColumns.flatMap((c) => columnUnderlay(c.centerline, c.widthMm, weight, underlayType))
        : contour && underlayType === "auto"
          ? // A contour fill follows the shape's curve, so its underlay should too —
            // sparse echo loops that hug the band instead of a parallel pass that
            // would bridge (and trim across) the hole of a ring. An explicit
            // underlay type is the digitizer overruling that, so it falls through.
            contourFill(region, { density: Math.max(1.6, density * 3.5) })
          : fillUnderlayRuns(region, fillAngle, weight, underlayType);
      // One underlay run per stroke: start with the stroke nearest the letter
      // before. (Tiered underlay keeps its order: each tier needs the last.)
      const ulOrdered =
        (object.text && usingSatin && ulRuns.length === ulColumns.length
          ? orderStrokes(ulRuns, runs.at(-1)?.pts.at(-1) ?? null, region)
          : null) ?? ulRuns;
      for (const run of ulOrdered) {
        for (const sub of splitLongTravels(run, travelMax)) {
          const u = dropShortStitches(sub);
          addRun(runs, u, true, regionIdx, usingSatin);
          if (u.length) cursor = u[u.length - 1];
        }
      }
      }
    }

    // Multi-blend (two-thread ombré): lay the tatami grid as two colour layers
    // that fade A→B across the shape, sewn as separate colours (one thread change).
    if (blendMode) {
      const { a, b } = multiBlendFill(region, {
        density,
        angle: fillAngle,
        stitchLength: fillStitchLength,
        pullCompMm: pullComp,
      });
      for (const [path, colId] of [
        [a, object.colorId] as const,
        [b, p.blendColorId!] as const,
      ]) {
        for (const sub of orderByNearest(splitLongTravels(path, travelMax), cursor)) {
          const r = dropShortStitches(sub);
          addRun(runs, r, false, regionIdx, false, colId);
          if (r.length) cursor = r[r.length - 1];
        }
      }
      return; // this region is fully sewn as two colour layers
    }

    // Top layer. Satin: hairline columns become a single running line, the rest
    // satin. Contour: rings that echo the outline. Otherwise a tatami fill (also
    // the fallback when contour can't seat a ring in a too-thin shape).
    let tops: Point[][];
    // Tatami pieces from the concavity-aware boustrophedon are pre-ordered and
    // already connected INSIDE the region, so any move between them that the
    // assembler would have to add is exposed-only → must trim, never slash. We
    // flag those runs noBareTravel so the assembler trims an exposed gap instead
    // of drawing a stray thread across open fabric.
    let tatamiNoBareTravel = false;
    // Contour loops are sewn in a deliberate outer→inner spiral; preserving that
    // order (not re-sorting) keeps each ring one density-step from the next so they
    // connect with a hidden travel instead of a trimmed hop across the band.
    let contourSpiral = false;
    // True when a line-art object is rendered as regularized stroke satin. It sews
    // through the general ordered path below, not the satin emission path, and gets
    // no residual tatami fill (crossing columns cover the junctions).
    let lineArtFill = false;
    // Line-art keeps each rendered stroke paired with its medial centerline so
    // the network router below can walk the skeleton between strokes.
    let lineArtPieces: InkPiece[] | null = null;
    if (usingSatin) {
      // Line-art: drop medial-axis SPURS (tiny centerline stubs off a blobby
      // region) — they sew as 1-stitch specks that only add trims and clutter.
      const keep = p.lineArt
        ? columns.filter((c) => polylineLength(c.centerline) >= LINE_ART_MIN_LEN_MM)
        : columns;
      if (p.lineArt) {
        // Auto-traced line-art — a cartoon's bold black linework (the silhouette
        // outline, the tire rings, the ladder, window frames) — sews as SATIN
        // ACROSS each stroke, exactly how a hand digitizer renders bold pen lines:
        // radial throws around a tire wall, clean zig-zag across a rail. The
        // columns come in REGULARIZED (constant width around each stroke's median,
        // stiffly smoothed centerlines — see medialColumns' regularize option), so
        // the trace's bead-and-pinch noise never reaches the satin edge. Hairline
        // detail below satin width is bean-retraced down its centerline instead —
        // too narrow to satin, but a single pass reads weak.
        // Width FLOOR at render time only: thin detail strokes sew at least
        // LINE_ART_MIN_RENDER_MM wide so the linework reads as one bold hand
        // (and the fill tucked beneath a stroke can't peek past its satin).
        // Applied to the THROWS, not the medial rails — the acceptance,
        // redundancy and coverage gates keep judging the measured geometry
        // (flooring the rails there dropped whole branches: cov 0.99 -> 0.92).
        const widen = (c: SatinColumn): Point[] => widenThrows(c, LINE_ART_MIN_RENDER_MM);
        const satinStroke = lineArtSatinDecisions(keep);
        tops = keep.map((c, i) =>
          p.sparkle
            ? // SPARKLE: one sparse pass down the centerline, always — the fur
              // mode's highlight streaks are light single strokes glinting over
              // the coat, never a bean retrace or a solid satin bar.
              runningStitch(c.centerline, stitchLength, true)
            : !satinStroke[i]
              ? beanPath(runningStitch(c.centerline, stitchLength, true), LINE_ART_BEAN_REPEATS)
              : widen(c),
        );
        tatamiNoBareTravel = true; // a fill: order for shortest travel, never slash a bare gap
        lineArtFill = true;
        lineArtPieces = keep.map((c, i) => ({ top: tops[i], centerline: c.centerline, widthMm: c.widthMm, satin: satinStroke[i] }));
      } else {
        const runMax = RUNNING_COLUMN_MM;
        // Hairlines sew as a BEAN retrace (forward/back/forward), not a single
        // pass: this is how small lettering is digitized professionally — a
        // 4mm glyph's 0.55mm stroke is one thread wide, and satin would bleed
        // past the letterform while a single run reads weak and broken.
        tops = keep.map((c) =>
          textAllSatin === true
            ? widenThrows(c, runMax)
            : textAllSatin === false || c.widthMm < runMax
            ? beanPath(
                deloopRun(runningStitch(c.centerline, Math.min(stitchLength, HAIRLINE_RUN_STITCH_MM), true)),
                LINE_ART_BEAN_REPEATS,
              )
            : c.throws,
        );
      }
    } else if (contour) {
      const echo = contourFill(region, { density });
      tops = echo.length
        ? echo
        : tatamiConcaveRuns(region, { density, angle: fillAngle, stitchLength: fillStitchLength, pullCompMm: pullComp });
      if (echo.length) contourSpiral = true;
      else tatamiNoBareTravel = true;
    } else if (p.fillStyle === "field") {
      // Guidance-field fill: rows follow a solved harmonic direction field that
      // sweeps the form cap-to-cap (generalises turning/flow). Falls back to the
      // concavity-aware tatami when the shape can't seat a clean field.
      const fopts = { density, angle: fillAngle, stitchLength: fillStitchLength, pullCompMm: pullComp };
      tops = guidanceFieldFill(region, fopts) ?? tatamiConcaveRuns(region, fopts);
      tatamiNoBareTravel = true;
    } else if (sketchStyle) {
      // SKETCH / CROSSHATCH — the professional "light fill". Single-angle open
      // rows whose regular texture reads as drawn pencil strokes (the reference
      // Poodle and Rat bodies), optionally crossed by a second pass ~60° off
      // (the Fox's layered shading). Wider spacing is the point: fix.ts allows
      // these styles up to 1.5mm/row where solids clamp at 0.5. No underlay,
      // no edge run, no mends — the openness is deliberate, not a defect.
      const fopts = { density, angle: fillAngle, stitchLength: fillStitchLength, pullCompMm: pullComp };
      tops = tatamiConcaveRuns(region, fopts);
      if (p.fillStyle === "crosshatch") {
        tops = tops.concat(tatamiConcaveRuns(region, { ...fopts, angle: fillAngle + 60 }));
      }
      tatamiNoBareTravel = true;
    } else if (motifMode) {
      // Motif fill: tile a decorative motif across the region (no underlay).
      tops = motifFill(region, { motifId: p.motif, sizeMm: p.motifSizeMm, angle: tatamiAngle });
    } else if (p.fillStyle === "gradient" || (p.carve && p.carve !== "none")) {
      // Gradient/ombré ramps row spacing across the shape, and carve skips
      // penetrations along a relief groove — both read across the WHOLE shape, so
      // they use the single-serpentine tatami rather than per-cell decomposition.
      const gradient = p.fillStyle === "gradient" ? GRADIENT_FILL_MUL : undefined;
      let top = tatamiFill(region, { density, angle: fillAngle, stitchLength: fillStitchLength, pullCompMm: pullComp, gradient });
      if (p.carve && p.carve !== "none") {
        const curves = motifFill(region, { motifId: p.carve, sizeMm: p.motifSizeMm, angle: tatamiAngle });
        top = carvePoints(top, curves, CARVE_GROOVE_MM);
      }
      tops = [top];
    } else {
      // Plain broad fill. A curved, elongated shape gets a TURNING fill whose rows
      // follow the form (banner, leaf, crescent); everything else uses the
      // concavity-aware tatami. turningFill returns null when it isn't a good fit.
      // Only an ISOLATED shape turns, though: across a multi-region object — a word
      // of letters, a scattered mark — a per-letter turning direction reads as a
      // patchwork (and can fan an odd diagonal across a letter), so those fill with
      // the object's one shared tatami grain instead.
      const fillOpts = { density, angle: fillAngle, stitchLength: fillStitchLength, pullCompMm: pullComp };
      // Precedence: MULTI-ANGLE GUIDES win (the digitizer pinned explicit per-spot
      // angles the rows sweep between); else a painted FLOW CURVE (the user drew
      // the grain); else a painted straight Direction (handled via the angle, so
      // skip turning/flow); else the AUTO flows — a clean single-spine band turns
      // (turningFill), a branchy/organic shape flows along its limbs (flowFill);
      // else concavity-aware tatami. Every path declines (→ null) and
      // self-validates to never slash.
      const multiAngle = guidesMm ? multiAngleFill(region, { ...fillOpts, guides: guidesMm }) : null;
      const userFlow = !multiAngle && flowSpineMm ? flowAlong(region, flowSpineMm, fillOpts) : null;
      // AUTO turning/flow is for BAND-LIKE shapes (a crescent, a leaf, a
      // banner): thin nearly everywhere, so rows that follow the form read as
      // intentional. A broad solid (a plain ellipse — especially one that just
      // went hole-free via feature stacking) must NOT turn: its curved sweeps
      // read as a swirl, where flat one-grain tatami reads as a clean solid
      // the way every professional reference fills it. Judged by INSCRIBED
      // thickness (isBroadlyThick), which a boundary notch can't fool the way
      // it inflates perimeter-based mean width.
      // FUR fills opt every region of a multi-region object into the turning
      // path: each elongated lock follows its own flow — the "patchwork" the
      // single-region rule exists to prevent is exactly the fur look (the
      // commercial reference angles every lock separately). All the safety
      // gates below (bandLike, self-validation, MIN_TURNED_COVERAGE, tip
      // patching) still judge each region on its own. Fur uses a TIGHTER band
      // bar: on a broad wavy lock the spine curls and turned rows fan into
      // radial wedges (measured on the fur fixture) — and the commercial
      // reference sews broad locks as straight per-lock grain anyway, so only
      // genuinely narrow locks turn and the rest take per-region-angled tatami.
      const furStyle = p.fillStyle === "fur";
      const bandLike = !isBroadlyThick(region, furStyle ? 4 : BAND_MAX_HALF_WIDTH_MM);
      const autoSingle =
        !manualDirection && !flowSpineMm && !guidesMm && (regions.length === 1 || furStyle) && bandLike;
      // MEDIUM fur lock: too broad for the tight fur band bar, still band-scale
      // (≤ the general 8mm half-width). furFlowFill gives it gently-curved rows
      // along its own spine — with its own curl ceiling and break budget so the
      // wave-1 radial-wedge fans cannot return; anything it declines keeps the
      // straight per-region grain.
      const furMedium =
        furStyle &&
        !bandLike &&
        !manualDirection &&
        !flowSpineMm &&
        !guidesMm &&
        !isBroadlyThick(region, BAND_MAX_HALF_WIDTH_MM);
      // A clean single-spine band (banner, leaf, crescent) turns. The guidance FIELD
      // is the promoted default there — it sweeps the form cap-to-cap and beats the
      // spine-march on coverage + long-stitch count (bench: crescent-field) — with
      // turningFill kept as the fallback when the field declines (it self-validates
      // coverage). A branchy/organic shape still flows along its limbs (flowFill).
      const autoTurn = autoSingle ? turningFill(region, fillOpts) : null;
      // When BOTH the guidance field and the spine-march accept the shape, the
      // winner is decided by MEASURED coverage, not fixed precedence. The field
      // wins ties (fewer long stitches — bench: crescent-field), but on a band
      // with a hard bend (an arch) its harmonic sweep can develop a saddle and
      // leave the crown sparse (this crest's arch: field 0.85 vs turning 1.00)
      // — the turned rows must win there or the crown sews as a patched web.
      let turned = multiAngle ?? userFlow ?? null;
      if (!turned && autoTurn) {
        // FUR skips the harmonic field: on a blobby wavy lock the field can
        // develop a VORTEX (rows swirling 360° around an interior point,
        // leaving radial bare wedges the halo-credited coverage gate misses —
        // measured around the fixture's eye). Spine-marched turning can't
        // swirl; fur locks keep it exclusively.
        const field = furStyle ? null : guidanceFieldFill(region, fillOpts);
        if (field) {
          const covField = satinCoverage(region, field);
          const covTurn = satinCoverage(region, autoTurn);
          turned = covField >= covTurn - 0.02 ? field : autoTurn;
        } else {
          turned = autoTurn;
        }
      } else if (!turned && autoSingle) {
        turned = flowFill(region, fillOpts);
      } else if (!turned && furMedium) {
        turned = furFlowFill(region, fillOpts);
      }
      // HARD coverage gate on every fancy fill: a turned/field/flow output that
      // leaves real bare area (a pathological ring — e.g. one deformed by the
      // color-underlap pass — can fool a fill's own self-validation) falls back
      // to the concavity-aware tatami, which always covers.
      if (turned && satinCoverage(region, turned) < MIN_TURNED_COVERAGE) turned = null;
      // That gate forgives a gap as wide as a thread; rows fanning round a
      // corner open exactly such gaps, wedge after wedge. A direction WE chose
      // must cover like flat rows do (one the user drew is theirs to keep).
      if (turned && !multiAngle && !userFlow && !furStyle && !furMedium && sparseShare(region, turned) > MAX_SPARSE_SHARE) turned = null;
      tops = turned ?? tatamiConcaveRuns(region, fillOpts);
      // A turned/field/flow fill can leave a POINTED TIP bare: where the shape
      // narrows below the row spacing (a pennant's point, a leaf's tip), the last
      // row stops short and the extreme tip never gets thread. Patch what the
      // rows missed — the same residual-patch guarantee satin fills already have.
      if (turned) {
        // Lower area floor than satin's junction patching: a bare TIP is small
        // (a couple of mm²) but sits at the shape's most visible feature. Same
        // mend ladder as satin patches: a thin sliver takes quiet spine runs, a
        // compact wedge takes one block — tatami rows across a tip at the
        // object grain read as a web fighting the turned rows around them.
        for (const patchRings of residualPatches(region, turned, 0.2, TIP_PATCH_MIN_MM2)) {
          // A holed patch (a band the satin missed) fills as a region; the
          // single-ring mend shapes only take hole-free patches.
          const patch = patchRings.length === 1 ? patchRings[0] : null;
          tops.push(
            (patch && sliverMendRun(patch, stitchLength)) ??
              (patch && smallPatchSatinBlock(patch, density, fabric.pullMul)) ??
              tatamiFill(patchRings, fillOpts),
          );
        }
      }
      tatamiNoBareTravel = true;
    }

    // Sew the fill's pieces nearest-neighbor from where the underlay left off,
    // for the shortest travel between them (pure reordering; geometry unchanged).
    // Satin orders whole columns (so each column's zig-zag stays one continuous
    // throw sequence) then splits. Tatami/contour split the fill path into
    // machine-safe pieces FIRST, then order those — so a concave shape's spans
    // connect with short travels instead of leaping (and trimming) across it.
    if (usingSatin && lineArtFill && lineArtPieces) {
      // LINE-ART EMISSION — per network component, in the professional order:
      // enter an island once, sew its underlay, its junction mends, then its
      // satin, and leave. (Three global passes each re-visited every island
      // and paid a trim per visit — the reference cartoon spent 18 ink trims
      // on island revisits alone; per-component it sews with a handful.)
      // Within a component every pass rides the skeleton: the router emits
      // running connectors down the centerlines, which the stroke satin sewn
      // over those same centerlines buries. Mends use the QUIET chain only:
      // every stroke crossing leaves a small junction wedge (a cartoon's
      // linework measured 31 such 2–4mm² pinholes) and skipping mends reads
      // as perforations at every joint; tatami stays excluded so nothing
      // fights the linework grain.
      const tracks = lineArtPieces.map((pc) => pc.centerline);
      const { labels, assign } = partitionInkComponents(tracks);

      const ulByComp = new Map<number, InkPiece[]>();
      const mendByComp = new Map<number, InkPiece[]>();
      const topByComp = new Map<number, InkPiece[]>();
      const push = (m: Map<number, InkPiece[]>, k: number, v: InkPiece) => {
        let arr = m.get(k);
        if (!arr) m.set(k, (arr = []));
        arr.push(v);
      };
      lineArtPieces.forEach((pc, i) => {
        push(topByComp, labels[i], { ...pc, top: deloopRun(pc.top, region) });
        if (p.underlay && !motifMode && !p.sparkle && pc.satin) {
          for (const run of columnUnderlay(pc.centerline, pc.widthMm!, weight, underlayType)) {
            push(ulByComp, labels[i], { top: run, centerline: pc.centerline });
          }
        }
      });
      for (const patchRings of residualPatches(region, tops, 0.2, TIP_PATCH_MIN_MM2)) {
        // A holed patch (a band the satin missed) fills as a region; the
        // single-ring mend shapes only take hole-free patches.
        const patch = patchRings.length === 1 ? patchRings[0] : null;
        // A LARGE residual is a locally-thick chunk the medial satin declined
        // (a fat tail, a solid ear left in the stroke network by the trace's
        // blob split). Leaving ~90mm² of declared ink bare is strictly worse
        // than filling it: sew it as plain tatami in the same thread — exactly
        // what the trace's "Ink solids" object would have done. NEVER for
        // sparkle: its bare margin around each single pass is the point.
        if (p.sparkle) break;
        const bigPatch = patchNetArea(patchRings) > 8;
        const fill = bigPatch
          ? (tatamiFill(patchRings, { density, angle: p.angle, stitchLength: fillStitchLength }) ??
            (patch && sliverMendRun(patch, stitchLength, true)))
          : ((patch && sliverMendRun(patch, stitchLength)) ??
            (patch && smallPatchSatinBlock(patch, density, fabric.pullMul)) ??
            (patch && sliverMendRun(patch, stitchLength, true)) ??
            (patch ? null : tatamiFill(patchRings, { density, angle: p.angle, stitchLength: fillStitchLength })));
        if (!fill) continue;
        for (const sub of splitLongTravels(deloopRun(fill), travelMax)) {
          const r = dropShortStitches(sub);
          if (r.length >= 2) push(mendByComp, assign(r[r.length >> 1]), { top: r, centerline: r });
        }
      }

      // Components in a greedy proximity chain from the cursor; the hop INTO
      // each island is the one place the assembler still trims.
      const compIds = [...new Set([...topByComp.keys(), ...mendByComp.keys()])];
      const compEntry = (comp: number): Point[] =>
        (topByComp.get(comp) ?? mendByComp.get(comp) ?? []).flatMap((pc) => [
          pc.top[0],
          pc.top[pc.top.length - 1],
        ]);
      const done = new Set<number>();
      while (done.size < compIds.length) {
        let comp = -2;
        let best = Infinity;
        for (const c of compIds) {
          if (done.has(c)) continue;
          const d = cursor
            ? Math.min(...compEntry(c).map((q) => Math.hypot(q.x - cursor!.x, q.y - cursor!.y)))
            : 0;
          if (d < best) {
            best = d;
            comp = c;
          }
        }
        done.add(comp);
        const compTracks = tracks.filter((_, i) => labels[i] === comp);
        // Distinct serial salts per routing phase: all three phases walk the
        // same skeleton chains, and un-salted serials made their connectors
        // re-punch identical holes (see inkroute's connectorWalk).
        for (const run of routeInkPieces(ulByComp.get(comp) ?? [], cursor, TRAVEL_STITCH, compTracks, 0)) {
          for (const sub of splitLongTravels(run, travelMax)) {
            const u = dropShortStitches(sub);
            addRun(runs, u, true, regionIdx, true);
            if (u.length) cursor = u[u.length - 1];
          }
        }
        for (const r of routeInkPieces(mendByComp.get(comp) ?? [], cursor, TRAVEL_STITCH, compTracks, 1)) {
          addRun(runs, r, false, regionIdx, true);
          if (r.length) cursor = r[r.length - 1];
        }
        for (const run of routeInkPieces(topByComp.get(comp) ?? [], cursor, TRAVEL_STITCH, compTracks, 2)) {
          for (const sub of splitLongTravels(run, travelMax)) {
            const r = dropShortStitches(sub, minStitch);
            addRun(runs, r, false, regionIdx, true);
            if (r.length) cursor = r[r.length - 1];
          }
        }
      }
    }
    if (usingSatin && !lineArtFill) {
      // A true satin fill tatami-fills any interior the satin left bare — the small
      // patches at stroke crossings and 3-way junctions where columns are trimmed
      // back so they don't fan. Without this a self-crossing script loop (the 'l' in
      // "hello") shows a hole. Laid first so the satin sits on top at the seams.
      // (Line-art renders as regularized stroke satin via lineArtFill and skips this path.)
      // Same low floor as the turned path's tip patching: on a 4mm glyph a
      // 0.6mm² bare arm-end is 4% of the letter — far past visible — yet the
      // old 2.2mm² default (tuned for big fills) ignored it. True inter-row
      // specks stay below 0.5mm² after the residual dilate+simplify.
      // 0.2mm cells: the coarser 0.3 grid's one-cell halo forgave ~0.45mm
      // around every stitch and literally could not see a 1.3mm-wide bare
      // arm-end that a finer sweep (and the eye) catches.
      // Measure against the geometry that will actually SEW (exactly like the
      // tatami branch below): emission de-loops and drops sub-minimum
      // penetrations, and each pass can shave a piece the mend must cover —
      // measured raw, a shaved fan left a 2.6mm² bare patch unmended.
      const preSatin = tops.flatMap((run) =>
        splitLongTravels(run, travelMax).map((sub) => deloopRun(dropShortStitches(sub, minStitch))),
      );
      for (const patchRings of residualPatches(region, preSatin, 0.2, TIP_PATCH_MIN_MM2)) {
        // A holed patch (a band the satin missed) fills as a region; the
        // single-ring mend shapes only take hole-free patches.
        const patch = patchRings.length === 1 ? patchRings[0] : null;
        // A thin SLIVER (a curve apex's crescent, an edge-hugging trail) mends
        // with quiet running passes along its own spine — a block or tatami
        // across it sprays visible stitches against the column grain. A SMALL
        // compact patch — the junction core of a Y, a stroke-crossing wedge —
        // sews as ONE satin block down its principal axis. Bigger leftovers
        // keep the tatami: a block across a broad or lanky patch would throw
        // long.
        const fill =
          (patch && sliverMendRun(patch, stitchLength)) ??
          (patch && smallPatchSatinBlock(patch, density, fabric.pullMul)) ??
          tatamiFill(patchRings, {
            density,
            angle: fillAngle,
            stitchLength: fillStitchLength,
            pullCompMm: pullComp,
          });
        // Mends are tiny; a lead-in that hooks across the patch's own contour
        // sews a visible X on an otherwise-clean glyph. De-loop each pass.
        const clean = deloopRun(fill);
        for (const sub of orderByNearest(splitLongTravels(clean, travelMax), cursor)) {
          // Post-drop de-loop, same as the tatami path: dropping sub-minimum
          // stitches fuses segments into chords that can newly cross.
          const r = deloopRun(dropShortStitches(sub));
          addRun(runs, r, false, regionIdx, true);
          if (r.length) cursor = r[r.length - 1];
        }
      }
      // Both satin and line-art forbid a BARE travel: a stitched move across the
      // open gap between two branches would show as a thread slash (and for the
      // top-layer line-art it's never really hidden). Continuity instead comes from
      // chaining nearby centerlines into one pass; anything left trims (invisible).
      for (const run of orderStrokes(tops, cursor, region, object.text ? regions[regionIdx + 1] : undefined) ?? orderByNearest(tops, cursor)) {
        for (const sub of splitLongTravels(run, travelMax)) {
          // Post-drop de-loop here too: merging sub-minimum penetrations can
          // fuse two clean throws into a crossing chord. On accepted satin
          // geometry (anti-fold guaranteed, pivot fans within the exemption)
          // this is a no-op.
          const r = deloopRun(dropShortStitches(sub, minStitch));
          addRun(runs, r, false, regionIdx, true);
          if (r.length) cursor = r[r.length - 1];
        }
      }
      for (const r of runs.slice(firstRun)) r.ink = region;
    } else {
      // The tatami path needs the same residual safety net as satin/turned:
      // de-looping a sharp taper's row pile (below) leaves a small bare tip —
      // a heart's point measured 3.8mm² — and plain tatami had no mend pass
      // at all. Mends join `tops` and order with the fill. CARVE is excluded on
      // purpose: its relief grooves are penetration-free BY DESIGN, and the
      // emission-exact residual sees exactly those grooves as bare — a mend
      // would sew the artwork shut (and did: +1900 stitches on a carved square).
      const carving = !!p.carve && p.carve !== "none";
      if (!lineArtFill && !motifMode && !blendMode && !contour && !carving && !sketchStyle) {
        // Measure the residual against the geometry that will actually SEW:
        // the emission below de-loops, drops short stitches, then de-loops
        // again, and each pass can shave a tip the mend must cover.
        const preTops = tops.flatMap((run) =>
          splitLongTravels(deloopRun(run, region), travelMax).map((sub) =>
            deloopRun(dropShortStitches(sub, minStitch), region),
          ),
        );
        for (const patchRings of residualPatches(region, preTops, 0.2, TIP_PATCH_MIN_MM2)) {
          // A holed patch (a band the satin missed) fills as a region; the
          // single-ring mend shapes only take hole-free patches.
          const patch = patchRings.length === 1 ? patchRings[0] : null;
          tops.push(
            (patch && sliverMendRun(patch, stitchLength)) ??
              (patch && smallPatchSatinBlock(patch, density, fabric.pullMul)) ??
              tatamiFill(patchRings, {
                density,
                angle: fillAngle,
                stitchLength: fillStitchLength,
                pullCompMm: pullComp,
              }),
          );
        }
      }
      // De-loop every fill pass first: at a sharp taper (a triangle apex, an
      // arch tip) the last rows are shorter than a stitch and pile into a
      // crossing scribble — collapsing the loops sews the tip as a clean
      // shortening path instead. Fan-tolerant, so line-art satin is untouched.
      // Line-art already emitted per network component above (underlay, mends
      // and satin routed over the skeleton together) — nothing goes through
      // the generic ordering.
      const ordered = lineArtFill
        ? []
        : (() => {
            const subRuns = tops.flatMap((run) => splitLongTravels(deloopRun(run, region), travelMax));
            // Contour keeps its spiral order; everything else is re-sorted for
            // the shortest travel between pieces.
            return contourSpiral ? subRuns : orderByNearest(subRuns, cursor);
          })();
      // Finishing edge runs (see below) join the fill pieces in ONE sequence so
      // the hops between them can be hidden: an edge loop around a hole (a
      // cartoon eye) sewn after ALL the rows left the hop to the next loop
      // lying across the finished fill. Each loop must follow the pieces it
      // caps; within that, orderHidingTravelIdx sews it while the ground beyond
      // is still open, so the onward hop is buried by the rows still to come.
      const edgeRaw =
        lineArtFill || sketchStyle || contourSpiral ? [] : orderByNearest(fillEdgeRuns(region, EDGE_RUN_STITCH_MM), null);
      const nFill = ordered.length;
      const sequence: { pts: Point[]; edge: boolean }[] = (() => {
        const all = [...ordered, ...edgeRaw];
        if (lineArtFill || contourSpiral || edgeRaw.length === 0 || all.length > HIDE_ORDER_MAX_RUNS) {
          return [
            ...ordered.map((pts) => ({ pts, edge: false })),
            ...orderByNearest(edgeRaw, ordered.length ? ordered[ordered.length - 1][ordered[ordered.length - 1].length - 1] : cursor).map((pts) => ({ pts, edge: true })),
          ];
        }
        const box = (r: Point[]) => {
          let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
          for (const q of r) { a = Math.min(a, q.x); b = Math.min(b, q.y); c = Math.max(c, q.x); d = Math.max(d, q.y); }
          return [a - 1, b - 1, c + 1, d + 1];
        };
        const boxes = all.map(box);
        const overlaps = (i: number, j: number) =>
          boxes[i][0] <= boxes[j][2] && boxes[j][0] <= boxes[i][2] && boxes[i][1] <= boxes[j][3] && boxes[j][1] <= boxes[i][3];
        // An edge run follows every fill piece passing within ~1mm of it.
        const near = (i: number, j: number) =>
          overlaps(i, j) && all[i].some((p) => all[j].some((q) => Math.abs(p.x - q.x) <= 1.5 && Math.abs(p.y - q.y) <= 1.5));
        const after = all.map((_, i) => (i < nFill ? [] : ordered.map((__, j) => j).filter((j) => near(i, j))));
        const next = regions[regionIdx + 1];
        return orderHidingTravelIdx(all, cursor, after, next ? regionAnchor(next) : null).map(([i, rev]) => ({
          pts: rev ? [...all[i]].reverse() : all[i],
          edge: i >= nFill,
        }));
      })();
      // Contour rings step ~one density between loops (drawn as ordinary stitches),
      // but a region of DISCONNECTED blobs (e.g. two eyes + a nose as one object)
      // must not draw a bare connector across the open gap between them — so, like
      // the boustrophedon, contour suppresses bare travels (they route under
      // same-colour coverage or trim).
      const noBare = tatamiNoBareTravel || contourSpiral;
      // Finishing edge runs (sequenced with the rows above): walk the boundary just inside the edge so the fill's
      // row-ends are capped and the silhouette (and its end-caps) read crisp —
      // skipped for line-art, where the satin already lands on the stroke edges.
      // The boundary of a concave shape (a C-band's mouth) or a holed shape (a
      // ring's counter) breaks into disjoint edge pieces; the hop BETWEEN them can
      // cross bare fabric. Forbid a bare travel here exactly as the fill rows do, so
      // that hop buries under the same-colour fill or trims instead of slashing a
      // float across the open ground — the loose edge thread the swatch sewed.
      for (const { pts: sub, edge } of sequence) {
        if (edge) {
          // Finishing edge run (see fillEdgeRuns), entered at its point nearest
          // the needle (it's a closed loop), split for machine-safe length;
          // its hops obey the same no-bare-travel rule as the rows.
          for (const part of splitLongTravels(enterLoopNear(sub, cursor), travelMax)) {
            const r = dropShortStitches(part);
            addRun(runs, r, false, regionIdx, noBare);
            if (r.length) cursor = r[r.length - 1];
          }
          continue;
        }
        // De-loop AFTER the short-stitch drop as well: removing sub-minimum
        // tip stitches fuses segments into longer chords, and a chord across
        // a collapsed pile can cross rows the pre-drop pass already cleared.
        const r = lineArtFill ? dropShortStitches(sub, minStitch) : deloopRun(dropShortStitches(sub, minStitch), region);
        // Line-art strokes CONNECT within their network, and that's how the
        // professional references sew bold linework: the thread walks from
        // stroke to stroke THROUGH the ink and almost never cuts. noBareTravel
        // still forbids a bare slash, so a move between strokes either rides
        // the same-colour coverage (the straight covered test or the buried
        // router — both sample the whole path against the ink, holes included,
        // so a connector can never cross open fabric) or trims. Only genuinely
        // isolated islands (a door outline floating in the body colour) and
        // colour changes still cut the thread.
        addRun(runs, r, false, regionIdx, noBare);
        if (r.length) cursor = r[r.length - 1];
      }
    }
  });
  return runs;
}

/**
 * Size-adaptive fill stitch length (mm): linear-to-cap fit of the professional
 * multi-size reference series — stitchLen ≈ 1.3 + size/30, clamped to
 * [2mm, base]. `size` is the object's larger bbox dimension; a small element
 * inside a big design still gets the short stitches a digitizer would use.
 */
export function adaptiveFillStitchLength(paths: Path[], baseMm: number): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of paths) {
    for (const pt of ring) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (!Number.isFinite(minX)) return baseMm;
  const sizeMm = Math.max(maxX - minX, maxY - minY);
  return Math.min(baseMm, Math.max(2, 1.3 + sizeMm / 30));
}

/** Satin cover width (mm) laid over an appliqué edge to finish the raw fabric. */
const APPLIQUE_COVER_MM = 3;
/** Stitch length (mm) for appliqué placement + tackdown running passes. */
const APPLIQUE_RUN_MM = 2.5;

/**
 * Appliqué sequence for a closed shape (per region, using the outer ring):
 *   1) placement run around the edge  → STOP (lay the appliqué fabric)
 *   2) tackdown run around the edge   → STOP (trim the excess)
 *   3) satin cover over the edge      (finishes the raw edge)
 * Each phase is its own run; STOPs ride on the run that precedes them.
 */
function appliqueRuns(
  paths: Path[],
  density: number,
  pullComp: number,
  _stitchLength: number,
): StitchRun[] {
  const runs: StitchRun[] = [];
  const regions = splitFillRegions(paths);
  // Outer ring of each region, closed into a loop for the running passes.
  const rings = regions
    .map((r) => r.find((ring) => ring.length >= 3))
    .filter((r): r is Path => !!r)
    .map((r) => [...r, r[0]]);
  if (rings.length === 0) return runs;

  const pushRun = (pts: Point[], stopAfter: boolean) => {
    if (pts.length > 0) runs.push({ pts, underlay: false, stopAfter });
  };

  // 1) Placement run (all regions), STOP after the last.
  rings.forEach((ring, i) => {
    pushRun(dropShortStitches(runningStitch(ring, APPLIQUE_RUN_MM), undefined, true), i === rings.length - 1);
  });
  // 2) Tackdown run (all regions), STOP after the last.
  rings.forEach((ring, i) => {
    pushRun(dropShortStitches(runningStitch(ring, APPLIQUE_RUN_MM), undefined, true), i === rings.length - 1);
  });
  // 3) Satin cover over each edge (centered on the outline).
  for (const ring of rings) {
    const [left, right] = railsFromCenterline(ring, APPLIQUE_COVER_MM);
    pushRun(dropShortStitches(satinColumn(left, right, { density, pullComp, push: 0 }), SATIN_MIN_STITCH), false);
  }
  return runs;
}

/** The combined underlay + top-layer penetrations for an object (all regions). */
export function generateObjectStitches(
  object: EmbObject,
): { underlay: Point[]; main: Point[] } {
  const runs = generateObjectRuns(object);
  return {
    underlay: runs.filter((r) => r.underlay).flatMap((r) => r.pts),
    main: runs.filter((r) => !r.underlay).flatMap((r) => r.pts),
  };
}

/** An object together with its generated runs, the unit of travel routing. */
interface ObjGroup {
  object: EmbObject;
  runs: StitchRun[];
}

const groupStart = (g: ObjGroup): Point => g.runs[0].pts[0];
const groupEnd = (g: ObjGroup): Point => {
  const last = g.runs[g.runs.length - 1].pts;
  return last[last.length - 1];
};

/** Above this many same-colour objects in one block, skip the Or-opt polish (it's
 *  O(n³)) and keep the greedy nearest-neighbour order. Real designs rarely exceed
 *  this within a single colour; the cap just bounds worst-case cost. */
const ORDER_OPT_MAX = 80;

/** A group can be sewn from either end (traversal reversed) only when that stays
 *  correct: no underlay run (reversing would lay underlay last, over the top) and
 *  no appliqué STOP (whose order is part of the production sequence). Running lines
 *  and no-underlay fills/satin qualify; underlaid fills don't. */
function reversibleGroup(g: ObjGroup): boolean {
  return g.runs.length > 0 && g.runs.every((r) => !r.underlay && !r.stopAfter);
}

/** The same group sewn end-to-start: reverse the run order and each run's points. */
function reverseGroup(g: ObjGroup): ObjGroup {
  return {
    object: g.object,
    runs: g.runs.slice().reverse().map((r) => ({ ...r, pts: r.pts.slice().reverse() })),
  };
}

/** A group with a chosen sewing direction. `rev` = enter from its end. */
interface OrientedGroup {
  g: ObjGroup;
  rev: boolean;
  reversible: boolean;
}
const oStart = (it: OrientedGroup): Point => (it.rev ? groupEnd(it.g) : groupStart(it.g));
const oEnd = (it: OrientedGroup): Point => (it.rev ? groupStart(it.g) : groupEnd(it.g));

/** Travel of an oriented sequence entered from `cursor`: entry jump + every
 *  object-exit → next-object-entry hop. (Within-object stitching is fixed.) */
function orientedCost(seq: OrientedGroup[], cursor: Point | null): number {
  if (seq.length === 0) return 0;
  let c = cursor ? Math.hypot(cursor.x - oStart(seq[0]).x, cursor.y - oStart(seq[0]).y) : 0;
  for (let i = 1; i < seq.length; i++) {
    const a = oEnd(seq[i - 1]);
    const b = oStart(seq[i]);
    c += Math.hypot(a.x - b.x, a.y - b.y);
  }
  return c;
}

/**
 * Order one same-colour block to minimise travel, choosing each reversible object's
 * sewing DIRECTION as well as the visiting order — entering a running line / no-
 * underlay shape from whichever end is nearer saves the backtrack a fixed start→end
 * orientation forces (14–38% of inter-object travel on scattered directed segments).
 * Greedy nearest-PORT seed (either end of a reversible object) refined by Or-opt that
 * relocates chains of 1–3 objects and flips single reversible ones. Or-opt + flips are
 * the safe moves: whole objects move/flip, never splitting a group's runs, so
 * underlay→top order and appliqué STOPs stay intact.
 */
function orderColorBlock(block: ObjGroup[], cursor: Point | null): ObjGroup[] {
  if (block.length <= 1) return block;
  // Greedy nearest-PORT seed: for a reversible object, the nearer of its two ends.
  const remaining: OrientedGroup[] = block.map((g) => ({ g, rev: false, reversible: reversibleGroup(g) }));
  let seq: OrientedGroup[] = [];
  let cur = cursor;
  while (remaining.length > 0) {
    let best = 0;
    let bestRev = false;
    let bd = Infinity;
    for (let k = 0; k < remaining.length; k++) {
      const it = remaining[k];
      const ds = cur ? Math.hypot(cur.x - groupStart(it.g).x, cur.y - groupStart(it.g).y) : 0;
      if (ds < bd) { bd = ds; best = k; bestRev = false; }
      if (it.reversible && cur) {
        const de = Math.hypot(cur.x - groupEnd(it.g).x, cur.y - groupEnd(it.g).y);
        if (de < bd) { bd = de; best = k; bestRev = true; }
      }
    }
    const it = remaining.splice(best, 1)[0];
    it.rev = bestRev;
    seq.push(it);
    cur = oEnd(it);
  }

  if (block.length <= ORDER_OPT_MAX) {
    let improved = true;
    let pass = 0;
    while (improved && pass++ < 8) {
      improved = false;
      for (let L = 1; L <= Math.min(3, seq.length - 1); L++) {
        for (let i = 0; i + L <= seq.length; i++) {
          const seg = seq.slice(i, i + L);
          const rest = seq.slice(0, i).concat(seq.slice(i + L));
          let bestSeq: OrientedGroup[] | null = null;
          let bestCost = orientedCost(seq, cursor);
          for (let k = 0; k <= rest.length; k++) {
            // A lone reversible object may also flip in its new slot.
            const variants: OrientedGroup[][] =
              L === 1 && seg[0].reversible
                ? [[{ ...seg[0], rev: false }], [{ ...seg[0], rev: true }]]
                : [seg];
            for (const v of variants) {
              const cand = rest.slice(0, k).concat(v, rest.slice(k));
              const c = orientedCost(cand, cursor);
              if (c + 1e-6 < bestCost) { bestCost = c; bestSeq = cand; }
            }
          }
          if (bestSeq) { seq = bestSeq; improved = true; }
        }
      }
    }
  }
  return seq.map((it) => (it.rev ? reverseGroup(it.g) : it.g));
}

/**
 * Order object-groups to minimize travel. Color blocks (maximal runs of the same
 * thread color, in their original sequence) are preserved so the color order and
 * layering never change; inside each block the objects are travel-ordered
 * (nearest-neighbour + Or-opt), continuing from where the previous block left off.
 * A whole object's runs stay together and in order (underlay before top), so only
 * the travel between objects is optimized — never the stitching within one.
 */
function routeGroups(groups: ObjGroup[]): ObjGroup[] {
  const out: ObjGroup[] = [];
  let cursor: Point | null = null;
  let i = 0;
  while (i < groups.length) {
    let j = i;
    while (j < groups.length && groups[j].object.colorId === groups[i].object.colorId) j++;
    for (const g of orderColorBlock(groups.slice(i, j), cursor)) {
      out.push(g);
      cursor = groupEnd(g);
    }
    i = j;
  }
  return out;
}

/**
 * Assemble every visible object (in stitch order) into one ordered stream of
 * needle events, inserting jumps for long travels, trims on color changes and
 * long jumps. Hidden objects are skipped — what you see is what you sew.
 *
 * This single representation drives both the on-canvas simulator and the
 * exporter, so the preview and the file can never disagree.
 */
export function generateDesign(
  project: Project,
  opts: DesignOptions = {},
): EngineStitch[] {
  const jumpThreshold = opts.jumpThreshold ?? 3;
  // Longest EXPOSED (un-hidden) same-color gap still bridged rather than trimmed;
  // `trimThreshold` overrides it (kept for tests/fabric tuning).
  const exposedMax = opts.trimThreshold ?? EXPOSED_TRAVEL_MAX;
  const lockStitches = opts.lockStitches ?? true;
  // First pass: expand each visible object into its runs (a fill contributes one
  // run per region), keeping only runs that actually produce penetrations. Keep
  // the runs grouped per object so travel routing can reorder whole objects.
  const fabric = effectiveProfile(project.fabric, project.threadWeight);
  // COLOR-SEAM UNDERLAP at stitch time: extend each earlier-sewn fill a
  // fraction of a millimetre under (and, when the drawn regions don't quite
  // meet, ACROSS to) its later-sewn different-colour neighbours, so thread
  // pull can't open a bare-fabric hairline along any colour boundary. Applied
  // to CLONES — the user's drawn shapes never change, only the stitches
  // (exactly how the professional packages do overlap). Doing it here, not at
  // import, gives every project the same seam guarantee: hand-drawn, traced,
  // SVG or legacy files alike.
  // KNOCKDOWN at stitch time, for the same reason and on the same clones:
  // SVG import (and any layered drawing) emits shapes in paint order and
  // defers overlap resolution to us — without it, a red field sews at FULL
  // density under the white cross painted over it, and the stacked layers
  // jam the machine (a real sew-out did). Later broad fills carve out of
  // earlier fills down to the 0.35mm trap seam. Idempotent with the studio's
  // Clean-up pass (carving already-carved geometry is a no-op) and guarded
  // for pathological object counts inside knockdownPass itself.
  const seamProofed = underlapObjects(
    knockdownPass(
      project.objects
        .filter((o) => o.visible)
        .map((o) => ({ ...o, paths: o.paths.map((ring) => ring.map((p) => ({ ...p }))) }))
        // An over-wide satin column (an SVG-stroked flag bar, a hand-drawn
        // band) sews as the FILL of its band region: as "satin" it kept the
        // knockdown exemption meant for narrow details, so a full-density
        // field sewed on beneath it and a second bar over that — three
        // stacked coverage layers on a real sew-out, the jam's second form.
        .map(fillFromWideSatin),
      undefined,
      false, // underlapObjects below grows the seams; here we only carve
    ),
  );
  // Does this object sew ON TOP of an earlier object's region? (Satin over
  // stitching needs a heavier footing — see generateObjectRuns.) Sampled ring
  // points against each earlier region, bbox-prefiltered.
  const overSewnAt = (idx: number): boolean => {
    const o = seamProofed[idx];
    if (o.type !== "satin" && !(o.type === "fill" && (o.params.fillStyle === "satin" || o.params.lineArt)))
      return false;
    const ob = pathsBounds(o.paths);
    if (!ob) return false;
    for (let j = 0; j < idx; j++) {
      const prev = seamProofed[j];
      if (prev.type === "running") continue;
      const pb = pathsBounds(prev.paths);
      if (!pb || ob.minX > pb.maxX || pb.minX > ob.maxX || ob.minY > pb.maxY || pb.minY > ob.maxY)
        continue;
      // DEEP overlap only: every fill legitimately tucks ~0.45mm under its
      // outline (the color-seam underlap), and that graze must not read as
      // "sewn on top of stitching". A sample counts only when it sits well
      // inside the earlier region (all four 0.8mm offsets still inside).
      const deepInside = (q: Point): boolean =>
        pointInRings(q, prev.paths) &&
        pointInRings({ x: q.x + 0.8, y: q.y }, prev.paths) &&
        pointInRings({ x: q.x - 0.8, y: q.y }, prev.paths) &&
        pointInRings({ x: q.x, y: q.y + 0.8 }, prev.paths) &&
        pointInRings({ x: q.x, y: q.y - 0.8 }, prev.paths);
      for (const ring of o.paths) {
        for (let k = 0; k < ring.length; k += 4) {
          if (deepInside(ring[k])) return true;
        }
      }
    }
    return false;
  };
  const groups = seamProofed
    .map((object, idx) => ({
      object,
      runs: generateObjectRuns(object, fabric, { overSewn: overSewnAt(idx) }).filter(
        (r) => r.pts.length > 0,
      ),
    }))
    .filter((g) => g.runs.length > 0);

  // Route the objects to shorten travel: within each maximal block of same-color
  // objects, sew them nearest-neighbor instead of in array order. Color blocks
  // stay in their original sequence, so layering and color order are unchanged —
  // this only cuts the jump/trim distance between same-color shapes.
  const drawn = routeGroups(groups).flatMap((g) =>
    g.runs.map((run) => ({
      object: g.object,
      pts: run.pts,
      underlay: run.underlay,
      region: run.region ?? 0,
      stopAfter: run.stopAfter,
      noBareTravel: run.noBareTravel ?? false,
      trimGaps: run.trimGaps ?? false,
      ink: run.ink,
      colorId: run.colorId ?? g.object.colorId,
    })),
  );

  // Coverage map: a travel is acceptable only if it stays HIDDEN — i.e. the whole
  // connector lies under a SAME-COLOUR fill region (so the travel thread is truly
  // buried, not sitting on top of a different colour as a slash). A move across
  // open fabric — or over only other colours — is trimmed instead.
  const fills = drawn
    .map((d) => d.object)
    .filter((o, i, arr) => o.type === "fill" && arr.findIndex((x) => x.id === o.id) === i);
  // Sew order: the index at which each object's stitching first appears. A fill
  // hides a travel only if it ends up ON TOP of it — i.e. it's the SAME colour
  // (invisible either way) or it's sewn LATER (laid over the travel). A different
  // colour sewn EARLIER sits under the travel, so the travel would show on it.
  const drawOrder = new Map<string, number>();
  drawn.forEach((d, i) => {
    if (!drawOrder.has(d.object.id)) drawOrder.set(d.object.id, i);
  });
  /** True if a `colorId` travel along `pts` stays hidden: every point lies ON
   *  ink that is the same colour or sewn after `afterOrder` (so it's on top).
   *  Sampling is FINE (0.6mm) — lettering-scale gaps are around a millimetre,
   *  and a coarser step strides right across one and sews a visible connector
   *  over open fabric. "On ink" is judged with the thread's own physical slack:
   *  a sample within ~half a thread width of the ink is still riding it (rail
   *  overshoot at run ends, a grazed inner edge on a corridor bend) — while no
   *  real bare gap under a stitch can hide inside that slack, so a phantom
   *  route across small-text kerning still fails. */
  const COVER_EDGE_SLACK_MM = 0.45;
  /** Sample pitch of the on-ink test. It must be well under the narrowest bare
   *  gap that matters: a 6–7mm letter's counter is ~1.2–1.6mm across, and at
   *  0.6mm a diagonal leg could cross one with every sample landing inside the
   *  edge slack — the router then sewed a travel X across a U's counter and
   *  diagonals through an E. At 0.25mm a sample always lands mid-gap. */
  const COVER_SAMPLE_MM = 0.25;
  const distSqToSeg = (p: Point, sa: Point, sb: Point): number => {
    const dx = sb.x - sa.x;
    const dy = sb.y - sa.y;
    const l2 = dx * dx + dy * dy || 1e-9;
    let t = ((p.x - sa.x) * dx + (p.y - sa.y) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    const qx = sa.x + t * dx - p.x;
    const qy = sa.y + t * dy - p.y;
    return qx * qx + qy * qy;
  };
  // LINE-ART coverage is its STITCHES, not its polygon. A traced outline
  // network is stored as one multi-ring polygon whose rings can legitimately
  // overlap (a cheek outline crossing the face outline), and the even-odd
  // inside test then reports whole faces as "ink" — the router sent dark
  // travels straight across a fox's orange face because of it. The network
  // sews as centerline strokes, so a point is on its ink only when it lies near
  // one of those top stitches (satin throws span the stroke; a bean run is its
  // own thread width). Segments are bucketed on a coarse grid per object.
  const STROKE_BUCKET = 2; // mm
  // How far from a stroke's stitches a travel still rides it: ~one stroke
  // half-width. Strokes stop a hair short of each other at junctions (push
  // comp, mend wedges), so the polygon-edge slack (0.45) would cut a connected
  // network at every joint; 0.7 rides the joints and still rejects any real
  // bare gap (a face, a kerning gap) by millimetres.
  const LINE_ART_COVER_SLACK2 = 0.7 * 0.7;
  // …but only a travel of the strokes' OWN colour may use that slack, and only
  // where no way lies within the strokes (`loose`): a chord across a bend fits
  // inside 0.7mm too, and showed as a second line beside the outline. Hidden
  // under ink of ANOTHER colour it has to lie within the sewn stroke: riding
  // 0.7mm beside it, an orange hop showed as a line along a cat's head. Satin
  // throws sit 0.4mm apart, so a point inside the stroke is within 0.2 of one.
  const FOREIGN_STROKE_SLACK2 = 0.3 * 0.3;
  const FOREIGN_EDGE_SLACK_MM = 0.15;
  const strokeIndex = new Map<string, Map<number, [Point, Point][]>>();
  for (const d of drawn) {
    if (!d.object.params.lineArt || d.object.type !== "fill" || d.underlay) continue;
    let idx = strokeIndex.get(d.object.id);
    if (!idx) strokeIndex.set(d.object.id, (idx = new Map()));
    for (let k = 1; k < d.pts.length; k++) {
      const a = d.pts[k - 1];
      const b = d.pts[k];
      const gx0 = Math.floor(Math.min(a.x, b.x) / STROKE_BUCKET);
      const gx1 = Math.floor(Math.max(a.x, b.x) / STROKE_BUCKET);
      const gy0 = Math.floor(Math.min(a.y, b.y) / STROKE_BUCKET);
      const gy1 = Math.floor(Math.max(a.y, b.y) / STROKE_BUCKET);
      for (let gy = gy0; gy <= gy1; gy++)
        for (let gx = gx0; gx <= gx1; gx++) {
          const key = gy * 100003 + gx;
          let list = idx.get(key);
          if (!list) idx.set(key, (list = []));
          list.push([a, b]);
        }
    }
  }
  const nearStroke = (p: Point, objectId: string, slack2: number): boolean => {
    const idx = strokeIndex.get(objectId);
    if (!idx) return false;
    const list = idx.get(Math.floor(p.y / STROKE_BUCKET) * 100003 + Math.floor(p.x / STROKE_BUCKET));
    if (!list) return false;
    for (const [a, b] of list) if (distSqToSeg(p, a, b) <= slack2) return true;
    return false;
  };
  function polylineCovered(pts: Point[], colorId: string, afterOrder: number, loose = true): boolean {
    const cover = fills.filter(
      (o) => o.colorId === colorId || (drawOrder.get(o.id) ?? -1) > afterOrder,
    );
    if (cover.length === 0) return false;
    const onInk = (p: Point): boolean => {
      for (const o of cover) {
        if (strokeIndex.has(o.id)) {
          if (nearStroke(p, o.id, loose && o.colorId === colorId ? LINE_ART_COVER_SLACK2 : FOREIGN_STROKE_SLACK2)) return true;
        } else if (pointInRings(p, o.paths)) return true;
      }
      // Not inside — near enough to an ink edge that the thread still rides it?
      for (const o of cover) {
        if (strokeIndex.has(o.id)) continue; // judged by its stitches above
        const slack2 = (o.colorId === colorId ? COVER_EDGE_SLACK_MM : FOREIGN_EDGE_SLACK_MM) ** 2;
        for (const ring of o.paths) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            if (distSqToSeg(p, ring[i], ring[j]) <= slack2) return true;
          }
        }
      }
      return false;
    };
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      const samples = Math.max(2, Math.ceil(distance(a, b) / COVER_SAMPLE_MM));
      for (let s = 0; s <= samples; s++) {
        const t = s / samples;
        if (!onInk({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })) return false;
      }
    }
    return true;
  }

  /** True if a straight `colorId` travel from a→b stays hidden (see polylineCovered). */
  function coveredBetween(a: Point, b: Point, colorId: string, afterOrder: number, loose = true): boolean {
    return polylineCovered([a, b], colorId, afterOrder, loose);
  }

  // ── Travel-under-coverage router ──────────────────────────────────────────
  // A hand digitizer almost never trims to cross a gap inside the design: they
  // run the thread UNDER nearby stitching and come back up where the next piece
  // begins. We do the same — before cutting a same-color move, look for a path
  // from here to the next start that stays hidden under SAME-COLOUR fill, and if
  // one exists (and isn't absurdly long) sew it as a buried travel instead.
  //
  // Coverage must be same-colour: a dark travel routed under a lighter fill would
  // sit ON TOP of it and show as a slash. So we rasterize a coverage grid PER
  // colour (lazily, cached) and only bury a move where its own colour already
  // covers the path. The straight test above stays exact — this only kicks in
  // where a straight bridge would show.
  const COVERAGE_CELL = 1.0; // mm
  // mm: longest buried detour worth sewing to dodge a trim. Generous for the
  // same reason as MAX_COVERED_TRAVEL — a mid-color "trim" is a loose drag on
  // home machines, so nearly any covered detour beats it.
  const ROUTE_CAP = 150;
  // ORDER-AWARE grid, matching the exact test above: a cell is usable for a
  // travel when SAME-colour ink covers it (invisible either way), or when ink
  // sewn LATER than the travel's object covers it (laid over the top). The old
  // same-colour-only raster could never bury a white move under the later-sewn
  // outline network — precisely the professional route in outline-last designs
  // (the reference rat sews its body fills connected under the final linework).
  // `later` holds the max draw order covering each cell; ring EDGES rasterize
  // too, so a thin stroke marks a continuous chain instead of whichever cell
  // centers happen to fall inside a 0.7mm band. Such a cell's centre can lie
  // 0.7mm off the stroke, so it carries an ANCHOR on the stroke's midline for the
  // route to pass through instead.
  type Grid = { minX: number; minY: number; w: number; h: number; same: Uint8Array; later: Int32Array; anchors: Map<number, Point> };
  const covByColor = new Map<string, Grid | null>();
  function coverage(colorId: string): Grid | null {
    const cached = covByColor.get(colorId);
    if (cached !== undefined) return cached;
    if (fills.length === 0) {
      covByColor.set(colorId, null);
      return null;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const o of fills) {
      for (const ring of o.paths) {
        for (const p of ring) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      }
    }
    if (!isFinite(minX)) {
      covByColor.set(colorId, null);
      return null;
    }
    minX -= 1;
    minY -= 1;
    maxX += 1;
    maxY += 1;
    const w = Math.ceil((maxX - minX) / COVERAGE_CELL) + 1;
    const h = Math.ceil((maxY - minY) / COVERAGE_CELL) + 1;
    if (w * h > 4_000_000) {
      covByColor.set(colorId, null); // guard against a pathological hoop size
      return null;
    }
    const same = new Uint8Array(w * h);
    const later = new Int32Array(w * h).fill(-1);
    const anchors = new Map<number, Point>();
    const solid = new Uint8Array(w * h); // same-colour AREA: its centre will do
    for (const o of fills) {
      const isSame = o.colorId === colorId;
      const order = drawOrder.get(o.id) ?? -1;
      if (!isSame && order < 0) continue;
      const mark = (idx: number, anchor?: Point) => {
        const wins = isSame ? !solid[idx] : order > later[idx] && !same[idx];
        if (isSame) same[idx] = 1;
        else if (order > later[idx]) later[idx] = order;
        if (isSame && !anchor) solid[idx] = 1;
        if (!wins) return;
        if (anchor) anchors.set(idx, anchor);
        else anchors.delete(idx);
      };
      // Line-art: its STITCHES are its coverage (see strokeIndex) — mark the
      // cells along each top stitch, never the multi-ring polygon interior.
      const strokes = strokeIndex.get(o.id);
      if (strokes) {
        const seen = new Set<[Point, Point]>();
        for (const list of strokes.values())
          for (const seg of list) {
            if (seen.has(seg)) continue;
            seen.add(seg);
            const [sa, sb] = seg;
            const mid = { x: (sa.x + sb.x) / 2, y: (sa.y + sb.y) / 2 };
            const n = Math.max(1, Math.ceil(distance(sa, sb) / (COVERAGE_CELL / 2)));
            for (let k = 0; k <= n; k++) {
              const t = k / n;
              const gx = Math.round((sa.x + (sb.x - sa.x) * t - minX) / COVERAGE_CELL);
              const gy = Math.round((sa.y + (sb.y - sa.y) * t - minY) / COVERAGE_CELL);
              if (gx >= 0 && gy >= 0 && gx < w && gy < h) mark(gy * w + gx, mid);
            }
          }
        continue;
      }
      // Interior: cell centers inside the rings.
      const b = pathsBounds(o.paths);
      if (!b) continue;
      const gx0 = Math.max(0, Math.floor((b.minX - minX) / COVERAGE_CELL));
      const gy0 = Math.max(0, Math.floor((b.minY - minY) / COVERAGE_CELL));
      const gx1 = Math.min(w - 1, Math.ceil((b.maxX - minX) / COVERAGE_CELL));
      const gy1 = Math.min(h - 1, Math.ceil((b.maxY - minY) / COVERAGE_CELL));
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const p = { x: minX + gx * COVERAGE_CELL, y: minY + gy * COVERAGE_CELL };
          if (pointInRings(p, o.paths)) mark(gy * w + gx);
        }
      }
      // NOTE: no edge-cell rasterization. It was tried two ways (all objects,
      // then line-art only) and both times the A* preferred the resulting thin
      // boundary/stroke chains as shortcuts — paths the 0.45mm-slack exact
      // verifier then rejects (cell centers sit up to 0.7mm off a thin line),
      // so hops that used to route through interiors started trimming instead
      // (measured +5 trims on the reference cartoon). Interior cells only;
      // thin stroke networks are routed by their own skeleton walk in
      // inkroute.ts, which is the reliable medium for them.
    }
    const grid = { minX, minY, w, h, same, later, anchors };
    covByColor.set(colorId, grid);
    return grid;
  }
  // SEWN-GROUND tracker. "Same-colour coverage" alone treats a travel as hidden
  // wherever its colour's fill polygon lies — but only ground whose rows are
  // still TO COME actually buries it; a travel over rows already sewn lies ON
  // TOP of the finished fill as a raised line (measured: 24–37% of all travel
  // length on traced logos/cartoons sat on top this way). Track, per colour, the
  // cells top stitching has already covered, and make the router pay to cross
  // them so it threads through ground the later rows will hide.
  const SEWN_COST = 5;
  const sewnByColor = new Map<string, Uint8Array>();
  function markSewn(colorId: string, a: Point, b: Point): void {
    const c = coverage(colorId);
    if (!c) return;
    let s = sewnByColor.get(colorId);
    if (!s) sewnByColor.set(colorId, (s = new Uint8Array(c.w * c.h)));
    const n = Math.max(1, Math.ceil(distance(a, b) / (COVERAGE_CELL / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const gx = Math.round((a.x + (b.x - a.x) * t - c.minX) / COVERAGE_CELL);
      const gy = Math.round((a.y + (b.y - a.y) * t - c.minY) / COVERAGE_CELL);
      if (gx >= 0 && gy >= 0 && gx < c.w && gy < c.h) s[gy * c.w + gx] = 1;
    }
  }
  /** mm of a polyline lying on already-sewn same-colour ground (≈, 0.5mm samples). */
  function sewnLength(pts: Point[], colorId: string): number {
    const s = sewnByColor.get(colorId);
    const c = s ? coverage(colorId) : null;
    if (!s || !c) return 0;
    let len = 0;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      const d = distance(a, b);
      const n = Math.max(1, Math.ceil(d / (COVERAGE_CELL / 2)));
      let hit = 0;
      for (let j = 1; j <= n; j++) {
        const t = (j - 0.5) / n;
        const gx = Math.round((a.x + (b.x - a.x) * t - c.minX) / COVERAGE_CELL);
        const gy = Math.round((a.y + (b.y - a.y) * t - c.minY) / COVERAGE_CELL);
        if (gx >= 0 && gy >= 0 && gx < c.w && gy < c.h && s[gy * c.w + gx]) hit++;
      }
      len += (d * hit) / n;
    }
    return len;
  }
  const cellCovered = (c: Grid, gx: number, gy: number, afterOrder: number) =>
    gx >= 0 &&
    gy >= 0 &&
    gx < c.w &&
    gy < c.h &&
    (c.same[gy * c.w + gx] === 1 || c.later[gy * c.w + gx] > afterOrder);
  /** Nearest usable cell to a world point, within a few cells (else null). */
  function snapCell(c: Grid, p: Point, afterOrder: number): number | null {
    const cx = Math.round((p.x - c.minX) / COVERAGE_CELL);
    const cy = Math.round((p.y - c.minY) / COVERAGE_CELL);
    for (let r = 0; r <= 3; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          if (cellCovered(c, cx + dx, cy + dy, afterOrder)) return (cy + dy) * c.w + (cx + dx);
        }
      }
    }
    return null;
  }
  /**
   * A buried polyline from a to b (inclusive) that stays under coverage, or null
   * if none is found within {@link ROUTE_CAP}. A* over covered cells, line-of-sight
   * simplified so the travel is a few long legs rather than a staircase.
   */
  function routeUnderCoverage(a: Point, b: Point, colorId: string, afterOrder: number, loose = true): Point[] | null {
    const c = coverage(colorId);
    if (!c) return null;
    const startCell = snapCell(c, a, afterOrder);
    const goalCell = snapCell(c, b, afterOrder);
    if (startCell === null || goalCell === null) return null;
    const { w, h } = c;
    const gxOf = (i: number) => i % w;
    const gyOf = (i: number) => Math.floor(i / w);
    const ptOf = (i: number): Point => c.anchors.get(i) ?? ({ x: c.minX + gxOf(i) * COVERAGE_CELL, y: c.minY + gyOf(i) * COVERAGE_CELL });
    const goalP = ptOf(goalCell);
    const gScore = new Float32Array(w * h).fill(Infinity);
    const came = new Int32Array(w * h).fill(-1);
    // Binary min-heap of cells keyed by f = g + heuristic.
    const heap: { f: number; i: number }[] = [];
    const push = (f: number, i: number) => {
      heap.push({ f, i });
      let k = heap.length - 1;
      while (k > 0) {
        const par = (k - 1) >> 1;
        if (heap[par].f <= heap[k].f) break;
        [heap[par], heap[k]] = [heap[k], heap[par]];
        k = par;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let k = 0;
        for (;;) {
          const l = 2 * k + 1;
          const r = l + 1;
          let m = k;
          if (l < heap.length && heap[l].f < heap[m].f) m = l;
          if (r < heap.length && heap[r].f < heap[m].f) m = r;
          if (m === k) break;
          [heap[m], heap[k]] = [heap[k], heap[m]];
          k = m;
        }
      }
      return top;
    };
    const sewnHere = sewnByColor.get(colorId);
    gScore[startCell] = 0;
    push(distance(ptOf(startCell), goalP), startCell);
    let explored = 0;
    let found = false;
    while (heap.length) {
      const { i: cur } = pop();
      if (cur === goalCell) {
        found = true;
        break;
      }
      if (++explored > 60_000) break;
      const cgx = gxOf(cur);
      const cgy = gyOf(cur);
      const base = gScore[cur];
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const ngx = cgx + dx;
          const ngy = cgy + dy;
          if (!cellCovered(c, ngx, ngy, afterOrder)) continue;
          const ni = ngy * w + ngx;
          // Already-sewn same-colour ground costs SEWN_COST× — the route bends
          // through rows still to come (buried) whenever such a corridor exists.
          const step =
            (dx === 0 || dy === 0 ? 1 : Math.SQRT2) * COVERAGE_CELL * (sewnHere && sewnHere[ni] ? SEWN_COST : 1);
          const ng = base + step;
          if (ng < gScore[ni] && ng <= ROUTE_CAP * SEWN_COST) {
            gScore[ni] = ng;
            came[ni] = cur;
            push(ng + distance(ptOf(ni), goalP), ni);
          }
        }
      }
    }
    if (!found) return null;
    // Reconstruct cell path (goal → start), then line-of-sight simplify. Each
    // simplified leg must hold the same fine-sampled coverage test the straight
    // covered move uses (a pure grid check lets a leg cut across a bend of the
    // corridor); a leg that fails falls back to the previous cell waypoint.
    const cells: number[] = [];
    for (let i = goalCell; i !== -1; i = came[i]) cells.push(i);
    cells.reverse();
    const centers = cells.map(ptOf);
    // Sewn ground along the cell chain (prefix, in cells ≈ mm): a line-of-sight
    // shortcut may not lay MORE of the travel on finished stitching than the
    // chain it replaces, or simplification would undo the detour.
    const sewnPrefix = [0];
    for (let k = 0; k < cells.length; k++) sewnPrefix.push(sewnPrefix[k] + (sewnHere && sewnHere[cells[k]] ? COVERAGE_CELL : 0));
    const way: Point[] = [a];
    let anchor = a;
    let anchorIdx = 0;
    const legOk = (k: number) =>
      coveredBetween(anchor, centers[k], colorId, afterOrder, loose) &&
      sewnLength([anchor, centers[k]], colorId) <= sewnPrefix[k + 1] - sewnPrefix[anchorIdx] + COVERAGE_CELL;
    for (let k = 1; k < centers.length; k++) {
      if (!legOk(k)) {
        anchor = centers[k - 1];
        anchorIdx = k - 1;
        way.push(anchor);
      }
    }
    way.push(b);
    // Drop waypoints that sit essentially on a or b (avoid a tiny end zigzag).
    const cleaned = way.filter(
      (p, idx) => idx === 0 || idx === way.length - 1 || (distance(p, a) > COVERAGE_CELL && distance(p, b) > COVERAGE_CELL),
    );
    // FINAL exact check over the whole route (LOS pushes its last leg and the
    // per-cell fallbacks unverified): the 1mm lattice can thread a phantom
    // corridor through small lettering — its sample points landing inside
    // successive letters while every gap falls between them — and a route that
    // can't pass the fine-sampled on-ink test end-to-end must TRIM, not sew a
    // slash across the kerning. When only the SIMPLIFICATION broke it (a long
    // leg chording across a hole), the unsimplified cell chain still follows
    // the corridor — use that.
    let route = cleaned;
    if (!polylineCovered(route, colorId, afterOrder, loose)) {
      route = [a, ...centers, b];
      if (!polylineCovered(route, colorId, afterOrder, loose)) return null;
    }
    let len = 0;
    for (let k = 1; k < route.length; k++) len += distance(route[k - 1], route[k]);
    return len <= ROUTE_CAP ? route : null;
  }

  const out: EngineStitch[] = [];
  let prevPoint: Point | null = null;
  // The penetration just before prevPoint, so a tie-off can retrace BACKWARD
  // along the stitches it just sewed (a hidden lock) instead of biting forward
  // toward the next shape across the trim.
  let prevToward: Point | null = null;
  let prevColor: string | null = null;
  let prevRegionKey: string | null = null;
  let prevObject: string | null = null;

  drawn.forEach((d, di) => {
    const { object, pts } = d;
    const col = d.colorId; // effective thread color (multi-blend overrides per run)
    const colorChanged = col !== prevColor;
    const start = pts[0];

    // Travel from where we left off to this object's first penetration.
    let trimmed = false;
    if (prevPoint) {
      const gap = distance(prevPoint, start);
      // PREMIUM RULE: a same-color move is sewn as a stitched travel only when it
      // won't show as a thread slash — i.e. it stays WITHIN one connected fill
      // region (its own serpentine), OR it's hidden under some fill, OR it's a
      // short hop between touching elements. A move across OPEN fabric (between
      // letters or separate shapes) is trimmed; color changes always trim.
      const regionKey = `${object.id}#${d.region}`;
      const sameRegion = regionKey === prevRegionKey;
      // A hop over open ground: thread would lie across whatever is there —
      // fabric, or another colour — unless this colour covers the way. Within
      // one shape (ear tip to ear tip) it walks round inside; else it is cut.
      const barePass = !colorChanged && object.type === "fill" && !object.params.lineArt && gap > SHAPE_BRIDGE_MAX_MM &&
        !coveredBetween(prevPoint, start, col, drawOrder.get(object.id) ?? di);
      const intraTravel =
        !colorChanged &&
        sameRegion &&
        !barePass &&
        !d.noBareTravel &&
        gap > jumpThreshold &&
        gap <= INTRA_REGION_TRAVEL;
      // Between two letters even a short hop is a visible bar: cut it.
      const maxHop = !sameRegion && d.ink && object.text && prevObject === object.id
        ? Math.min(jumpThreshold, LETTER_BRIDGE_MAX_MM)
        : jumpThreshold;
      const hiddenTravel =
        !colorChanged &&
        !d.trimGaps &&
        gap > maxHop &&
        gap <= MAX_COVERED_TRAVEL &&
        coveredBetween(prevPoint, start, col, drawOrder.get(object.id) ?? di);
      const shortTravel =
        !colorChanged && !barePass && !d.noBareTravel && !d.trimGaps && gap > maxHop && gap <= exposedMax;
      // Inside a letter the checks below are too coarse: a hop under
      // jumpThreshold is sewn unseen, and the on-ink slack is as wide as the
      // opening near the point of an M. Walk along the strokes instead.
      const letterWalk =
        !colorChanged && sameRegion && d.ink && bareLength(prevPoint, start, d.ink) > 0
          ? walkInk(prevPoint, start, d.ink)
          : barePass && sameRegion && !d.trimGaps
            ? walkInk(prevPoint, start, object.paths)
            : null;
      // Direct (straight) travel when the move is already safe to stitch.
      let travelPath: Point[] | null =
        letterWalk ?? (intraTravel || hiddenTravel || shortTravel ? [prevPoint, start] : null);
      // Otherwise, before trimming a same-color move, try to route it UNDER the
      // design's coverage and bury the travel (the pro move) instead of cutting.
      if (travelPath && !letterWalk && strokeIndex.has(object.id) && !d.trimGaps &&
        !coveredBetween(prevPoint, start, col, drawOrder.get(object.id) ?? di, false)) {
        // Between strokes of a drawing the straight way may run BESIDE a bent
        // line: follow the strokes if they lead there.
        const order = drawOrder.get(object.id) ?? di;
        travelPath =
          routeUnderCoverage(prevPoint, start, col, order, false) ??
          (coveredBetween(prevPoint, start, col, order)
            ? travelPath
            : (routeUnderCoverage(prevPoint, start, col, order) ?? walkInk(prevPoint, start, object.paths) ?? travelPath));
      } else if (!travelPath && !d.trimGaps && !colorChanged && gap > maxHop && gap <= ROUTE_CAP) {
        const order = drawOrder.get(object.id) ?? di;
        travelPath =
          (strokeIndex.size ? routeUnderCoverage(prevPoint, start, col, order, false) : null) ??
          routeUnderCoverage(prevPoint, start, col, order);
      } else if (travelPath && !letterWalk && hiddenTravel && !intraTravel && !shortTravel) {
        // A straight covered move can still lie ON TOP of rows already sewn.
        // When a detour through ground still to come buries most of it — and
        // isn't an absurd walk — take the detour instead.
        const exposed = sewnLength(travelPath, col);
        if (exposed > 2) {
          const alt = routeUnderCoverage(prevPoint, start, col, drawOrder.get(object.id) ?? di);
          if (alt) {
            let altLen = 0;
            for (let k = 1; k < alt.length; k++) altLen += distance(alt[k - 1], alt[k]);
            if (altLen <= gap * 2.5 + 10 && sewnLength(alt, col) < exposed - 2) travelPath = alt;
          }
        }
      }
      if (travelPath) {
        // No pitch ramp on buried travels: they're invisible, and their proven
        // positions are load-bearing for edge-crossing geometry (running.ts).
        // Leg by leg, so every corner gets its own penetration: spaced evenly
        // over the whole walk, the thread cut the corners it was routed around.
        const travel = travelPath
          .slice(1)
          .flatMap((to, i) => runningStitch([travelPath[i], to], TRAVEL_STITCH, false).slice(i ? 1 : 0));
        for (const pt of travel.slice(1, -1)) {
          out.push({ x: pt.x, y: pt.y, colorId: col, objectId: object.id, travel: true });
        }
      } else if (colorChanged || gap > maxHop || barePass) {
        // Exposed long move or a color change → cut the thread (clean finish).
        trimmed = true;
        // A trim ends the previous thread run — tie it off by retracing back
        // along the stitches just sewn (falling back to the next start only if
        // the finished run was a single point).
        if (lockStitches && trimmed) {
          pushTie(out, prevPoint, prevToward ?? start, prevColorObj(drawn, di));
        }
        out.push({
          x: start.x,
          y: start.y,
          colorId: col,
          objectId: object.id,
          jump: true,
          trim: trimmed,
        });
      }
    }

    // Tie in at the first penetration of every new thread run.
    const startsRun = di === 0 || trimmed;
    if (lockStitches && startsRun) {
      pushTie(out, start, pts[1] ?? start, { id: object.id, colorId: col });
    }

    pts.forEach((pt, k) => {
      out.push({
        x: pt.x,
        y: pt.y,
        colorId: col,
        objectId: object.id,
        underlay: d.underlay,
      });
      // Top stitching (not underlay — the top pass still covers that) marks its
      // ground as sewn for the travel router.
      if (!d.underlay && k > 0 && fills.length > 0) markSewn(col, pts[k - 1], pt);
    });

    // Appliqué STOP: pause the machine here (lay or trim the fabric) at the last
    // penetration of this run, same thread continues afterward.
    if (d.stopAfter && pts.length > 0) {
      const last = pts[pts.length - 1];
      out.push({ x: last.x, y: last.y, colorId: col, objectId: object.id, stop: true });
    }

    prevPoint = pts[pts.length - 1];
    prevToward = pts.length > 1 ? pts[pts.length - 2] : pts[0];
    prevColor = col;
    prevRegionKey = `${object.id}#${d.region}`;
    prevObject = object.id;
  });

  // Tie off the very end of the final thread run.
  if (lockStitches && prevPoint) {
    const lastObj = drawn[drawn.length - 1].object;
    const lastPts = drawn[drawn.length - 1].pts;
    const toward = lastPts.length > 1 ? lastPts[lastPts.length - 2] : prevPoint;
    pushTie(out, prevPoint, toward, { id: lastObj.id, colorId: lastObj.colorId });
  }

  // Hoop clamp runs FIRST so the spacing/coincidence safety passes apply to the
  // clamped coordinates (snapping two edge stitches onto the boundary line can
  // otherwise compress their gap below the jam floor). Spacing is enforced
  // AGAIN after inner-turn leveling: dropping a turn apex fuses its neighbours,
  // and on a clamped hoop edge the fused pair can land under the jam floor —
  // the final enforce is what actually guarantees the spacing invariant.
  return capStitchLength(
    enforceMinSpacing(
      levelInnerTurns(
        enforceMinSpacing(collapseCoincident(clampCompToHoop(out, project.widthMm, project.heightMm))),
      ),
    ),
  );
}

/** Engine-added compensation (pull-comp rail widening, edge overshoot) may push
 *  a stitch a fraction of a millimetre past drawn geometry — at the hoop
 *  boundary that's a machine fault, so compensation YIELDS there: anything
 *  within this tolerance outside the hoop snaps onto the boundary (an invisible
 *  flat spot). Content genuinely placed outside the hoop overshoots far more
 *  and is left alone for the validator to flag honestly. */
const HOOP_CLAMP_TOL_MM = 1;

function clampCompToHoop(design: EngineStitch[], w: number, h: number, tol = HOOP_CLAMP_TOL_MM): EngineStitch[] {
  return design.map((s) => {
    const cx = Math.min(w, Math.max(0, s.x));
    const cy = Math.min(h, Math.max(0, s.y));
    if ((cx === s.x && cy === s.y) || Math.abs(cx - s.x) > tol || Math.abs(cy - s.y) > tol) return s;
    return { ...s, x: cx, y: cy };
  });
}

/** Longest a single drawn stitch may be (mm). The professional references run
 *  stitches up to ~9 mm on long straight runs (and hidden runs longer still) —
 *  a hard 5 mm cap over-split those, adding needle-downs that stiffen the
 *  fabric and slow the sew-out without any visual gain. 6.5 mm keeps the
 *  economy of long straights while staying comfortably snag-safe (and far
 *  under the 12.1 mm format encoding limits). Anything longer splits into
 *  equal sub-stitches along the same line. */
const MAX_STITCH_MM = 6.5;

/** Split any drawn run longer than {@link MAX_STITCH_MM} into equal sub-stitches.
 *  Jumps, trims, stops, and colour changes are boundaries — never split across
 *  them. The inserted points lie ON the original line, so coverage is unchanged. */
function capStitchLength(design: EngineStitch[]): EngineStitch[] {
  const out: EngineStitch[] = [];
  for (const s of design) {
    const prev = out[out.length - 1];
    if (
      prev &&
      !prev.jump &&
      !prev.trim &&
      !prev.stop &&
      !s.jump &&
      !s.trim &&
      !s.stop &&
      prev.colorId === s.colorId
    ) {
      const L = Math.hypot(s.x - prev.x, s.y - prev.y);
      if (L > MAX_STITCH_MM) {
        const n = Math.ceil(L / MAX_STITCH_MM);
        for (let k = 1; k < n; k++) {
          const t = k / n;
          out.push({ ...s, x: prev.x + (s.x - prev.x) * t, y: prev.y + (s.y - prev.y) * t });
        }
      }
    }
    out.push(s);
  }
  return out;
}

/** Two penetrations closer than this (mm) would punch the same hole. */
const COINCIDENT_EPS = 0.05;

/**
 * Drop a penetration that lands on the exact same spot as the one before it
 * (same color, neither a jump) — the needle would punch the same hole twice,
 * nesting thread and stressing the needle. These slip in where a tie cluster
 * ends on the anchor that the following run also starts on, or where a fill span
 * is narrower than the stitch spacing. Jumps and trims are always preserved.
 */
function collapseCoincident(design: EngineStitch[]): EngineStitch[] {
  const out: EngineStitch[] = [];
  for (const s of design) {
    const prev = out[out.length - 1];
    if (
      prev &&
      !prev.jump &&
      !s.jump &&
      !s.trim &&
      !s.stop && // never collapse away a machine STOP (appliqué pause)
      prev.colorId === s.colorId &&
      Math.hypot(s.x - prev.x, s.y - prev.y) < COINCIDENT_EPS
    ) {
      continue;
    }
    out.push(s);
  }
  return out;
}

/** Final safety gate (mm): two consecutive real penetrations in one contiguous
 *  same-colour run may never sit closer than this. Sub-needle spacing re-punches a
 *  thread-packed hole → pile-up → JAM/needle break. This runs over the ASSEMBLED
 *  stream — after ties, travel connectors, and length splits — the one place that
 *  catches shorts those insertion passes re-introduce (per-object filtering can't).
 *  Set AT the satin floor (0.3 mm, {@link SATIN_MIN_STITCH}) so it never clips
 *  legitimate fill/satin detail — it exists to kill the near-coincident double
 *  punches (the ~0.07 mm pair that collapse-coincident's 0.05 mm just misses) and
 *  any clustered taps, not single short stitches a tight curve genuinely needs. */
export const MIN_PENETRATION_SPACING = 0.3;

/**
 * Drop any interior penetration that lands closer than {@link MIN_PENETRATION_SPACING}
 * to the previous KEPT one within a contiguous same-colour, non-jump run. The first
 * point of a run and the last point before any boundary (jump / trim / stop / colour
 * change) are always kept, so coverage, registration, and endpoints are preserved —
 * only the dangerous in-between pile-ups are thinned.
 */
function enforceMinSpacing(design: EngineStitch[], minMm = MIN_PENETRATION_SPACING): EngineStitch[] {
  const isBoundary = (e?: EngineStitch) => !e || !!e.jump || !!e.trim || !!e.stop;
  const out: EngineStitch[] = [];
  for (let i = 0; i < design.length; i++) {
    const s = design[i];
    const prev = out[out.length - 1];
    const next = design[i + 1];
    const interior =
      prev &&
      !isBoundary(prev) &&
      !isBoundary(s) &&
      !isBoundary(next) && // never drop the last real point before a boundary
      prev.colorId === s.colorId &&
      Math.hypot(s.x - prev.x, s.y - prev.y) < minMm;
    if (interior) continue;
    out.push(s);
  }
  return out;
}

/** Inner-curve cluster floor (mm). At a tight turn the inside radius bunches
 *  penetrations closer than the general floor; leveling them to here removes the
 *  little ridge/thread-build on the inner edge a hand digitizer smooths away. */
const INNER_TURN_FLOOR = 0.5;
/** A bend sharper than this cosine (~107°) between consecutive segments is a hard
 *  inner turn (a fill row-end, a satin apex) — not a gentle curve. */
const INNER_TURN_COS = -0.3;

/**
 * Short-stitch leveling on the INSIDE of tight turns, over the assembled stream —
 * the shared-invariant version of what the satin module does per-column, now also
 * covering fills/contour/field/travel. Drop an interior penetration only where the
 * path bends hard back (sharp turn) AND both adjacent segments are shorter than
 * {@link INNER_TURN_FLOOR}: that's an inner-radius cluster, not a straight dense
 * run (satin throws / fill rows bend little, so they're left alone). Endpoints
 * before a jump/trim/stop/colour change are always kept.
 */
export function levelInnerTurns(design: EngineStitch[], minMm = INNER_TURN_FLOOR): EngineStitch[] {
  const isBoundary = (e?: EngineStitch) => !e || !!e.jump || !!e.trim || !!e.stop;
  const out: EngineStitch[] = [];
  for (let i = 0; i < design.length; i++) {
    const s = design[i];
    const prev = out[out.length - 1];
    const next = design[i + 1];
    if (
      prev &&
      next &&
      !isBoundary(prev) &&
      !isBoundary(s) &&
      !isBoundary(next) &&
      prev.colorId === s.colorId &&
      s.colorId === next.colorId
    ) {
      const ax = s.x - prev.x;
      const ay = s.y - prev.y;
      const bx = next.x - s.x;
      const by = next.y - s.y;
      const la = Math.hypot(ax, ay);
      const lb = Math.hypot(bx, by);
      if (la > 1e-6 && lb > 1e-6 && la < minMm && lb < minMm) {
        const cos = (ax * bx + ay * by) / (la * lb);
        if (cos < INNER_TURN_COS) continue; // sharp turn + short segments → level it out
      }
    }
    out.push(s);
  }
  return out;
}

/** Identify the object whose run is ending just before index `di`. */
function prevColorObj(
  drawn: { object: EmbObject; colorId: string }[],
  di: number,
): { id: string; colorId: string } {
  const prev = drawn[di - 1] ?? drawn[di];
  return prev ? { id: prev.object.id, colorId: prev.colorId } : { id: "", colorId: "" };
}

/** Append a tie/lock cluster of real penetrations to `out`. */
function pushTie(
  out: EngineStitch[],
  anchor: Point,
  toward: Point,
  owner: { id: string; colorId: string },
): void {
  for (const pt of tieStitches(anchor, toward)) {
    out.push({ x: pt.x, y: pt.y, colorId: owner.colorId, objectId: owner.id });
  }
}

let designCache: { project: Project; design: EngineStitch[] } | null = null;

/**
 * The assembled design for a project, memoized by project reference. The project
 * is replaced immutably on every edit, so this computes the design once per
 * change and shares it across every consumer (the canvas preview, design
 * validation, the exporter, the worksheet) instead of each regenerating it.
 */
export function designFor(project: Project): EngineStitch[] {
  if (designCache && designCache.project === project) return designCache.design;
  const design = generateDesign(project);
  designCache = { project, design };
  return design;
}

/** Number of actual penetrations (excludes jumps). */
export function countStitches(design: EngineStitch[]): number {
  return design.reduce((n, s) => n + (s.jump ? 0 : 1), 0);
}

/** Number of thread/color changes in the design. */
export function countColorChanges(design: EngineStitch[]): number {
  let changes = 0;
  let prev: string | null = null;
  for (const s of design) {
    if (s.colorId !== prev) {
      if (prev !== null) changes++;
      prev = s.colorId;
    }
  }
  return changes;
}
