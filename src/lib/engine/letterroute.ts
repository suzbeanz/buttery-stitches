/**
 * Moving between the strokes of ONE letter (or any shape sewn as satin columns).
 *
 * The assembler sews a hop of up to 3mm as a plain stitch without looking at
 * what it crosses. Between two rows of a fill that is right; inside a 9mm
 * letter 3mm is the whole opening of an M, a W or an H, and the thread lay
 * across it in plain sight. A hand digitizer avoids the question twice over:
 * strokes are sewn in the order that ends each one where the next begins, and
 * the thread that still has to move walks along the letter, not across the gap.
 */
import { pointInRings } from "../geometry";
import type { Path, Point } from "../../types/project";

/** This close to the ink the satin's overshoot still hides a thread. Any more
 *  and a letter's narrow openings pass for solid. */
const EDGE_SLACK_MM = 0.25;
/** Satin ends overshoot the outline: the start and end of a hop are not bare. */
const END_SLACK_MM = 0.5;
const SAMPLE_MM = 0.25;
/** A bare millimetre costs as much as this many along the ink. */
const BARE_COST = 6;
/** Strokes ordered exactly up to this many (2ⁿ·n² states); a letter has ≤ 6. */
const EXACT_MAX = 9;
/** Longest walk along the ink worth sewing to avoid one bare hop. */
const WALK_MAX_MM = 30;
/** Route grid: fine enough for a 0.8mm stroke, over a window around the hop. */
const CELL_MM = 0.3;
const WINDOW_MM = 14;

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function segDist(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1e-9)));
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}

const onInk = (p: Point, rings: Path[]) => pointInRings(p, rings) || toOutline(p, rings) <= EDGE_SLACK_MM;

/** Millimetres of the straight move a→b that cross open fabric. */
export function bareLength(a: Point, b: Point, rings: Path[]): number {
  const L = dist(a, b);
  const n = Math.max(1, Math.ceil(L / SAMPLE_MM));
  let bare = 0;
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    if (Math.min(t, 1 - t) * L < END_SLACK_MM) continue;
    if (!onInk({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, rings)) bare++;
  }
  return (bare * L) / n;
}

/** Distance from a point to an outline. */
function toOutline(p: Point, rings: Path[]): number {
  let d = Infinity;
  for (const r of rings)
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, segDist(p, r[i], r[j]));
  return d;
}

/** Strokes in the order, and each in the direction, that crosses the least open
 *  fabric and then travels least, starting from `cursor`. With `next` (the
 *  outline of the letter sewn after this one) the last stroke also ends near it,
 *  so the thread between two letters is as short as their gap allows. */
export function orderStrokes(strokes: Point[][], cursor: Point | null, rings: Path[], next?: Path[]): Point[][] | null {
  const n = strokes.length;
  if (n > EXACT_MAX || strokes.some((s) => s.length === 0)) return null;
  if (n === 0) return [];
  // Node 2i sews stroke i as given, 2i+1 reversed.
  const entry = (v: number) => (v & 1 ? strokes[v >> 1].at(-1)! : strokes[v >> 1][0]);
  const exit = (v: number) => entry(v ^ 1);
  const cost = (a: Point, b: Point) => dist(a, b) + BARE_COST * bareLength(a, b, rings);
  const N = 2 * n;
  const hop = Array.from({ length: N }, (_, u) =>
    Array.from({ length: N }, (_, v) => (u >> 1 === v >> 1 ? Infinity : cost(exit(u), entry(v)))),
  );
  const full = (1 << n) - 1;
  const best = new Float64Array((full + 1) * N).fill(Infinity);
  const prev = new Int16Array((full + 1) * N).fill(-1);
  for (let v = 0; v < N; v++) best[(1 << (v >> 1)) * N + v] = cursor ? cost(cursor, entry(v)) : 0;
  for (let m = 1; m <= full; m++)
    for (let u = 0; u < N; u++) {
      const c = best[m * N + u];
      if (c === Infinity) continue;
      for (let v = 0; v < N; v++) {
        const bit = 1 << (v >> 1);
        if (m & bit) continue;
        const k = (m | bit) * N + v;
        if (c + hop[u][v] < best[k]) {
          best[k] = c + hop[u][v];
          prev[k] = u;
        }
      }
    }
  const total = (u: number) => best[full * N + u] + (next ? BARE_COST * toOutline(exit(u), next) : 0);
  let v = 0;
  for (let u = 1; u < N; u++) if (total(u) < total(v)) v = u;
  const out: Point[][] = [];
  for (let m = full; m; ) {
    out.push(v & 1 ? [...strokes[v >> 1]].reverse() : strokes[v >> 1]);
    const u = prev[m * N + v];
    m &= ~(1 << (v >> 1));
    v = u;
  }
  return out.reverse();
}

