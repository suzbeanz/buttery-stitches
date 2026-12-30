import type { Path, Point } from "../../types/project";
import { booleanOp, ringsOverlap } from "../boolean";
import { rotatePoint } from "./resample";
import { staggeredSatin } from "./satin";
import { motifById, type Motif } from "./motifs";

/** Longest single satin throw (mm) before it is split for safety. */
const MAX_THROW_MM = 7;

/**
 * Densest row spacing (mm) any fill will ever stitch — the same machine-safety
 * floor the engine applies, enforced here too so a direct caller (a test, the
 * contour fallback) can't pack thread tighter than the needle can clear.
 */
export const MIN_FILL_DENSITY = 0.3;

export interface FillOptions {
  /** mm between scan rows */
  density: number;
  /** fill direction in degrees */
  angle: number;
  /** mm between penetrations along a row (tatami stitch length) */
  stitchLength?: number;
  /**
   * Pull compensation (mm): extend each row a touch past the region edge so that,
   * after the fabric pulls the stitches in, the sewn boundary lands on the drawn
   * line instead of shy of it (docs/stitch-logic.md §6). Default 0.
   */
  pullCompMm?: number;
  /**
   * Gradient/ombré: row spacing ramps from `density` (dense edge) to
   * `density × gradient` (sparse edge) across the fill direction. >1 enables it;
   * undefined/1 = uniform tatami.
   */
  gradient?: number;
}

/** Default tatami stitch length (mm) — the spacing of holes along a row. */
export const FILL_STITCH_LENGTH = 4;

