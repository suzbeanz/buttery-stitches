import { describe, expect, it } from "vitest";
import type { EmbObject, Path, Point } from "../../types/project";
import { createEmptyProject } from "../project";
import { underlapObjects } from "../trace/underlap";
import { generateDesign } from "./index";
import { routeInkPieces } from "./inkroute";

/**
 * The thread between two pieces of a line drawing must stay hidden. Hops ran
 * straight across a bend, or beside the outline that was meant to cover them.
 */
const fill = (id: string, colorId: string, paths: Path[], params: object = {}): EmbObject =>
  ({ id, name: id, type: "fill", colorId, visible: true, paths, params: { density: 0.4, angle: 0, underlay: true, pullComp: 0, ...params } }) as unknown as EmbObject;

const design = (objects: EmbObject[]) =>
  generateDesign({
    ...createEmptyProject(),
    colors: [...new Set(objects.map((o) => o.colorId))].map((id) => ({ id, name: id, rgb: [0, 0, 0] as [number, number, number] })),
    objects,
  });

/** Every 0.2mm of sewn thread of one colour. */
function thread(objects: EmbObject[], colorId: string): Point[] {
  const d = design(objects);
  const out: Point[] = [];
  for (let i = 1; i < d.length; i++) {
    const a = d[i - 1];
    const b = d[i];
    if (b.jump || b.trim || a.colorId !== colorId || b.colorId !== colorId) continue;
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.2));
    for (let k = 0; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}
const oval = (cx: number, cy: number, a: number, b: number, n = 96): Path =>
  Array.from({ length: n }, (_, i) => ({ x: cx + a * Math.cos((i / n) * 2 * Math.PI), y: cy + b * Math.sin((i / n) * 2 * Math.PI) }));

describe("hops between the pieces of a line drawing", () => {
  it("follow a wavy line to its far end, also when only one piece is left to sew", () => {
    // A steam line: the needle stands at the top, the last mend is at the bottom.
    const wave: Path = Array.from({ length: 65 }, (_, i) => ({ x: 50 + 2.2 * Math.sin((i / 64) * 2 * Math.PI), y: 40 + i * 0.25 }));
    const mend: Path = [{ x: 49.8, y: 55.6 }, { x: 50.2, y: 56.2 }];
    const way = routeInkPieces([{ top: mend, centerline: mend }], wave[0], 2.5, [wave], 1).flat();
    for (const y of [44, 52]) {
      const near = Math.min(...way.map((p) => Math.hypot(p.x - (y === 44 ? 52.2 : 47.8), p.y - y)));
      expect(near).toBeLessThan(1.5); // passes through both bends
    }
  });

  it.each([0.3, 0.6])("hide INSIDE the outline that covers them, never beside it (shifted %f mm)", (d) => {
    // A forehead stripe and a shaded cheek in brown: the way between them lies
    // under the head's outline, which is sewn last.
    const c = 50 + d;
    const at = (deg: number, f: number): Point => ({ x: c + 30 * f * Math.cos((deg * Math.PI) / 180), y: c + 26 * f * Math.sin((deg * Math.PI) / 180) });
    const patch = (deg: number): Path => [at(deg - 9, 0.99), at(deg, 0.99), at(deg + 9, 0.99), at(deg, 0.6)];
    const objects = [
      fill("face", "orange", [oval(c, c, 30, 26)]),
      fill("patches", "brown", [patch(-90), patch(-20)]),
      fill("ink", "ink", [oval(c, c, 30.6, 26.6), oval(c, c, 29.4, 25.4).reverse()], { fillStyle: "satin", lineArt: true }),
    ];
    const beside = thread(objects, "brown").filter((p) => Math.hypot((p.x - c) / 30.8, (p.y - c) / 26.8) > 1);
    expect(beside).toHaveLength(0);
  });
});

describe("seam underlap", () => {
  const cheeks = () => fill("blush", "pink", [oval(30, 50, 3.4, 2.2), oval(70, 50, 3.4, 2.2)]);
  const ink = fill("ink", "ink", [oval(50, 50, 26, 22), oval(50, 50, 24.6, 20.6).reverse()], { lineArt: true });
  const width = (o: EmbObject) => Math.max(...o.paths[1].map((p) => p.x));

  it("does not stretch a blush across ground that is already sewn", () => {
    const face = fill("face", "cream", [oval(50, 50, 25.3, 21.3), oval(30, 50, 3.4, 2.2).reverse(), oval(70, 50, 3.4, 2.2).reverse()]);
    expect(width(underlapObjects([face, cheeks(), ink])[1])).toBeCloseTo(73.4, 1);
  });

  it("still closes a gap that really is bare", () => {
    expect(width(underlapObjects([cheeks(), ink])[0])).toBeGreaterThan(74);
  });
});

describe("a small solid patch", () => {
  it("sews a triangle in flat rows, not as columns crossing in its middle", () => {
    // The pink of a cat's ear. Share of its top thread running in the main direction:
    // (its corners run a little long where it tucks under the outline)
    const tri: Path = [[30.11, 17.68], [36.2, 21.78], [37.6, 22.25], [36.56, 23.29], [31.21, 26.6], [29.78, 27.06], [30.07, 25.58], [29.5, 17.26]]
      .map(([x, y]) => ({ x, y }));
    const d = design([fill("ear", "pink", [tri])]);
    const along = new Array<number>(12).fill(0); // 15° bins
    for (let i = 1; i < d.length; i++) {
      const [a, b] = [d[i - 1], d[i]];
      if (b.jump || b.trim || b.travel || b.underlay) continue;
      const deg = ((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + 367.5) % 180;
      along[Math.floor(deg / 15)] += Math.hypot(b.x - a.x, b.y - a.y);
    }
    expect(Math.max(...along) / along.reduce((x, y) => x + y)).toBeGreaterThan(0.5);
  });
});