/** A walk from a to b along the ink of `rings`, or null when there is none
 *  shorter than WALK_MAX_MM. */
export function walkInk(a: Point, b: Point, rings: Path[]): Point[] | null {
  const x0 = Math.min(a.x, b.x) - WINDOW_MM, y0 = Math.min(a.y, b.y) - WINDOW_MM;
  const w = Math.ceil((Math.max(a.x, b.x) + WINDOW_MM - x0) / CELL_MM);
  const h = Math.ceil((Math.max(a.y, b.y) + WINDOW_MM - y0) / CELL_MM);
  const at = (i: number): Point => ({ x: x0 + ((i % w) + 0.5) * CELL_MM, y: y0 + (Math.floor(i / w) + 0.5) * CELL_MM });
  const ink = new Int8Array(w * h).fill(-1);
  const isInk = (i: number) => (ink[i] < 0 ? (ink[i] = pointInRings(at(i), rings) ? 1 : 0) : ink[i]) === 1;
  // Satin ends sit just outside the outline: enter at the nearest ink cell.
  const enter = (p: Point): number => {
    const cx = Math.floor((p.x - x0) / CELL_MM), cy = Math.floor((p.y - y0) / CELL_MM);
    let hit = -1, d = 1.2;
    for (let y = cy - 4; y <= cy + 4; y++)
      for (let x = cx - 4; x <= cx + 4; x++) {
        const i = y * w + x;
        if (x < 0 || y < 0 || x >= w || y >= h || !isInk(i)) continue;
        const e = dist(at(i), p);
        if (e < d) [d, hit] = [e, i];
      }
    return hit;
  };
  const s = enter(a), g = enter(b);
  if (s < 0 || g < 0) return null;
  // Dijkstra in 0.1-cell buckets (steps cost 10 or 14).
  const D = new Int32Array(w * h).fill(0x7fffffff);
  const from = new Int32Array(w * h).fill(-1);
  const max = Math.round((WALK_MAX_MM / CELL_MM) * 10);
  const buckets: number[][] = [[s]];
  D[s] = 0;
  for (let c = 0; c < buckets.length && c <= max; c++) {
    for (const i of buckets[c] ?? []) {
      if (D[i] !== c) continue;
      if (i === g) {
        const cells: Point[] = [];
        for (let k = g; k >= 0; k = from[k]) cells.push(at(k));
        return straighten([a, ...cells.reverse(), b], rings);
      }
      const x = i % w, y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Y = y + dy, j = Y * w + X;
          if ((!dx && !dy) || X < 0 || Y < 0 || X >= w || Y >= h || !isInk(j)) continue;
          const e = c + (dx && dy ? 14 : 10);
          if (e >= D[j]) continue;
          D[j] = e;
          from[j] = i;
          (buckets[e] ??= []).push(j);
        }
    }
  }
  return null;
}

/** Fewest corners that keep the walk on the ink. */
function straighten(way: Point[], rings: Path[]): Point[] {
  const out = [way[0]];
  for (let i = 0; i < way.length - 1; ) {
    let j = way.length - 1;
    while (j > i + 1 && bareLength(way[i], way[j], rings) > 0) j--;
    out.push(way[j]);
    i = j;
  }
  return out;
}