/** Even-odd ray cast: is point `p` inside the closed ring? */
function pointInRing(p: Point, ring: Path): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i];
    const b = ring[j];
    const straddles = a.y > p.y !== b.y > p.y;
    if (straddles && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** Signed polygon area (shoelace); the sign encodes winding direction. */
function signedRingArea(ring: Path): number {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

function ringArea(ring: Path): number {
  return Math.abs(signedRingArea(ring));
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function bboxOf(ring: Path): BBox {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function bboxOverlap(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

/** Whether two outlines cross or come within `mm` of each other. */
function ringsTouch(a: Path, b: Path, mm: number): boolean {
  const close = (from: Path, to: Path): boolean =>
    from.some((p) => {
      for (let i = 0, j = to.length - 1; i < to.length; j = i++) {
        const dx = to[i].x - to[j].x;
        const dy = to[i].y - to[j].y;
        const t = Math.max(0, Math.min(1, ((p.x - to[j].x) * dx + (p.y - to[j].y) * dy) / (dx * dx + dy * dy || 1e-9)));
        if (Math.hypot(to[j].x + t * dx - p.x, to[j].y + t * dy - p.y) <= mm) return true;
      }
      return false;
    });
  return close(a, b) || close(b, a) || ringsOverlap([a, b]);
}

/** Whether `outer` contains `inner` — sampled, so partial overlap (touching
 *  script letters) is NOT mistaken for containment (which only true counters are). */
function ringContains(outer: Path, inner: Path): boolean {
  const n = inner.length;
  const step = Math.max(1, Math.floor(n / 9));
  let tested = 0;
  let inside = 0;
  for (let i = 0; i < n; i += step) {
    tested++;
    if (pointInRing(inner[i], outer)) inside++;
  }
  return tested > 0 && inside === tested;
}

/** Containment depth of each ring (how many larger rings fully contain it). */
function depthsOf(rings: Path[]): number[] {
  const areas = rings.map(ringArea);
  return rings.map((r, i) => {
    let d = 0;
    rings.forEach((o, j) => {
      if (j !== i && areas[j] > areas[i] && ringContains(o, r)) d++;
    });
    return d;
  });
}

function orientRing(ring: Path, wantPositive: boolean): Path {
  const out = ring.map((p) => ({ ...p }));
  const positive = signedRingArea(ring) > 0;
  if (positive !== wantPositive) out.reverse();
  return out;
}

/**
 * Orient rings for nonzero-winding fill: outer contours (even containment depth)
 * one way and holes/counters (odd depth) the opposite way. This makes a fill
 * correct for nested counters (a/e/o) AND for OVERLAPPING contours — touching
 * script letters union cleanly instead of even-odd punching false holes where
 * they cross.
 */
export function orientByDepth(rings: Path[]): Path[] {
  const usable = rings.filter((r) => r.length >= 3);
  const d = depthsOf(usable);
  return usable.map((r, i) => orientRing(r, d[i] % 2 === 0));
}

/**
 * Split a fill's rings into connected regions with nonzero-consistent winding.
 * Outer contours (even depth) whose bounding boxes overlap are one region (a
 * connected blob, e.g. touching script letters); disjoint blobs are separate
 * regions so the assembler can jump between them. Counters attach to the
 * smallest outer that contains them.
 *
 * With `touchMm`, only outers that really come that close are one region.
 * Overlapping boxes alone made two slanted bars one "blob", and its rows sewed
 * back and forth across the open ground between them.
 */
export function splitFillRegions(rings: Path[], touchMm?: number): Path[][] {
  const usable = rings.filter((r) => r.length >= 3);
  if (usable.length === 0) return [];

  const areas = usable.map(ringArea);
  const d = depthsOf(usable);
  const bb = usable.map(bboxOf);

  const parent = usable.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const outers = usable.map((_, i) => i).filter((i) => d[i] % 2 === 0);
  for (let a = 0; a < outers.length; a++) {
    for (let b = a + 1; b < outers.length; b++) {
      if (!bboxOverlap(bb[outers[a]], bb[outers[b]]) || find(outers[a]) === find(outers[b])) continue;
      if (touchMm === undefined || ringsTouch(usable[outers[a]], usable[outers[b]], touchMm)) parent[find(outers[a])] = find(outers[b]);
    }
  }

  const outersOf = new Map<number, Path[]>();
  outers.forEach((i) => {
    const root = find(i);
    if (!outersOf.has(root)) outersOf.set(root, []);
    outersOf.get(root)!.push(orientRing(usable[i], true));
  });
  const holesOf = new Map<number, Path[]>();
  usable.forEach((r, i) => {
    if (d[i] % 2 === 0) return; // outer, handled above
    let best = -1;
    let bestArea = Infinity;
    usable.forEach((o, j) => {
      if (j !== i && d[j] % 2 === 0 && areas[j] > areas[i] && areas[j] < bestArea && ringContains(o, r)) {
        best = j;
        bestArea = areas[j];
      }
    });
    const root = best >= 0 ? find(best) : outers.length ? find(outers[0]) : -1;
    if (root >= 0 && outersOf.has(root)) {
      if (!holesOf.has(root)) holesOf.set(root, []);
      holesOf.get(root)!.push(orientRing(r, false));
    }
  });
  const result: Path[][] = [];
  for (const [root, outs] of outersOf) {
    let solids = outs;
    // Two outers in one region whose rings ACTUALLY INTERSECT (a traced shoe
    // grazing the pants) cannot sew as-is: the even-odd scanline cancels
    // their overlap, and one solid's fill collapses (a cartoon's pants sewed
    // three rows then nothing). Union such solids into clean welded outers —
    // but ONLY the solids that actually cross each other. Blanket-unioning
    // every outer swallowed a solid legitimately NESTED inside another (a
    // solid loop inside a stroke network's silhouette ring — measured on real
    // line art, an 89mm² loop vanished and its band sewed bare): a nested
    // solid crosses nothing and must keep its own ring.
    if (solids.length > 1 && ringsOverlap(solids)) {
      const parentG = solids.map((_, i) => i);
      const findG = (x: number): number => {
        while (parentG[x] !== x) {
          parentG[x] = parentG[parentG[x]];
          x = parentG[x];
        }
        return x;
      };
      for (let a = 0; a < solids.length; a++)
        for (let b = a + 1; b < solids.length; b++)
          if (ringsOverlap([solids[a], solids[b]])) parentG[findG(a)] = findG(b);
      const byGroup = new Map<number, Path[]>();
      solids.forEach((r, i) => {
        const g = findG(i);
        let arr = byGroup.get(g);
        if (!arr) byGroup.set(g, (arr = []));
        arr.push(r);
      });
      const next: Path[] = [];
      for (const group of byGroup.values()) {
        if (group.length === 1) {
          next.push(group[0]);
          continue;
        }
        let acc: Path[] = [group[0]];
        for (let k = 1; k < group.length; k++) {
          const u = booleanOp(acc, [group[k]], "union", 0.15);
          if (u.length) acc = u;
          else acc.push(group[k]); // raster failure — keep both, old behavior
        }
        const dd = depthsOf(acc);
        next.push(...acc.map((r, i) => orientRing(r, dd[i] % 2 === 0)));
      }
      solids = next;
    }
    result.push([...solids, ...(holesOf.get(root) ?? [])]);
  }
  return result;
}

function centroid(ring: Path): Point {
  let x = 0,
    y = 0;
  for (const p of ring) {
    x += p.x;
    y += p.y;
  }
  return { x: x / ring.length, y: y / ring.length };
}

/**
 * Area moments of a polygon about its OWN centroid: the area plus the central
 * second moments (∫(x-cx)² dA, ∫(y-cy)² dA, ∫(x-cx)(y-cy) dA). These are additive
 * across regions, so summing them describes the dominant SHAPE orientation of a
 * whole object regardless of how its regions are arranged in space.
 */
interface AreaMoments {
  area: number;
  mxx: number;
  myy: number;
  mxy: number;
}

function areaMoments(ring: Path): AreaMoments {
  const n = ring.length;
  if (n < 3) return { area: 0, mxx: 0, myy: 0, mxy: 0 };
  let a2 = 0; // 2·area
  let cx = 0, cy = 0;
  let ixx = 0, iyy = 0, ixy = 0;
  for (let i = 0; i < n; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % n];
    const cross = p.x * q.y - q.x * p.y;
    a2 += cross;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
    iyy += (p.x * p.x + p.x * q.x + q.x * q.x) * cross; // ∫ x² dA · 12
    ixx += (p.y * p.y + p.y * q.y + q.y * q.y) * cross; // ∫ y² dA · 12
    ixy += (p.x * q.y + 2 * p.x * p.y + 2 * q.x * q.y + q.x * p.y) * cross; // ∫ xy dA · 24
  }
  const area = a2 / 2;
  if (Math.abs(area) < 1e-9) return { area: 0, mxx: 0, myy: 0, mxy: 0 };
  cx /= 3 * a2;
  cy /= 3 * a2;
  // Central moments = raw second moment − area·centroid² (parallel-axis).
  return {
    area: Math.abs(area),
    mxx: iyy / 12 - area * cx * cx,
    myy: ixx / 12 - area * cy * cy,
    mxy: ixy / 24 - area * cx * cy,
  };
}

/** Major-axis angle (°) and elongation from combined area moments. */
function principalFromMoments(m: AreaMoments): { angleDeg: number; elongation: number } {
  if (m.area < 1e-9) return { angleDeg: 0, elongation: 1 };
  const varX = m.mxx / m.area;
  const varY = m.myy / m.area;
  const covXY = m.mxy / m.area;
  const angleDeg = (0.5 * Math.atan2(2 * covXY, varX - varY) * 180) / Math.PI;
  const mean = (varX + varY) / 2;
  const diff = Math.sqrt(((varX - varY) / 2) ** 2 + covXY * covXY);
  const lambdaMin = Math.max(0, mean - diff);
  const elongation = lambdaMin > 1e-9 ? Math.sqrt((mean + diff) / lambdaMin) : Infinity;
  return { angleDeg, elongation };
}

/**
 * The shape's principal (major) axis from its AREA second moments — the natural
 * "grain" direction a fill should flow along. Area-weighted (not vertex-counted)
 * so a curve sampled with many points doesn't skew the result.
 */
export function principalAxis(ring: Path): { angleDeg: number; elongation: number } {
  return principalFromMoments(areaMoments(ring));
}

/** Below this major/minor ratio a shape reads as roundish/square. */
const ELONGATION_THRESHOLD = 1.3;
/** Fill angle (°) for roundish shapes — off-axis so rows don't band on edges. */
const ROUND_FILL_ANGLE = 45;

/** Candidate scan angles tried by the fewest-fragments search (16 is standard). */
const ANGLE_STEPS = 16;
/** Row spacing (mm) for the fragment search — coarse; only relative counts matter. */
const FRAG_ROW_MM = 2.0;

/** Turn a base grain (angle + elongation) into a fill angle with the user offset. */
function grainToFillAngle(
  angleDeg: number,
  elongation: number,
  offsetDeg: number,
): number {
  return (elongation >= ELONGATION_THRESHOLD ? angleDeg : ROUND_FILL_ANGLE) + offsetDeg;
}

/**
 * ONE coherent fill angle for an entire multi-region object. Two criteria, in
 * order: (1) the "fewest fragments" rule — of the candidate scan angles, the
 * one whose rows BREAK the least across concavities wins, because every break is a
 * start/stop/travel; (2) for the many angles that tie (every convex shape splits
 * zero rows at every angle), the shape's dominant GRAIN decides — elongated shapes
 * flow along their long axis, round/square shapes take an off-axis 45° so rows
 * never align with a straight edge and band. All regions share the one angle so the
 * object reads as a single piece, not a patchwork of differently-angled blobs.
 */
export function autoFillAngleForRegions(regions: Path[][], offsetDeg = 0): number {
  // Orient each region once (containment-correct winding), and accumulate area
  // moments for the grain tiebreak.
  const oriented: Path[][] = [];
  const total: AreaMoments = { area: 0, mxx: 0, myy: 0, mxy: 0 };
  for (const region of regions) {
    const o = orientByDepth(region);
    if (o.length === 0 || o[0].length < 3) continue;
    oriented.push(o);
    const m = areaMoments(o[0]);
    total.area += m.area;
    total.mxx += m.mxx;
    total.myy += m.myy;
    total.mxy += m.mxy;
  }
  if (oriented.length === 0 || total.area < 1e-9) return offsetDeg;
  const { angleDeg, elongation } = principalFromMoments(total);
  // The grain (legacy criterion): elongated shapes flow along their major axis,
  // round shapes take 45°. Kept EXACT so convex/organic shapes are unchanged.
  const grain = grainToFillAngle(angleDeg, elongation, 0);

  // Candidate scan angles: 16 even steps (16 is the standard count) plus the exact grain.
  const candidates = [grain];
  for (let k = 0; k < ANGLE_STEPS; k++) candidates.push((k * 180) / ANGLE_STEPS);
  const scored = candidates.map((a) => ({ a, splits: fillSplitsAt(oriented, a) }));
  const minSplits = Math.min(...scored.map((x) => x.splits));

  // The grain is the aesthetic choice (stitches flow along the form), so KEEP it
  // unless it fragments a lot worse than the best angle — only then is dodging the
  // breaks (a U's notch, an E's prongs) worth turning the grain. This leaves convex
  // and gently-organic shapes (a wavy tube) on their grain, and rescues the shapes
  // a single grain angle would shred.
  const grainSplits = fillSplitsAt(oriented, grain);
  if (grainSplits <= minSplits * 1.5 + 2) return grain + offsetDeg;

  // Override warranted: among the angles within reach of the fewest splits, take
  // the one nearest the grain (least visual departure for the same break savings).
  const tol = Math.max(1, Math.round(minSplits * 0.1));
  let best = grain;
  let bestDist = Infinity;
  for (const { a, splits } of scored) {
    if (splits > minSplits + tol) continue;
    const d = angularDistMod180(a, grain);
    if (d < bestDist) {
      bestDist = d;
      best = a;
    }
  }
  return best + offsetDeg;
}

/** Smallest angle between two fill directions (a line, so mod 180°). */
function angularDistMod180(a: number, b: number): number {
  const d = (((a - b) % 180) + 180) % 180;
  return Math.min(d, 180 - d);
}

/**
 * Concavity SPLITS when the (pre-oriented) regions are scanned at `angleDeg`:
 * Σ over rows of (spans − 1). Zero for any convex shape at every angle; positive
 * where rows break across a notch/hole. Minimizing this is the fewest-fragments
 * criterion — fewer breaks ⇒ fewer starts, stops, and travels. Rows are sampled
 * coarsely (relative counts are all that matter) to keep the 17-angle search cheap.
 */
function fillSplitsAt(orientedRegions: Path[][], angleDeg: number): number {
  let splits = 0;
  for (const region of orientedRegions) {
    const pivot = centroid(region[0]);
    const rr = region.map((r) => r.map((p) => rotatePoint(p, -angleDeg, pivot)));
    let minY = Infinity;
    let maxY = -Infinity;
    for (const r of rr) {
      for (const p of r) {
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    for (let y = minY + FRAG_ROW_MM / 2; y <= maxY; y += FRAG_ROW_MM) {
      const n = rowSpans(rr, y).length;
      if (n > 1) splits += n - 1;
    }
  }
  return splits;
}

/**
 * The fill angle a single region wants (docs/stitch-logic.md §3/#4): elongated
 * shapes flow along their grain (the major axis) so stitches follow the form;
 * roundish or square shapes use an off-axis 45° so rows never align with a
 * straight edge and band. `offsetDeg` (the user's Angle field) nudges either.
 */
export function autoFillAngle(rings: Path[], offsetDeg = 0): number {
  return autoFillAngleForRegions([rings], offsetDeg);
}

/**
 * Nonzero-winding spans of the horizontal line `y` across all rings. The rings
 * must be consistently wound (run them through `orientByDepth`): a span is open
 * where the running winding number is non-zero, so counters cut out and
 * overlapping outers merge.
 */
function rowSpans(rings: Path[], y: number): [number, number][] {
  const crossings: { x: number; dir: number }[] = [];
  for (const ring of rings) {
    const m = ring.length;
    for (let i = 0; i < m; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % m];
      // Half-open test avoids counting a shared vertex twice.
      if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
        const t = (y - a.y) / (b.y - a.y);
        crossings.push({ x: a.x + t * (b.x - a.x), dir: b.y > a.y ? 1 : -1 });
      }
    }
  }
  crossings.sort((p, q) => p.x - q.x);
  const spans: [number, number][] = [];
  let wind = 0;
  let startX = 0;
  for (const c of crossings) {
    const prev = wind;
    wind += c.dir;
    if (prev === 0 && wind !== 0) startX = c.x;
    else if (prev !== 0 && wind === 0) spans.push([startX, c.x]);
  }
  return spans;
}

/**
 * Cross-row penetration-stagger coherence — the circular resultant of
 * adjacent-row (position-ordered) phase steps of a fill's interior
 * penetrations: 1 for an exactly repeating brick, ~0 for random phase.
 * Measured over six decoded commercial reference designs: 0.74–0.86 aggregated
 * per design (turned fills included), ~0.99 in the cleanest straight-tatami
 * blocks — the woven look this engine targets. Our fills measured 0.49–0.83 on
 * the same statistic — the visible difference between a woven tatami texture
 * and penetration noise ("scraggly" fills). Coherence at this bar is only
 * reachable when the stagger is a clean repeating brick on a region-global
 * lattice — no per-row jitter, no per-span anchoring.
 */
export const PRO_TATAMI_STAGGER_COHERENCE = 0.94;

/**
 * Row stagger as a fraction of one stitch: a clean 1/4-brick (0, ¼, ½, ¾ over
 * four rows — the pro default, vs a 1/2 brick that repeats every two rows and
 * can moiré). Measured on the commercial reference corpus, the brick repeats
 * EXACTLY ({@link PRO_TATAMI_STAGGER_COHERENCE}): the references carry no
 * per-row jitter — a jittered brick reads as noise, the exact brick reads as
 * the woven texture. (An earlier ±0.1-stitch deterministic jitter here was the
 * largest measured regularity gap between our fills and the references.)
 */
function staggerOffset(k: number): number {
  return (((k % 4) + 4) % 4) / 4;
}

/** Keep the last interior penetration at least this far (mm) from a row's exact
 *  end. The end point IS the region boundary crossing (plus pull comp); when an
 *  interior grid point crowds it, the machine-safety short-stitch merge eats the
 *  boundary penetration and the row retracts inside the shape — on any edge
 *  oblique to the rows that alternates per row and sews as a serrated
 *  silhouette (the wave-2 corpus renders). Sliding the crowding grid point back
 *  keeps every segment ≤ the stitch length AND the boundary point safely clear
 *  of the merge floor (MIN_STITCH_LENGTH in resample.ts). A hair above that
 *  0.5mm floor — the row is built in a rotated frame, and an exactly-0.5mm
 *  segment lands a rounding hair under the floor after rotating back. */
export const ROW_END_CLEARANCE_MM = 0.55;

/**
 * Penetrations across one row span. Interior penetrations sit on a
 * REGION-GLOBAL lattice `n·spacing + phase` (in the region's rotated frame),
 * NOT on a grid restarted from each span's boundary crossing: a span-anchored
 * grid drifts with the boundary from row to row, which scrambles the brick
 * stagger into penetration noise wherever an edge is oblique or curved (and
 * de-phases neighbouring boustrophedon cells against each other). The global
 * lattice is what makes the split pattern read as one woven texture across the
 * whole region — the coherence the commercial references measure at
 * {@link PRO_TATAMI_STAGGER_COHERENCE}. Boundary crossings still land exactly
 * on the span ends; a lattice point crowding either end slides to the
 * end-clearance (or is dropped when the span is too short to hold it), so the
 * short-stitch merge can never eat the boundary penetration.
 */
function alongRow(x0: number, x1: number, y: number, spacing: number, phase: number): Point[] {
  const pts: Point[] = [{ x: x0, y }];
  // First lattice point at least the end-clearance inside the span start; one
  // that falls closer slides OUT to the clearance (staying on-lattice for the
  // rest of the row), mirroring the end-side rule below.
  let x = phase + Math.ceil((x0 - phase) / spacing - 1e-9) * spacing;
  if (x < x0 + ROW_END_CLEARANCE_MM) {
    const slid = x0 + ROW_END_CLEARANCE_MM;
    // Keep the slid point only when it stays clear of BOTH the next lattice
    // point and the span end (otherwise the span is too short to hold it).
    if (x + spacing - slid >= ROW_END_CLEARANCE_MM && slid < x1 - 1e-6) {
      pts.push({ x: slid, y });
    }
    x += spacing;
  }
  while (x < x1 - 1e-6) {
    pts.push({ x, y });
    x += spacing;
  }
  if (x1 - x0 > 1e-6) {
    // A last interior point crowding the end slides back to the clearance (or
    // is dropped when the row is too short to hold both).
    if (pts.length > 1 && x1 - pts[pts.length - 1].x < ROW_END_CLEARANCE_MM) {
      const back = x1 - ROW_END_CLEARANCE_MM;
      const prevX = pts.length > 2 ? pts[pts.length - 2].x : x0;
      if (back > prevX + 1e-6) pts[pts.length - 1].x = back;
      else pts.pop();
    }
    pts.push({ x: x1, y });
  }
  return pts;
}

/**
 * Tatami fill: lay parallel rows at `angle`, spaced `density` mm, clipped to the
 * region (with holes). Rows run in a serpentine so travel between them is short,
 * and alternate rows are phase-shifted so needle holes don't line up — the
 * classic brick pattern that keeps a fill looking smooth instead of ribbed.
 *
 * Returns an ordered list of penetrations in millimeters.
 */
export function tatamiFill(rings: Path[], opts: FillOptions): Path {
  // Orient for nonzero winding so counters cut and overlapping outers merge.
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return [];
  const spacing = opts.stitchLength ?? FILL_STITCH_LENGTH;
  const density = Math.max(MIN_FILL_DENSITY, opts.density);

  // Work in a rotated frame where rows are horizontal.
  const pivot = centroid(oriented[0]);
  const rrings = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));

  // Span the whole region (every ring), not just the first.
  let minY = Infinity,
    maxY = -Infinity;
  for (const ring of rrings) {
    for (const p of ring) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }

  // Extend each row a touch past the edge for pull compensation, capped so a tiny
  // span can't be pushed inside-out.
  const comp = Math.max(0, opts.pullCompMm ?? 0);

  // Gradient/ombré: row spacing ramps from `density` (dense) to density×gradient
  // (sparse) across the shape, so the fill reads light→heavy.
  const grad = Math.max(1, opts.gradient ?? 1);
  const spanY = maxY - minY;
  const stepAt = (y: number) =>
    grad === 1 || spanY <= 0 ? density : density * (1 + (grad - 1) * ((y - minY) / spanY));

  const rotated: Point[] = [];
  let k = 0;
  for (let y = minY + density / 2; y <= maxY; y += stepAt(y), k++) {
    const spans = rowSpans(rrings, y);
    if (spans.length === 0) continue;
    const phase = staggerOffset(k) * spacing;
    const rowPts: Point[] = [];
    for (const [x0, x1] of spans) {
      const c = Math.min(comp, (x1 - x0) / 2);
      rowPts.push(...alongRow(x0 - c, x1 + c, y, spacing, phase));
    }
    if (k % 2 === 1) rowPts.reverse(); // serpentine
    rotated.push(...rowPts);
  }

  // Back to the original orientation.
  return rotated.map((p) => rotatePoint(p, opts.angle, pivot));
}

// ---------------------------------------------------------------------------
// Boustrophedon (concavity-aware) tatami
//
// Simple scanline tatami snakes one serpentine across the whole region. On a
// CONCAVE shape (a wavy tube, a U, a crescent) a scan row breaks into several
// spans and the serpentine bridges the gap between them with a straight stitch —
// which slashes across the notch, OUTSIDE the silhouette. The fix is the classic
// boustrophedon cellular decomposition: split the region into cells at the rows
// where the scanline connectivity changes (a span splits or merges), fill each
// cell with its own clean serpentine, then connect the cells along a path that
// stays INSIDE the region. A connector that would leave the shape is rerouted as
// a geodesic that hugs the boundary; if that detour is too long, the run is
// broken so the assembler trims and jumps instead of traveling forever.
// ---------------------------------------------------------------------------

/** How long (mm) an inside detour between two cells may get before we'd rather
 *  cut the thread and jump (the run is split so the assembler trims). A connector
 *  that stays inside travels OVER already-stitched fill, where the thread sinks in
 *  and hides — so we keep the whole connected region on one continuous thread for
 *  generous detours, and only cut when the inside route is truly long (a deep,
 *  narrow notch where traveling all the way around wastes thread). */
const DETOUR_MAX_MM = 50;

/** Max simplified boundary vertices before the inside-routing visibility graph is
 *  skipped (its build is O(V²)); a region this fragmented routes via break/trim
 *  instead, keeping generation interactive. */
const ROUTER_MAX_VERTS = 160;

/** How far (mm) a scan span's end may shift between adjacent rows before the cell
 *  is split. A smooth or steep edge nudges the end a fraction of a millimetre per
 *  row; only a near-horizontal turn (an L's foot, a T's arms) jumps further, and
 *  that is exactly where a single-cell serpentine would slash across the notch. */
const CELL_SPLIT_JUMP_MM = 3;

interface CellRow {
  y: number;
  k: number; // global row index (drives the shared brick stagger)
  x0: number;
  x1: number;
}

const hyp = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/** Nonzero-winding inside test over consistently-wound rings. */
function windingNonzero(p: Point, rings: Path[]): boolean {
  let w = 0;
  for (const r of rings) {
    const n = r.length;
    for (let i = 0; i < n; i++) {
      const a = r[i];
      const b = r[(i + 1) % n];
      const cr = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
      if (a.y <= p.y) {
        if (b.y > p.y && cr > 0) w++;
      } else if (b.y <= p.y && cr < 0) w--;
    }
  }
  return w !== 0;
}

/** Do OPEN segments a→b and c→d cross properly (not merely touch / run collinear)? */
function properCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const o = (p: Point, q: Point, r: Point) =>
    Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  const o1 = o(a, b, c);
  const o2 = o(a, b, d);
  const o3 = o(c, d, a);
  const o4 = o(c, d, b);
  return o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4;
}

/** Is the whole straight segment a→b inside the region (no boundary crossing and
 *  its midpoint inside)? The visibility predicate for the geodesic router. */
function segInsideRegion(a: Point, b: Point, rings: Path[]): boolean {
  for (const r of rings) {
    const n = r.length;
    for (let i = 0; i < n; i++) {
      if (properCross(a, b, r[i], r[(i + 1) % n])) return false;
    }
  }
  return windingNonzero({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, rings);
}

/** Douglas–Peucker simplification of a ring (kept closed). Coarsens a densely
 *  traced outline to a handful of significant vertices for routing — faithful to
 *  within `tol` mm, including the reflex vertices that define a concavity, so a
 *  path routed inside the simplified polygon stays inside the true one. */
function simplifyRing(ring: Path, tol: number): Path {
  if (ring.length <= 3) return ring.slice();
  const keep = new Array(ring.length).fill(false);
  keep[0] = keep[ring.length - 1] = true;
  const stack: [number, number][] = [[0, ring.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [lo, hi] = stack.pop()!;
    const a = ring[lo];
    const b = ring[hi];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const L2 = dx * dx + dy * dy || 1;
    let far = -1;
    let fd = tol2;
    for (let i = lo + 1; i < hi; i++) {
      const t = ((ring[i].x - a.x) * dx + (ring[i].y - a.y) * dy) / L2;
      const cx = a.x + t * dx - ring[i].x;
      const cy = a.y + t * dy - ring[i].y;
      const d = cx * cx + cy * cy;
      if (d > fd) {
        fd = d;
        far = i;
      }
    }
    if (far >= 0) {
      keep[far] = true;
      stack.push([lo, far], [far, hi]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}

/** A reusable visibility graph over a region's (simplified) vertices, so the
 *  geodesic router builds the expensive all-pairs structure ONCE per region and
 *  each connector query just attaches its two endpoints. */
interface Router {
  rings: Path[]; // simplified rings (also the obstacle edges for visibility)
  verts: Point[];
  adj: { to: number; w: number }[][];
}

function buildRouter(simp: Path[]): Router {
  const verts: Point[] = [];
  for (const r of simp) for (const p of r) verts.push(p);
  const N = verts.length;
  const adj: { to: number; w: number }[][] = Array.from({ length: N }, () => []);
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      if (segInsideRegion(verts[i], verts[j], simp)) {
        const w = hyp(verts[i], verts[j]);
        adj[i].push({ to: j, w });
        adj[j].push({ to: i, w });
      }
    }
  }
  return { rings: simp, verts, adj };
}

/** Shortest path a→b that stays inside the region, over the cached visibility
 *  graph. Returns the waypoints (including a and b), or null if unreachable. */
function routeInside(a: Point, b: Point, router: Router): Point[] | null {
  if (segInsideRegion(a, b, router.rings)) return [a, b];
  const { verts, adj, rings } = router;
  const N = verts.length;
  const A = N;
  const B = N + 1;
  const all = [...verts, a, b];
  const g: { to: number; w: number }[][] = adj.map((l) => l.slice());
  g.push([], []);
  for (let i = 0; i < N; i++) {
    if (segInsideRegion(a, verts[i], rings)) {
      const w = hyp(a, verts[i]);
      g[A].push({ to: i, w });
      g[i].push({ to: A, w });
    }
    if (segInsideRegion(b, verts[i], rings)) {
      const w = hyp(b, verts[i]);
      g[B].push({ to: i, w });
      g[i].push({ to: B, w });
    }
  }
  const M = N + 2;
  const dist = new Array(M).fill(Infinity);
  const prev = new Array(M).fill(-1);
  const done = new Array(M).fill(false);
  dist[A] = 0;
  for (let it = 0; it < M; it++) {
    let u = -1;
    let bd = Infinity;
    for (let i = 0; i < M; i++) {
      if (!done[i] && dist[i] < bd) {
        bd = dist[i];
        u = i;
      }
    }
    if (u < 0 || u === B) break;
    done[u] = true;
    for (const { to, w } of g[u]) {
      if (dist[u] + w < dist[to]) {
        dist[to] = dist[u] + w;
        prev[to] = u;
      }
    }
  }
  if (!isFinite(dist[B])) return null;
  const path: Point[] = [];
  for (let c = B; c !== -1; c = prev[c]) path.push(all[c]);
  path.reverse();
  return path;
}

/** Nudge a point to just INSIDE the region if it sits outside (a row end carries a
 *  hair of pull-comp past the edge). Projects onto the nearest boundary edge and
 *  steps in along the interior normal, so connector routing has a valid anchor. */
function clampInside(p: Point, rings: Path[]): Point {
  if (windingNonzero(p, rings)) return p;
  let best = p;
  let bestD = Infinity;
  let nx = 0;
  let ny = 0;
  for (const r of rings) {
    const n = r.length;
    for (let i = 0; i < n; i++) {
      const a = r[i];
      const b = r[(i + 1) % n];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const L2 = dx * dx + dy * dy;
      let t = L2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = a.x + t * dx;
      const qy = a.y + t * dy;
      const d = (qx - p.x) ** 2 + (qy - p.y) ** 2;
      if (d < bestD) {
        bestD = d;
        best = { x: qx, y: qy };
        const il = Math.hypot(dx, dy) || 1;
        nx = -dy / il;
        ny = dx / il;
      }
    }
  }
  const eps = 0.35;
  const inA = { x: best.x + nx * eps, y: best.y + ny * eps };
  if (windingNonzero(inA, rings)) return inA;
  const inB = { x: best.x - nx * eps, y: best.y - ny * eps };
  return windingNonzero(inB, rings) ? inB : best;
}

/** Every leg of a polyline stays inside the (true) region. */
function allLegsInside(path: Point[], rings: Path[]): boolean {
  for (let i = 1; i < path.length; i++) {
    if (!segInsideRegion(path[i - 1], path[i], rings)) return false;
  }
  return true;
}

/** Length of a polyline. */
function pathLength(path: Point[]): number {
  let s = 0;
  for (let i = 1; i < path.length; i++) s += hyp(path[i - 1], path[i]);
  return s;
}

/** Subdivide a polyline so no segment exceeds `maxLen` (keeps connectors stitched
 *  at a safe length and below the engine's travel-split threshold). */
function subdivide(path: Point[], maxLen: number): Point[] {
  if (path.length < 2) return path.slice();
  const out: Point[] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const n = Math.max(1, Math.ceil(hyp(a, b) / maxLen));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

/**
 * Split the region's scan rows into boustrophedon cells. A cell is a stack of
 * single spans over consecutive rows connected one-to-one; the moment a span
 * splits into two (or two merge into one) the involved cells close and fresh
 * cells open, so each cell is a simple, convex-in-x strip with no internal notch.
 */
function buildCells(rows: { y: number; k: number; spans: [number, number][] }[]): CellRow[][] {
  const cells: CellRow[][] = [];
  let open: { cell: number; x0: number; x1: number }[] = [];
  for (const row of rows) {
    const spans = row.spans;
    const next: { cell: number; x0: number; x1: number }[] = [];
    if (open.length === 0) {
      for (const [x0, x1] of spans) {
        const ci = cells.push([{ y: row.y, k: row.k, x0, x1 }]) - 1;
        next.push({ cell: ci, x0, x1 });
      }
      open = next;
      continue;
    }
    const O = open.length;
    const M = spans.length;
    // Union-find over open spans (0..O-1) and new spans (O..O+M-1) by x-overlap.
    const par = Array.from({ length: O + M }, (_, i) => i);
    const find = (x: number): number => {
      while (par[x] !== x) x = par[x] = par[par[x]];
      return x;
    };
    for (let i = 0; i < O; i++) {
      for (let j = 0; j < M; j++) {
        if (open[i].x0 <= spans[j][1] && spans[j][0] <= open[i].x1) par[find(i)] = find(O + j);
      }
    }
    const comps = new Map<number, { opens: number[]; news: number[] }>();
    const comp = (root: number) => {
      let c = comps.get(root);
      if (!c) comps.set(root, (c = { opens: [], news: [] }));
      return c;
    };
    for (let i = 0; i < O; i++) comp(find(i)).opens.push(i);
    for (let j = 0; j < M; j++) comp(find(O + j)).news.push(j);
    for (const { opens, news } of comps.values()) {
      if (news.length === 0) continue; // a cell pinches out (region ends here)
      if (opens.length === 1 && news.length === 1) {
        const j = news[0];
        const op = open[opens[0]];
        // Continue the same cell only if the span lines up with the row above.
        // If an end JUMPS — the boundary turns nearly horizontal, as at an L's
        // notch or a T's arms — the cell's serpentine would slash a stray thread
        // from the narrow row straight across to the far end of the wide one. Start
        // a fresh cell there instead, so the two are joined by an inside-routed
        // connector (or trimmed) rather than a bare diagonal.
        const jump = Math.max(Math.abs(spans[j][0] - op.x0), Math.abs(spans[j][1] - op.x1));
        if (jump <= CELL_SPLIT_JUMP_MM) {
          const ci = op.cell;
          cells[ci].push({ y: row.y, k: row.k, x0: spans[j][0], x1: spans[j][1] });
          next.push({ cell: ci, x0: spans[j][0], x1: spans[j][1] });
          continue;
        }
        const ci = cells.push([{ y: row.y, k: row.k, x0: spans[j][0], x1: spans[j][1] }]) - 1;
        next.push({ cell: ci, x0: spans[j][0], x1: spans[j][1] });
      } else {
        // Split / merge / new lobe → each new span starts a fresh cell.
        for (const j of news) {
          const ci = cells.push([{ y: row.y, k: row.k, x0: spans[j][0], x1: spans[j][1] }]) - 1;
          next.push({ cell: ci, x0: spans[j][0], x1: spans[j][1] });
        }
      }
    }
    open = next;
  }
  return cells;
}

/** Serpentine-fill one cell (its rows are already a clean single-span stack). */
function fillCell(cell: CellRow[], spacing: number, comp: number): Point[] {
  const pts: Point[] = [];
  cell.forEach((row, li) => {
    const c = Math.min(comp, (row.x1 - row.x0) / 2);
    const rp = alongRow(row.x0 - c, row.x1 + c, row.y, spacing, staggerOffset(row.k) * spacing);
    if (li % 2 === 1) rp.reverse(); // serpentine within the cell
    for (const p of rp) pts.push(p);
  });
  return pts;
}

/**
 * Order the cells for short travel and stitch them into runs. Consecutive cells
 * are joined by a connector that stays inside the region: a straight hop when
 * that's already inside, otherwise a boundary-hugging geodesic. When even the
 * geodesic is longer than {@link DETOUR_MAX_MM}, the run is broken (a new run
 * begins) so the assembler trims and jumps rather than over-travel.
 */
function orderAndConnect(fills: Point[][], rings: Path[], spacing: number): Point[][] {
  const live = fills.filter((f) => f.length > 0);
  const N = live.length;
  if (N === 0) return [];
  const used = new Array(N).fill(false);
  const runs: Point[][] = [];
  let cur: Point[] | null = null;
  let curEnd: Point | null = null;
  // The geodesic router is expensive to build (O(V²) visibility), so create it
  // once and only if a connector actually needs routing (convex shapes never do).
  // On a heavily fragmented region (many holes — e.g. a traced fur fill riddled
  // with detail-stroke counters) the vertex count explodes, so we cap it: past the
  // limit, skip inside-routing and let those connectors break (the assembler's
  // coverage router still buries any that stay hidden). Keeps generation fast.
  let router: Router | null = null;
  let routerTried = false;
  const getRouter = (): Router | null => {
    if (routerTried) return router;
    routerTried = true;
    const simp = rings.map((r) => simplifyRing(r, 0.5));
    const verts = simp.reduce((n, r) => n + r.length, 0);
    if (verts <= ROUTER_MAX_VERTS) router = buildRouter(simp);
    return router;
  };

  const start = (pts: Point[]) => pts[0];
  const end = (pts: Point[]) => pts[pts.length - 1];

  for (let iter = 0; iter < N; iter++) {
    let bi = -1;
    let brev = false;
    if (curEnd === null) {
      // First cell: the topmost one (smallest y endpoint), filled forward.
      let by = Infinity;
      for (let i = 0; i < N; i++) {
        const y = Math.min(start(live[i]).y, end(live[i]).y);
        if (y < by) {
          by = y;
          bi = i;
        }
      }
    } else {
      let bc = Infinity;
      for (let i = 0; i < N; i++) {
        if (used[i]) continue;
        const ds = hyp(curEnd, start(live[i]));
        const de = hyp(curEnd, end(live[i]));
        if (ds < bc) {
          bc = ds;
          bi = i;
          brev = false;
        }
        if (de < bc) {
          bc = de;
          bi = i;
          brev = true;
        }
      }
    }
    if (bi < 0) break;
    used[bi] = true;
    const pts = brev ? live[bi].slice().reverse() : live[bi];

    if (curEnd === null) {
      cur = pts.slice();
      runs.push(cur);
      curEnd = end(pts);
      continue;
    }
    const s = start(pts);
    let connector: Point[] | null = null;
    if (segInsideRegion(curEnd, s, rings)) {
      connector = subdivide([curEnd, s], spacing);
    } else {
      // Route between anchors nudged inside (row ends carry a little pull-comp past
      // the edge, which would leave the geodesic with no valid inside start/goal).
      const rt = getRouter();
      if (rt) {
        const a = clampInside(curEnd, rt.rings);
        const b = clampInside(s, rt.rings);
        const geo = routeInside(a, b, rt);
        // The geodesic is found on the SIMPLIFIED rings (fast); verify it against the
        // TRUE rings before trusting it. A coarse simplification can shortcut across a
        // narrow concavity, so any leg that isn't genuinely inside means we'd rather
        // trim than risk a slash.
        if (geo && pathLength(geo) <= DETOUR_MAX_MM && allLegsInside(geo, rings)) {
          connector = subdivide([curEnd, ...geo, s], spacing);
        }
      }
    }
    if (connector) {
      for (let i = 1; i < connector.length - 1; i++) cur!.push(connector[i]); // interior waypoints
      for (const p of pts) cur!.push(p);
      curEnd = end(pts);
    } else {
      // Too far to travel cleanly inside → break the run (assembler trims/jumps).
      cur = pts.slice();
      runs.push(cur);
      curEnd = end(pts);
    }
  }
  return runs;
}

/**
 * Concavity-aware tatami: same parallel rows as {@link tatamiFill}, but laid as
 * boustrophedon cells joined by inside-staying connectors, so a wavy or notched
 * shape fills without the serpentine ever slashing a stray thread across open
 * fabric. Returns one or more RUNS (continuous stitch paths); the caller jumps
 * between them. For the common convex shape this is a single run identical to
 * `tatamiFill`. (Uniform density only — gradient/ombré uses `tatamiFill`.)
 */
export function tatamiConcaveRuns(rings: Path[], opts: FillOptions): Point[][] {
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return [];
  const spacing = opts.stitchLength ?? FILL_STITCH_LENGTH;
  const density = Math.max(MIN_FILL_DENSITY, opts.density);
  const comp = Math.max(0, opts.pullCompMm ?? 0);

  const pivot = centroid(oriented[0]);
  const rr = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));

  let minY = Infinity;
  let maxY = -Infinity;
  for (const r of rr) {
    for (const p of r) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const rows: { y: number; k: number; spans: [number, number][] }[] = [];
  let k = 0;
  for (let y = minY + density / 2; y <= maxY; y += density, k++) {
    const spans = rowSpans(rr, y);
    if (spans.length) rows.push({ y, k, spans });
  }
  if (rows.length === 0) return [];

  const cells = buildCells(rows);
  const fills = cells.map((c) => fillCell(c, spacing, comp));
  const runs = orderAndConnect(fills, rr, spacing);

  return runs.map((run) => run.map((p) => rotatePoint(p, opts.angle, pivot)));
}

/**
 * Multi-blend (ombré of two threads): lay the same tatami grid, but assign each
 * ROW to colour A or colour B by its position across the blend axis, so the fill
 * fades from A to B. Color B's share of the rows ramps 0→1 across the shape via
 * 1-D error diffusion (deterministic, evenly spaced — no randomness), and the
 * two colours together make a full-density fill. Returned as two separate
 * penetration paths so the machine sews all of A, changes thread once, then B.
 */
export function multiBlendFill(rings: Path[], opts: FillOptions): { a: Path; b: Path } {
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return { a: [], b: [] };
  const spacing = opts.stitchLength ?? FILL_STITCH_LENGTH;
  const density = Math.max(MIN_FILL_DENSITY, opts.density);
  const pivot = centroid(oriented[0]);
  const rrings = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));

  let minY = Infinity;
  let maxY = -Infinity;
  for (const ring of rrings) for (const p of ring) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanY = maxY - minY;
  const comp = Math.max(0, opts.pullCompMm ?? 0);

  const rowsA: Point[][] = [];
  const rowsB: Point[][] = [];
  let acc = 0; // error-diffusion accumulator for colour B's row share
  let k = 0;
  for (let y = minY + density / 2; y <= maxY; y += density, k++) {
    const spans = rowSpans(rrings, y);
    if (spans.length === 0) continue;
    const phase = staggerOffset(k) * spacing;
    const rowPts: Point[] = [];
    for (const [x0, x1] of spans) {
      const c = Math.min(comp, (x1 - x0) / 2);
      rowPts.push(...alongRow(x0 - c, x1 + c, y, spacing, phase));
    }
    const t = spanY > 0 ? (y - minY) / spanY : 0; // 0 at A end, 1 at B end
    acc += t;
    const toB = acc >= 1;
    if (toB) acc -= 1;
    (toB ? rowsB : rowsA).push(rowPts);
  }

  // Serpentine each colour's own rows (short travel between them) and rotate back.
  const flatten = (rows: Point[][]): Path => {
    const out: Point[] = [];
    rows.forEach((row, i) => out.push(...(i % 2 === 1 ? [...row].reverse() : row)));
    return out.map((p) => rotatePoint(p, opts.angle, pivot));
  };
  return { a: flatten(rowsA), b: flatten(rowsB) };
}

/**
 * Column (satin) fill: like tatami, but each scan row emits only the two span
 * edges as a zig-zag throw across the shape. That gives the smooth, shiny satin
 * look used for lettering. Best for narrow strokes (text); broad areas should
 * use tatamiFill. Density is the row spacing (a satin's stitch spacing).
 */
export function columnSatinFill(rings: Path[], opts: FillOptions): Path {
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return [];
  const density = Math.max(MIN_FILL_DENSITY, opts.density);

  const pivot = centroid(oriented[0]);
  const rrings = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));

  let minY = Infinity,
    maxY = -Infinity;
  for (const ring of rrings) {
    for (const p of ring) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }

  const pairs: [Point, Point][] = [];
  let k = 0;
  for (let y = minY + density / 2; y <= maxY; y += density, k++) {
    const spans = rowSpans(rrings, y);
    if (spans.length === 0) continue;
    // Alternate the leading edge each row so consecutive throws chain into a
    // continuous zig-zag column (the satin).
    for (const [x0, x1] of spans) {
      pairs.push(k % 2 === 0 ? [{ x: x0, y }, { x: x1, y }] : [{ x: x1, y }, { x: x0, y }]);
    }
  }
  // Split throws wider than a safe length (staggered split satin) before rotating.
  return staggeredSatin(pairs, MAX_THROW_MM).map((p) => rotatePoint(p, opts.angle, pivot));
}

