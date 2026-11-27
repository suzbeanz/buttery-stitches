import { describe, it, expect } from "vitest";
import { generateObjectRuns, generateDesign } from "./index";
import { crossStitchFill, CROSS_MAX_MM } from "./fill";
import { createEmptyProject } from "../project";
import { fixStitches } from "../fix";
import { fabricProfile, type EmbObject, type Project } from "../../types/project";

function rect(x: number, y: number, w: number, h: number, params: EmbObject["params"] = {}): EmbObject {
  return {
    id: `o${x}_${y}`,
    name: "r",
    type: "fill",
    colorId: "c1",
    paths: [[{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]],
    params,
    visible: true,
  };
}

const segs = (pts: { x: number; y: number }[]) =>
  pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y));

describe("cross-stitch fill", () => {
  it("lays one X per cell: a 10×5mm rect at 2.5mm cells is 4×2 = 8 crosses", () => {
    const runs = crossStitchFill(rect(0, 0, 10, 5).paths, { sizeMm: 2.5, angle: 0 });
    // One run per row span (2 rows), 4 penetrations per cell.
    expect(runs.length).toBe(2);
    const pts = runs.reduce((n, r) => n + r.length, 0);
    expect(pts).toBe(8 * 4);
    // Every stitch is a diagonal (s·√2) or a cell side (s) — nothing else.
    for (const r of runs)
      for (const d of segs(r)) {
        const isDiag = Math.abs(d - 2.5 * Math.SQRT2) < 1e-6;
        const isSide = Math.abs(d - 2.5) < 1e-6;
        expect(isDiag || isSide, `stitch ${d.toFixed(3)}mm`).toBe(true);
      }
  });

  it("each cell gets BOTH diagonals (complete X's at both span ends)", () => {
    const [run] = crossStitchFill(rect(0, 0, 7.5, 2.5).paths, { sizeMm: 2.5, angle: 0 });
    const key = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      [a, b].map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort().join("|");
    const sewn = new Set(run.slice(1).map((p, i) => key(run[i], p)));
    for (let k = 0; k < 3; k++) {
      const x = k * 2.5;
      expect(sewn.has(key({ x, y: 0 }, { x: x + 2.5, y: 2.5 })), `\\ in cell ${k}`).toBe(true);
      expect(sewn.has(key({ x: x + 2.5, y: 0 }, { x, y: 2.5 })), `/ in cell ${k}`).toBe(true);
    }
  });

  it("only cells whose centre is inside the shape are stitched (holes stay open)", () => {
    const outer = rect(0, 0, 20, 20).paths[0];
    const hole = [{ x: 7.5, y: 7.5 }, { x: 12.5, y: 7.5 }, { x: 12.5, y: 12.5 }, { x: 7.5, y: 12.5 }];
    const runs = crossStitchFill([outer, hole], { sizeMm: 2.5, angle: 0 });
    const cells = runs.reduce((n, r) => n + r.length, 0) / 4;
    expect(cells).toBe(64 - 4);
    for (const r of runs)
      for (const p of r) expect(p.x > 7.5 + 1e-6 && p.x < 12.5 - 1e-6 && p.y > 7.5 + 1e-6 && p.y < 12.5 - 1e-6).toBe(false);
  });

  it("clamps the cell size so no diagonal exceeds the safe range", () => {
    const runs = crossStitchFill(rect(0, 0, 40, 40).paths, { sizeMm: 50, angle: 0 });
    const longest = Math.max(...runs.flatMap(segs));
    expect(longest).toBeLessThanOrEqual(CROSS_MAX_MM * Math.SQRT2 + 1e-6);
  });

  it("the engine keeps the X's intact (no de-loop, no underlay, no edge run)", () => {
    const o = rect(10, 10, 10, 5, { fillStyle: "cross", crossSizeMm: 2.5 });
    const runs = generateObjectRuns(o);
    expect(runs.some((r) => r.underlay)).toBe(false);
    const pts = runs.reduce((n, r) => n + r.pts.length, 0);
    expect(pts).toBe(8 * 4);
  });

  it("sews end-to-end through generateDesign and survives Clean up", () => {
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [{ id: "c1", rgb: [200, 30, 30] }],
      objects: [rect(10, 10, 30, 20, { fillStyle: "cross", crossSizeMm: 3 })],
    };
    const fixed = fixStitches(project);
    expect(fixed.objects[0].params.fillStyle).toBe("cross");
    const stitches = generateDesign(fixed).filter((s) => !s.jump && !s.trim);
    expect(stitches.length).toBeGreaterThan(200);
  });
});

