import type { Path, Point } from "../../types/project";
import { distance, pathsBounds, pointInRings } from "../geometry";

/** Share of a filled region lying further from any stitch than a thread can
 *  hide: the wedges a fan of rows opens up on its outer side. Judged a little
 *  inside the outline, where every fill's row ends stop short. */
export function sparseShare(region: Path[], runs: Point[][]): number {
  const C = 0.5; // bucket size, mm
  const buckets = new Map<number, [Point, Point][]>();
  for (const run of runs)
    for (let k = 1; k < run.length; k++) {
      const a = run[k - 1], b = run[k];
      const n = Math.max(1, Math.ceil(distance(a, b) / (C / 2)));
      let last = NaN;
      for (let i = 0; i <= n; i++) {
        const key = Math.floor((a.y + ((b.y - a.y) * i) / n) / C) * 100003 + Math.floor((a.x + ((b.x - a.x) * i) / n) / C);
        if (key === last) continue;
        last = key;
        const list = buckets.get(key);
        if (list) list.push([a, b]);
        else buckets.set(key, [[a, b]]);
      }
    }
  const near = (p: Point): boolean => {
    const gx = Math.floor(p.x / C), gy = Math.floor(p.y / C);
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++)
        for (const [a, b] of buckets.get((gy + dy) * 100003 + gx + dx) ?? [])
          if (distToSegment(p, a, b) <= SPARSE_GAP_MM) return true;
    return false;
  };
  const bb = pathsBounds(region);
  if (!bb) return 0;
  let ink = 0, bare = 0;
  for (let y = bb.minY + 0.15; y < bb.maxY; y += 0.3)
    for (let x = bb.minX + 0.15; x < bb.maxX; x += 0.3) {
      const p = { x, y };
      if (!pointInRings(p, region)) continue;
      ink++;
      if (!near(p) && region.every((r) => r.every((q, i) => distToSegment(p, q, r[(i + 1) % r.length]) > 0.6))) bare++;
    }
  return ink > 0 ? bare / ink : 0;
}
/** Half a 0.4mm thread and a hair: further from every stitch than this shows. */
const SPARSE_GAP_MM = 0.28;
/** Good turned fills measure ≤0.2%, visibly wedged ones 1.4–5.7%, flat rows 0. */
export const MAX_SPARSE_SHARE = 0.01;

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1e-9)));
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}