/** Even-odd point-in-region over consistently-wound rings. */
function pointInRingsEO(p: Point, rings: Path[]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i];
      const b = ring[j];
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
        inside = !inside;
      }
    }
  }
  return inside;
}

/** Squared distance from point p to segment a→b. */
function distSqToSeg(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = a.x + t * dx - p.x;
  const cy = a.y + t * dy - p.y;
  return cx * cx + cy * cy;
}

/**
 * Remove fill penetrations that fall within `distMm` of any carve curve — a
 * TRUE-relief carve: the needle skips the carved lines, leaving un-penetrated
 * grooves the surrounding stitches float over. The fill stays one continuous
 * path (a short float spans each thin groove), so it sews safely. Carving reads
 * best where curves cross the rows; a curve running ALONG a row leaves a longer
 * float that the safety splitter may re-stitch (graceful, just less relief).
 */
export function carvePoints(points: Path, curves: Path[], distMm: number): Path {
  if (curves.length === 0) return points;
  const d2 = distMm * distMm;
  // Prune curve segments to those near the fill bbox is overkill here; the curve
  // set is already region-local (tiled motifs), so a direct test is fine.
  const segs: [Point, Point][] = [];
  for (const c of curves) for (let i = 1; i < c.length; i++) segs.push([c[i - 1], c[i]]);
  return points.filter((p) => {
    for (const [a, b] of segs) if (distSqToSeg(p, a, b) <= d2) return false;
    return true;
  });
}

