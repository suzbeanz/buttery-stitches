import { describe, expect, it } from "vitest";
import type { Path, Point } from "../../types/project";
import { medialColumns } from "./medial";

/**
 * Line art must sew WHERE IT WAS DRAWN. A line-drawn mug came out with its
 * handle as a full circle and its straight rim bowed 3mm clear of the line:
 * outlines are cleaned to few vertices, so a shape fit or a spline that looks
 * only at vertices invents geometry along every long straight side.
 */
const WALL = 1.3;

/** Points along a cubic, endpoint included, start excluded. */
function curve(a: Point, b: Point, c: Point, d: Point, n = 24): Path {
  return Array.from({ length: n }, (_, i) => {
    const t = (i + 1) / n;
    const u = 1 - t;
    const at = (k: "x" | "y") => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * d[k];
    return { x: at("x"), y: at("y") };
  });
}
const pt = (x: number, y: number): Point => ({ x, y });

/** A cup outline: square corners at the rim, round ones at the base. */
function cup(x0: number, y0: number, x1: number, y1: number, r: number): Path {
  return [
    pt(x0, y0), pt(x1, y0), pt(x1, y1 - r),
    ...curve(pt(x1, y1 - r), pt(x1, y1 - r / 2), pt(x1 - r / 2, y1), pt(x1 - r, y1)),
    pt(x0 + r, y1),
    ...curve(pt(x0 + r, y1), pt(x0 + r / 2, y1), pt(x0, y1 - r / 2), pt(x0, y1 - r)),
  ];
}
/** The handle: a D whose straight side is two vertices. */
function dShape(x0: number, y0: number, x1: number, y1: number, flat: number): Path {
  const ym = (y0 + y1) / 2;
  return [
    pt(x0, y0), pt(x0 + flat, y0),
    ...curve(pt(x0 + flat, y0), pt(x1 - 1, y0), pt(x1, y0 + 2), pt(x1, ym)),
    ...curve(pt(x1, ym), pt(x1, y1 - 2), pt(x1 - 1, y1), pt(x0 + flat, y1)),
    pt(x0, y1),
  ];
}
function mug(): Path[] {
  const body = cup(0, 0, 38, 32, 11);
  const handle = dShape(38, 4.6, 50, 20.6, 5.5);
  const outer = [body[0], body[1], ...handle, ...body.slice(2)];
  return [outer, cup(WALL, WALL, 38 - WALL, 32 - WALL, 10), dShape(38, 4.6 + WALL, 50 - WALL, 20.6 - WALL, 5.5)];
}

function offInk(p: Point, rings: Path[]): number {
  let crossings = 0;
  let edge = Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (a.y > p.y !== b.y > p.y && p.x < a.x + ((p.y - a.y) / (b.y - a.y)) * (b.x - a.x)) crossings++;
      const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2 || 1e-9;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
      edge = Math.min(edge, Math.hypot(p.x - a.x - t * (b.x - a.x), p.y - a.y - t * (b.y - a.y)));
    }
  }
  return crossings % 2 ? 0 : edge;
}
const columns = (rings: Path[], cellMm: number) =>
  medialColumns(rings, { density: 0.4, pullScale: 0, regularize: true, cellMm });
const worstOffInk = (rings: Path[], cellMm: number) =>
  Math.max(...columns(rings, cellMm).flatMap((c) => c.centerline.map((p) => offInk(p, rings))));

// The engine picks the cell from the wall width; 0.4 is its coarsest.
describe.each([0.09, 0.4])("line art keeps its drawn shape (cell %f mm)", (cellMm) => {
  it("sews a mug's handle as a D and its rim straight", () => {
    expect(worstOffInk(mug(), cellMm)).toBeLessThan(0.15);
  });

  it("keeps the sides of a plain box straight", () => {
    const box = (o: number): Path => [pt(o, o), pt(36 - o, o), pt(36 - o, 24 - o), pt(o, 24 - o)];
    expect(worstOffInk([box(0), box(WALL)], cellMm)).toBeLessThan(0.15);
  });

  it("sews the rim at the line's own width", () => {
    const rim = columns(mug(), cellMm).find((c) => {
      const a = c.centerline[0];
      const b = c.centerline[c.centerline.length - 1];
      return Math.abs(b.x - a.x) > 30 && c.centerline.every((p) => p.y < WALL + 0.5);
    });
    expect(rim).toBeDefined();
    expect(rim!.widthMm).toBeGreaterThan(WALL * 0.85);
  });

  it("still sews a real ring as one exact circle", () => {
    const circle = (r: number): Path =>
      Array.from({ length: 64 }, (_, i) => pt(20 + r * Math.cos((i * Math.PI) / 32), 20 + r * Math.sin((i * Math.PI) / 32)));
    const cols = columns([circle(10), circle(10 - WALL)], cellMm);
    expect(cols).toHaveLength(1);
    for (const p of cols[0].centerline) expect(Math.hypot(p.x - 20, p.y - 20)).toBeCloseTo(10 - WALL / 2, 0);
  });
});
