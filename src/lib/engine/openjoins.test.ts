import { describe, expect, it } from "vitest";
import { createEmptyProject } from "../project";
import { makeObjectFromPaths } from "../objects";
import { pointInRings } from "../geometry";
import type { EmbObject, Path } from "../../types/project";
import { designFor, type EngineStitch } from "./index";
import { sparseShare } from "./sparse";

const design = (objects: EmbObject[]): EngineStitch[] =>
  designFor({ ...createEmptyProject(), objects, colors: [{ id: "c", rgb: [0, 0, 0], name: "Black" }] } as Parameters<typeof designFor>[0]);

/** Row ends and edge runs may lie this far outside the outline (pull compensation). */
const OVERSHOOT = 0.6;
const onShape = (p: { x: number; y: number }, rings: Path[]): boolean =>
  [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]].some(([dx, dy]) =>
    pointInRings({ x: p.x + dx * OVERSHOOT, y: p.y + dy * OVERSHOOT }, rings),
  );

/** Millimetres of sewn thread crossing open fabric. */
function openThread(stitches: EngineStitch[], rings: Path[]): number {
  let open = 0;
  for (let i = 1; i < stitches.length; i++) {
    const a = stitches[i - 1], b = stitches[i];
    if (b.jump || b.trim) continue;
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(L / 0.1));
    let run = 0;
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      if (!onShape({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, rings)) run += L / n;
    }
    open += run;
  }
  return open;
}

const disc = (x: number, y: number, r: number): Path =>
  Array.from({ length: 24 }, (_, i) => ({ x: x + r * Math.cos((i * Math.PI) / 12), y: y + r * Math.sin((i * Math.PI) / 12) }));

describe("thread never crosses open ground between shapes", () => {
  it("dots beside a bigger shape whose bounding box they fall in", () => {
    // An L: the dots sit in its box but not on it, so they are NOT part of it.
    const L: Path = [
      { x: 20, y: 20 }, { x: 34, y: 20 }, { x: 34, y: 66 }, { x: 80, y: 66 }, { x: 80, y: 80 }, { x: 20, y: 80 },
    ];
    const paths = [L, disc(60, 30, 2.6), disc(70, 30, 2), disc(68, 40, 2)];
    const object = makeObjectFromPaths("fill", paths, "c");
    expect(openThread(design([object]), paths)).toBe(0);
  });

  it("the bars of a logo, a few millimetres apart", () => {
    const at = (r: number[][]): Path => r.map(([x, y]) => ({ x, y }));
    const paths = [
      at([[49.9, 19.6], [67.6, 29.8], [49.9, 39.9], [32.8, 29.6]]),
      at([[76.4, 47.4], [76.7, 55.8], [58.6, 66.4], [58.6, 57.7]]),
      at([[76.4, 60.2], [76.7, 66.8], [58.3, 77.6], [58.6, 70.6]]),
    ];
    expect(openThread(design([makeObjectFromPaths("fill", paths, "c")]), paths)).toBeLessThan(2); // row ends at sharp corners
  });
});

describe("a fill direction the app picks covers like flat rows", () => {
  const at = (r: number[][]): Path => r.map(([x, y]) => ({ x, y }));
  it.each([
    ["left", at([[15, 29.9], [50, 50.1], [50, 90.3], [15, 70.2]]), at([[23.3, 47.4], [41.7, 58], [41.7, 73.7], [23.3, 63.2]])],
    ["right", at([[84.9, 29.8], [85, 70.3], [50.1, 90.5], [50, 50.1]]), at([[76.4, 47.4], [76.7, 55.8], [58.6, 66.4], [58.6, 57.7]])],
  ])("the %s face of a cube, with its window, has no bare wedges", (_, outline, window) => {
    const face = [outline, window];
    const runs: { x: number; y: number }[][] = [[]];
    for (const s of design([makeObjectFromPaths("fill", face, "c")]).filter((q) => !q.underlay)) {
      if (s.jump || s.trim) runs.push([]);
      runs.at(-1)!.push(s);
    }
    expect(sparseShare(face, runs)).toBeLessThan(0.0008);
  });
});