export interface MotifRunOptions {
  motifId: string;
  /** motif cell width in mm. */
  sizeMm: number;
  /** spacing between repeats as a multiple of the cell width (default 1.05). */
  spacingMul?: number;
}

/**
 * Repeat a motif ALONG a path (a decorative motif run / e-stitch): walk the path
 * by arc length and stamp the motif at each step, rotated to the local tangent.
 * Returns one run per motif stroke; the assembler connects them.
 */
export function motifRunAlong(path: Path, opts: MotifRunOptions): Path[] {
  if (path.length < 2) return [];
  const motif: Motif = motifById(opts.motifId);
  const scale = Math.max(0.1, opts.sizeMm) / motif.w;
  const cellW = motif.w * scale;
  const step = cellW * Math.max(0.5, opts.spacingMul ?? 1.05);

  // Arc-length table.
  const segs: { a: Point; b: Point; len: number; acc: number }[] = [];
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 0) continue;
    segs.push({ a, b, len, acc: total });
    total += len;
  }
  if (total <= 0) return [];

  const at = (s: number) => {
    let seg = segs[segs.length - 1];
    for (const sg of segs) if (s <= sg.acc + sg.len) { seg = sg; break; }
    const t = Math.max(0, Math.min(1, (s - seg.acc) / seg.len));
    return {
      pt: { x: seg.a.x + (seg.b.x - seg.a.x) * t, y: seg.a.y + (seg.b.y - seg.a.y) * t },
      ang: (Math.atan2(seg.b.y - seg.a.y, seg.b.x - seg.a.x) * 180) / Math.PI,
    };
  };

  const out: Path[] = [];
  for (let s = cellW / 2; s <= total; s += step) {
    const { pt, ang } = at(s);
    for (const stroke of motif.strokes) {
      out.push(
        stroke.map((q) => {
          const r = rotatePoint({ x: q.x * scale, y: q.y * scale }, ang, { x: 0, y: 0 });
          return { x: r.x + pt.x, y: r.y + pt.y };
        }),
      );
    }
  }
  return out;
}