describe("laydown foundation (pile fabric)", () => {
  const pile = fabricProfile("pile");
  const woven = fabricProfile("woven");

  it("auto-lays a ±45° foundation grid under a broad fill on pile, before the underlay", () => {
    const o = rect(0, 0, 40, 30);
    const onPile = generateObjectRuns(o, pile);
    const onWoven = generateObjectRuns(o, woven);
    const ulPile = onPile.filter((r) => r.underlay).reduce((n, r) => n + r.pts.length, 0);
    const ulWoven = onWoven.filter((r) => r.underlay).reduce((n, r) => n + r.pts.length, 0);
    expect(ulPile).toBeGreaterThan(ulWoven);
    // The very first run is a laydown diagonal (±45° to the 0° grain).
    const first = onPile[0];
    expect(first.underlay).toBe(true);
    let diag = 0, total = 0;
    for (let i = 1; i < first.pts.length; i++) {
      const dx = first.pts[i].x - first.pts[i - 1].x, dy = first.pts[i].y - first.pts[i - 1].y;
      if (Math.hypot(dx, dy) < 1.5) continue;
      total++;
      const a = Math.abs(((Math.atan2(dy, dx) * 180) / Math.PI + 180) % 90 - 45);
      if (a < 15) diag++;
    }
    expect(diag / Math.max(1, total)).toBeGreaterThan(0.6);
  });

  it("stays inside the shape (inset from the edge)", () => {
    const runs = generateObjectRuns(rect(0, 0, 40, 30, { laydown: "on", underlay: false }), woven);
    const ul = runs.filter((r) => r.underlay).flatMap((r) => r.pts);
    expect(ul.length).toBeGreaterThan(0);
    for (const p of ul) {
      expect(p.x).toBeGreaterThan(0.5);
      expect(p.x).toBeLessThan(39.5);
      expect(p.y).toBeGreaterThan(0.5);
      expect(p.y).toBeLessThan(29.5);
    }
  });

  it("respects the per-object override and skips small details and open styles", () => {
    const count = (o: EmbObject, f = pile) =>
      generateObjectRuns(o, f).filter((r) => r.underlay).reduce((n, r) => n + r.pts.length, 0);
    expect(count(rect(0, 0, 40, 30, { laydown: "off" }))).toBeLessThan(count(rect(0, 0, 40, 30)));
    expect(count(rect(0, 0, 40, 30, { laydown: "on" }), woven)).toBeGreaterThan(count(rect(0, 0, 40, 30), woven));
    // 5×5 = 25mm² < the area floor: no laydown even on pile.
    expect(count(rect(0, 0, 5, 5, { laydown: "on" }))).toBe(count(rect(0, 0, 5, 5, { laydown: "off" })));
    // Sketch stays open.
    expect(count(rect(0, 0, 40, 30, { fillStyle: "sketch", laydown: "on" }))).toBe(0);
  });
});

describe("pattern-within-satin (emboss)", () => {
  const satin = (params: EmbObject["params"]): EmbObject => ({
    id: "s",
    name: "s",
    type: "satin",
    colorId: "c1",
    paths: [
      [{ x: 0, y: 0 }, { x: 60, y: 0 }],
      [{ x: 0, y: 8 }, { x: 60, y: 8 }],
    ],
    params: { underlay: false, ...params },
    visible: true,
  });

  it("adds penetrations along the motif while keeping the column's footprint", () => {
    const plain = generateObjectRuns(satin({}))[0].pts;
    const emb = generateObjectRuns(satin({ satinPattern: "diamond", motifSizeMm: 4 }))[0].pts;
    expect(emb.length).toBeGreaterThan(plain.length * 1.2);
    const ys = (pts: { y: number }[]) => [Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))];
    expect(ys(emb)).toEqual(ys(plain));
  });

  it("never creates a stitch shorter than the emboss floor", () => {
    const emb = generateObjectRuns(satin({ satinPattern: "wave", motifSizeMm: 3 }))[0].pts;
    const plain = generateObjectRuns(satin({}))[0].pts;
    const minPlain = Math.min(...segs(plain));
    for (const d of segs(emb)) expect(d).toBeGreaterThanOrEqual(Math.min(0.8, minPlain) - 1e-9);
  });

  it("is a no-op when the pattern is none", () => {
    expect(generateObjectRuns(satin({ satinPattern: "none" }))[0].pts).toEqual(generateObjectRuns(satin({}))[0].pts);
  });
});