export interface MotifFillOptions {
  /** motif id (see motifs.ts). */
  motifId: string;
  /** width of one motif cell in mm. */
  sizeMm: number;
  /** fill direction in degrees (motifs tile along this grain). */
  angle: number;
  /** spacing between cells as a multiple of the cell size (default 1.15). */
  spacingMul?: number;
}

/**
 * Motif fill (a "design element"): tile a decorative motif across the
 * region in a brick grid, clipped to the shape (a motif is placed when its
 * center lies inside). Returns one run per placed motif stroke; the assembler
 * connects them with travels. Decorative + open, so no underlay/tatami coverage.
 */
export function motifFill(rings: Path[], opts: MotifFillOptions): Path[] {
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return [];
  const motif: Motif = motifById(opts.motifId);
  const size = Math.max(1, opts.sizeMm);
  const scale = size / motif.w;
  const cellW = motif.w * scale;
  const cellH = motif.h * scale;
  const spacing = Math.max(1, opts.spacingMul ?? 1.15);
  const stepX = cellW * spacing;
  const stepY = cellH * spacing;

  const pivot = centroid(oriented[0]);
  const rrings = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rrings)
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }

  const out: Path[] = [];
  let row = 0;
  for (let y = minY + stepY / 2; y <= maxY; y += stepY, row++) {
    const xOff = row % 2 === 1 ? stepX / 2 : 0; // brick offset
    for (let x = minX + stepX / 2 + xOff; x <= maxX; x += stepX) {
      if (!pointInRingsEO({ x, y }, rrings)) continue;
      for (const stroke of motif.strokes) {
        out.push(
          stroke.map((p) =>
            rotatePoint({ x: x + p.x * scale, y: y + p.y * scale }, opts.angle, pivot),
          ),
        );
      }
    }
  }
  return out;
}

/** Safe cross-stitch cell range (mm): below 1.5 the X's stitches drop under the
 *  machine-safe floor and pile up; above 4 each diagonal (side × √2 ≈ 5.7mm)
 *  approaches the travel-split length and reads as a loose float. */
export const CROSS_MIN_MM = 1.5;
export const CROSS_MAX_MM = 4;

export interface CrossStitchOptions {
  /** side of one square cell in mm (clamped to CROSS_MIN_MM..CROSS_MAX_MM). */
  sizeMm: number;
  /** grid rotation in degrees (0 = the classic axis-aligned grid). */
  angle: number;
}

/**
 * Cross-stitch fill: one X per grid cell whose CENTER lies inside the shape.
 *
 * Each horizontal span of consecutive cells sews as ONE continuous run using
 * the two-pass row method a hand stitcher uses: the forward pass lays every
 * "\" diagonal (stepping up each shared cell side to reach the next cell's top
 * corner), the return pass lays every "/" diagonal on the way back. So a span
 * of n cells costs 4n penetrations with no jumps, every stitch is either a
 * diagonal (side·√2) or a cell side (side) — all far above the min-stitch floor
 * and under every format's max — and the X's are complete at both ends.
 *
 * The X's deliberately cross their own run: callers must NOT de-loop these
 * runs (that would collapse every X into a "\" ).
 */
export function crossStitchFill(rings: Path[], opts: CrossStitchOptions): Path[] {
  const oriented = orientByDepth(rings);
  if (oriented.length === 0 || oriented[0].length < 3) return [];
  const s = Math.max(CROSS_MIN_MM, Math.min(CROSS_MAX_MM, opts.sizeMm || 2.5));
  const pivot = centroid(oriented[0]);
  const rrings = oriented.map((r) => r.map((p) => rotatePoint(p, -opts.angle, pivot)));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rrings)
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  // Centre the grid on the shape so a symmetric shape gets a symmetric grid.
  const cols = Math.max(1, Math.ceil((maxX - minX) / s));
  const rows = Math.max(1, Math.ceil((maxY - minY) / s));
  const x0 = (minX + maxX) / 2 - (cols * s) / 2;
  const y0 = (minY + maxY) / 2 - (rows * s) / 2;
  const back = (p: Point): Point => rotatePoint(p, opts.angle, pivot);

  const out: Path[] = [];
  for (let j = 0; j < rows; j++) {
    const yt = y0 + j * s;
    const yb = yt + s;
    let i = 0;
    while (i < cols) {
      const inside = (k: number) => pointInRingsEO({ x: x0 + (k + 0.5) * s, y: yt + s / 2 }, rrings);
      if (!inside(i)) {
        i++;
        continue;
      }
      let i1 = i;
      while (i1 + 1 < cols && inside(i1 + 1)) i1++;
      const run: Point[] = [];
      // Forward: "\" diagonals (top-left → bottom-right), up the shared side.
      for (let k = i; k <= i1; k++) {
        const xl = x0 + k * s;
        run.push({ x: xl, y: yt }, { x: xl + s, y: yb });
      }
      // Return: "/" diagonals (top-right → bottom-left), right to left.
      for (let k = i1; k >= i; k--) {
        const xl = x0 + k * s;
        run.push({ x: xl + s, y: yt }, { x: xl, y: yb });
      }
      out.push(run.map(back));
      i = i1 + 1;
    }
  }
  return out;
}

/** A sub-stitch an emboss split may leave: shorter than this and the extra
 *  penetration would pile up instead of reading as a clean dimple. */
export const EMBOSS_MIN_PIECE_MM = 0.8;

/**
 * Pattern-within-satin ("emboss"): insert an extra needle penetration wherever a
 * satin throw crosses a pattern curve. The thread is pinned down along the
 * pattern lines, so the motif reads as sunken relief inside the glossy column —
 * same thread, same coverage, no extra colour. A split is skipped when either
 * resulting piece would be shorter than `minPieceMm`, so the column never gains
 * a jam-risk micro-stitch.
 */
export function embossThrows(throws: Path, curves: Path[], minPieceMm = EMBOSS_MIN_PIECE_MM): Path {
  if (curves.length === 0 || throws.length < 2) return throws;
  const segs: [Point, Point][] = [];
  for (const c of curves) for (let i = 1; i < c.length; i++) segs.push([c[i - 1], c[i]]);
  const out: Point[] = [throws[0]];
  for (let i = 1; i < throws.length; i++) {
    const a = throws[i - 1];
    const b = throws[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const ts: number[] = [];
    if (len >= 2 * minPieceMm) {
      for (const [c, d] of segs) {
        const ex = d.x - c.x;
        const ey = d.y - c.y;
        const den = dx * ey - dy * ex;
        if (Math.abs(den) < 1e-12) continue;
        const t = ((c.x - a.x) * ey - (c.y - a.y) * ex) / den;
        const u = ((c.x - a.x) * dy - (c.y - a.y) * dx) / den;
        if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
      }
      ts.sort((p, q) => p - q);
    }
    let last = 0;
    for (const t of ts) {
      if ((t - last) * len < minPieceMm || (1 - t) * len < minPieceMm) continue;
      out.push({ x: a.x + dx * t, y: a.y + dy * t });
      last = t;
    }
    out.push(b);
  }
  return out;
}

/** Pattern curves tiled over a bounding box (+ one cell of margin) so every
 *  part of a column is covered, however narrow it is. */
export function embossCurvesForBounds(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  motifId: string,
  sizeMm: number,
): Path[] {
  const m = Math.max(1, sizeMm);
  const box: Path = [
    { x: minX - m, y: minY - m },
    { x: maxX + m, y: minY - m },
    { x: maxX + m, y: maxY + m },
    { x: minX - m, y: maxY + m },
  ];
  // Tighter tiling than a motif fill (spacing 1.0): emboss is a texture, gaps
  // between cells would read as bald patches in the column.
  return motifFill([box], { motifId, sizeMm: m, angle: 0, spacingMul: 1 });
}
