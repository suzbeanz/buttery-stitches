import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Font } from "opentype.js";
import { generateDesign, generateObjectRuns } from "./index";
import { parseFont } from "../text/fonts";
import { layoutText } from "../text/layout";
import { createEmptyProject } from "../project";
import type { EmbObject, Path, Project } from "../../types/project";

const rect = (x: number, y: number, w: number, h: number): Path => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h },
];

describe("line-art coverage is its STITCHES, not its (overlapping) polygon", () => {
  it("a dark travel never crosses the orange face between two ink details", () => {
    // Orange face, then an ink outline network whose rings OVERLAP (a cheek
    // outline crossing the face outline) — even-odd reads the overlap as
    // ink — then two ink eyes on either side of that overlap.
    const face = rect(10, 10, 60, 40);
    const network: Path[] = [
      rect(8, 8, 64, 44), // silhouette
      [...rect(10, 10, 60, 40)].reverse(), // face hole
      rect(5, 25, 70, 30), // cheek ring crossing the face hole
    ];
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [
        { id: "orange", rgb: [234, 127, 35] },
        { id: "ink", rgb: [40, 25, 15] },
      ],
      objects: [
        { id: "face", name: "Orange fill", type: "fill", colorId: "orange", paths: [face], params: {}, visible: true },
        { id: "eyeL", name: "Ink eye", type: "fill", colorId: "ink", paths: [rect(18, 33, 6, 6)], params: {}, visible: true },
        { id: "eyeR", name: "Ink eye", type: "fill", colorId: "ink", paths: [rect(56, 33, 6, 6)], params: {}, visible: true },
        {
          id: "lines",
          name: "Ink lines",
          type: "fill",
          colorId: "ink",
          paths: network,
          params: { fillStyle: "satin", lineArt: true },
          visible: true,
        },
      ],
    };
    const design = generateDesign(project);
    // Any ink travel strictly between the eyes, over open face (x 26..54,
    // well inside the face and away from every outline stroke) is a slash.
    const slashes = design.filter(
      (s) => s.travel && s.colorId === "ink" && s.x > 26 && s.x < 54 && s.y > 30 && s.y < 42,
    );
    expect(slashes).toHaveLength(0);
  });
});

describe("lettering: one running-vs-satin decision per word", () => {
  let font: Font;
  beforeAll(() => {
    const buf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "text", "fonts", "Oswald-Medium.ttf"));
    font = parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  });

  /** Fraction of a run's consecutive segments that reverse direction — ~1 for
   *  a satin zig-zag, low for a running/bean line. */
  const reversal = (pts: { x: number; y: number }[]) => {
    let rev = 0;
    let n = 0;
    for (let i = 2; i < pts.length; i++) {
      const ax = pts[i - 1].x - pts[i - 2].x, ay = pts[i - 1].y - pts[i - 2].y;
      const bx = pts[i].x - pts[i - 1].x, by = pts[i].y - pts[i - 1].y;
      const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
      if (la < 1e-6 || lb < 1e-6) continue;
      n++;
      if ((ax * bx + ay * by) / (la * lb) < -0.3) rev++;
    }
    return n ? rev / n : 0;
  };

  it("small (4.6mm) satin-weight lettering sews EVERY letter as satin — no thin runs mixed in", () => {
    const { object } = layoutText({ text: "EST", font, fontId: "oswald", heightMm: 4.6, colorId: "c", name: "EST" });
    const obj: EmbObject = { ...object, text: { content: "EST", fontId: "oswald", heightMm: 4.6, letterSpacingMm: 0 } };
    const tops = generateObjectRuns(obj).filter((r) => !r.underlay && r.pts.length >= 8);
    expect(tops.length).toBeGreaterThan(0);
    for (const r of tops) expect(reversal(r.pts)).toBeGreaterThan(0.5);
  });

  it("widening never flings throws outside the glyph (junction stubs are left as-is)", () => {
    const { object } = layoutText({ text: "E", font, fontId: "oswald", heightMm: 4.6, colorId: "c", name: "E" });
    const obj: EmbObject = { ...object, text: { content: "E", fontId: "oswald", heightMm: 4.6, letterSpacingMm: 0 } };
    const xs = obj.paths.flat().map((p) => p.x);
    const ys = obj.paths.flat().map((p) => p.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    for (const r of generateObjectRuns(obj))
      for (const p of r.pts) {
        expect(p.x).toBeGreaterThan(x0 - 0.6);
        expect(p.x).toBeLessThan(x1 + 0.6);
        expect(p.y).toBeGreaterThan(y0 - 0.6);
        expect(p.y).toBeLessThan(y1 + 0.6);
      }
  });
});

describe("lettering junctions: a stroke runs STRAIGHT through the strokes that join it", () => {
  let font: Font;
  beforeAll(() => {
    const buf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "text", "fonts", "Oswald-Medium.ttf"));
    font = parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  });

  for (const ch of ["E", "F", "H"]) {
    for (const h of [6, 10]) {
      it(`${ch} at ${h}mm: the stem's centerline doesn't jog into the bars, and its throws stay level`, async () => {
        const { columnsFromCenterlines } = await import("./medial");
        const { object } = layoutText({ text: ch, font, fontId: "oswald", heightMm: h, colorId: "c", name: ch });
        const cols = columnsFromCenterlines(object.paths, object.satinCenterlines ?? [], { density: 0.4, regularize: true });
        // The stem: the longest, near-vertical column.
        const stem = cols
          .filter((c) => {
            const a = c.centerline[0], b = c.centerline[c.centerline.length - 1];
            return Math.abs(b.y - a.y) > 3 * Math.abs(b.x - a.x);
          })
          .sort((a, b) => b.centerline.length - a.centerline.length)[0];
        expect(stem).toBeTruthy();
        const xs = stem.centerline.map((p) => p.x);
        // Before the fix the centerline jogged ~0.9mm (at 10mm) into each bar.
        expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.15);
        // Throws across a vertical stem are near-horizontal (no diagonal fan).
        const ys = stem.centerline.map((p) => p.y);
        const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
        let steep = 0, total = 0;
        for (let i = 1; i < stem.throws.length; i++) {
          const a = stem.throws[i - 1], b = stem.throws[i];
          const mid = (a.y + b.y) / 2;
          if (mid < y0 + 0.1 * (y1 - y0) || mid > y1 - 0.1 * (y1 - y0)) continue; // ignore terminal caps
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          if (len < 0.3) continue;
          total++;
          if (Math.abs(b.y - a.y) / len > Math.sin((25 * Math.PI) / 180)) steep++;
        }
        expect(total).toBeGreaterThan(5);
        expect(steep / total).toBeLessThan(0.1);
      });
    }
  }
});

describe("small lettering: every bar of an E/F sews IN its bar, never across a counter", () => {
  let font: Font;
  beforeAll(() => {
    const buf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "text", "fonts", "Oswald-Medium.ttf"));
    font = parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  });

  // A short bar has more seed rows inside the stem than in the bar; reading
  // the stroke width from the median then took a junction span as the bar's
  // own width and the bar's column dove down the stem (a re-set "KITCHEN" at
  // 4.6mm lost its E's top bar and sewed a satin through the upper counter).
  it.each(["E", "F"])("%s from 4.5 to 6mm: no bar run is centred in a counter", (ch) => {
    for (let h = 4.5; h <= 6.001; h += 0.1) {
      const { object } = layoutText({ text: ch, font, fontId: "oswald", heightMm: h, colorId: "c", name: ch });
      const obj: EmbObject = { ...object, text: { content: ch, fontId: "oswald", heightMm: h, letterSpacingMm: 0 } };
      const ys = obj.paths.flat().map((p) => p.y);
      const xs = obj.paths.flat().map((p) => p.x);
      const [y0, y1, x0, x1] = [Math.min(...ys), Math.max(...ys), Math.min(...xs), Math.max(...xs)];
      const H = y1 - y0;
      const bars = generateObjectRuns(obj)
        .filter((r) => !r.underlay && r.pts.length > 3)
        // bar runs reach well right of the stem
        .filter((r) => Math.max(...r.pts.map((p) => p.x)) > x0 + 0.6 * (x1 - x0));
      expect(bars.length, `${ch}@${h.toFixed(1)} has bar runs`).toBeGreaterThan(0);
      for (const r of bars) {
        const c = r.pts.reduce((s, p) => s + p.y, 0) / r.pts.length;
        const t = (c - y0) / H;
        const inCounter = (t > 0.22 && t < 0.38) || (t > 0.62 && t < 0.78);
        expect(inCounter, `${ch}@${h.toFixed(1)} bar run centred at ${t.toFixed(2)} of the height`).toBe(false);
      }
    }
  });
});

describe("small lettering survives Clean up with every letter stitched", () => {
  let font: Font;
  beforeAll(() => {
    const buf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "text", "fonts", "Oswald-Medium.ttf"));
    font = parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  });

  it.each([
    ["BAKEHOUSE", 2.5],
    ["BAKEHOUSE", 3.5],
    ["PORTLAND", 3],
  ])("%s at %smm keeps all its letters", async (word, h) => {
    const { fixStitches } = await import("../fix");
    const { splitFillRegions } = await import("./fill");
    const { object } = layoutText({ text: word as string, font, fontId: "oswald", heightMm: h as number, colorId: "c", name: word as string });
    const sh = (r: { x: number; y: number }[]) => r.map((p) => ({ x: p.x + 20, y: p.y + 40 }));
    const obj: EmbObject = {
      ...object,
      paths: object.paths.map(sh),
      satinCenterlines: object.satinCenterlines?.map(sh),
      text: { content: word as string, fontId: "oswald", heightMm: h as number, letterSpacingMm: 0 },
    };
    const project = fixStitches({ ...createEmptyProject(), widthMm: 100, heightMm: 100, colors: [{ id: "c", rgb: [200, 30, 30] }], objects: [obj] });
    // Clean up used to strip sub-0.5mm "sliver" rings — whole small letters.
    expect(project.objects[0].paths.length).toBe(obj.paths.length);
    const sewn = generateDesign(project).filter((s) => !s.jump && !s.trim && !s.travel && !s.underlay);
    const glyphs = splitFillRegions(obj.paths);
    for (const g of glyphs) {
      const xs = g.flat().map((p) => p.x), ys = g.flat().map((p) => p.y);
      const [x0, x1, y0, y1] = [Math.min(...xs) - 0.3, Math.max(...xs) + 0.3, Math.min(...ys) - 0.3, Math.max(...ys) + 0.3];
      const n = sewn.filter((s) => s.x >= x0 && s.x <= x1 && s.y >= y0 && s.y <= y1).length;
      expect(n, `letter at x=${x0.toFixed(1)} has stitches`).toBeGreaterThan(5); // deleted letters had 0–4
    }
  });
});

describe("scanline rasterize matches the per-cell winding rule exactly", () => {
  it("agrees cell-for-cell on wobbly, nested, mixed-orientation rings", async () => {
    const { rasterize } = await import("./medial");
    let mismatches = 0;
    let cells = 0;
    for (let t = 0; t < 24; t++) {
      const rings: { x: number; y: number }[][] = [];
      for (let r = 0; r < 1 + (t % 4); r++) {
        const n = 5 + ((t * 7 + r * 3) % 30);
        const ring = Array.from({ length: n }, (_, i) => {
          const a = (i / n) * Math.PI * 2;
          const rr = (4 + r) * (1 + 0.3 * Math.sin(a * (3 + (t % 4)) + t));
          return { x: 10 + r * 3 + rr * Math.cos(a), y: 10 + (t % 5) + rr * Math.sin(a) };
        });
        rings.push(r % 2 ? ring.reverse() : ring);
      }
      const g = rasterize(rings, 0.17)!;
      for (let gy = 0; gy < g.h; gy++)
        for (let gx = 0; gx < g.w; gx++) {
          const px = g.ox + gx * g.cellMm;
          const py = g.oy + gy * g.cellMm;
          let w = 0;
          for (const ring of rings)
            for (let i = 0; i < ring.length; i++) {
              const a = ring[i];
              const b = ring[(i + 1) % ring.length];
              const c = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
              if (a.y <= py) {
                if (b.y > py && c > 0) w++;
              } else if (b.y <= py && c < 0) w--;
            }
          cells++;
          if ((w !== 0 ? 1 : 0) !== g.cells[gy * g.w + gx]) mismatches++;
        }
    }
    expect(cells).toBeGreaterThan(100000);
    expect(mismatches).toBe(0);
  });
});

describe("cartoon pupils sew as flat rows, never radial satin spokes", () => {
  // A traced cartoon pupil (~8.7×10.7mm) with its highlight biting deep into
  // the upper-right edge, as Clean up hands it over (fillStyle satin). Satin
  // across a disc collapses the medial skeleton to a point and the throws
  // radiate as spokes meeting in a wedge — "deformed eyes" in 7 of 8 cartoons.
  const tracedPupil: Path = "41.98,46.96 40.48,45.69 39.40,46.41 38.05,45.78 37.87,44.52 39.47,43.06 37.80,41.40 37.62,41.44 37.16,41.56 36.56,41.75 35.95,41.99 35.45,42.27 35.03,42.62 34.64,43.04 34.29,43.50 33.98,44.00 33.74,44.52 33.57,45.01 33.45,45.55 33.37,46.11 33.33,46.67 33.33,47.23 33.38,47.75 33.49,48.33 33.67,48.91 33.90,49.47 34.17,49.99 34.46,50.45 34.78,50.87 35.13,51.24 35.53,51.56 35.98,51.80 36.50,51.97 37.08,52.09 37.70,52.14 38.30,52.11 38.86,51.98 39.32,51.76 39.78,51.44 40.22,51.06 40.63,50.63 40.99,50.18 41.29,49.73 41.54,49.13 41.74,48.40 41.87,47.70 41.95,47.17"
    .split(" ")
    .map((s) => s.split(",").map(Number))
    .map(([x, y]) => ({ x, y }));
  const highlight: Path = [];
  for (let i = 0; i < 24; i++) highlight.push({ x: 36 + 1.2 * Math.cos((-i / 24) * 2 * Math.PI), y: 47 + 1.2 * Math.sin((-i / 24) * 2 * Math.PI) });
  // Length share of long stitches within the best 30° direction band: flat
  // rows put nearly everything in one band, spokes spread across all of them.
  const parallelShare = (paths: Path[]) => {
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [{ id: "ink", rgb: [40, 25, 15] }],
      objects: [
        { id: "eye", name: "Ink solids", type: "fill", colorId: "ink", paths, params: { pullComp: 0, fillStyle: "satin", density: 0.32, underlay: true }, visible: true },
      ],
    };
    const st = generateDesign(project).filter((s) => !s.underlay);
    const bins = new Array(12).fill(0);
    let total = 0;
    for (let i = 1; i < st.length; i++) {
      const a = st[i - 1];
      const b = st[i];
      if (a.jump || b.jump || a.trim || b.trim) continue;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 1.5) continue;
      // Fill rows and satin throws only: skip the finishing edge run that
      // traces the outline 0.4mm inside it.
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (paths.some((ring) => ring.some((p, k) => segDist(mid, p, ring[(k + 1) % ring.length]) < 0.7))) continue;
      bins[Math.floor((((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + 180) % 180) / 15) % 12] += len;
      total += len;
    }
    return Math.max(...bins.map((v, i) => v + bins[(i + 1) % 12])) / total;
  };
  it("a pupil with its highlight biting the edge", () => {
    expect(parallelShare([tracedPupil])).toBeGreaterThan(0.7);
  });
  it("a pupil with its highlight as an interior hole", () => {
    expect(parallelShare([tracedPupil, highlight])).toBeGreaterThan(0.7);
  });
});

function segDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1e-9)));
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}

describe("travel between a face's pieces is hidden, not laid across the finished fill", () => {
  // A 60×40 face with two eye HOLES (traced rings carry arbitrary winding —
  // here the holes wind the same way as the outline, as on the real fox).
  const square = (x: number, y: number, w: number, h: number): Path => [
    { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h },
  ];
  const face: Path[] = [square(20, 20, 60, 40), square(30, 30, 9, 10), square(61, 30, 9, 10)];
  const project = (paths: Path[]): Project => ({
    ...createEmptyProject(),
    widthMm: 100,
    heightMm: 100,
    colors: [{ id: "o", rgb: [234, 127, 35] }],
    objects: [{ id: "f", name: "Orange fill", type: "fill", colorId: "o", paths, params: {}, visible: true }],
  });
  /** mm of travel stitching lying on rows of the same thread already sewn. */
  const exposedTravel = (paths: Path[]) => {
    const st = generateDesign(project(paths));
    const sewn = new Set<string>();
    const key = (x: number, y: number) => `${Math.round(x / 0.5)},${Math.round(y / 0.5)}`;
    let exposed = 0;
    for (let i = 1; i < st.length; i++) {
      const a = st[i - 1], b = st[i];
      if (a.jump || b.jump || b.trim) continue;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.ceil(len / 0.25));
      if (b.travel) {
        let hit = 0;
        for (let k = 1; k < n; k++) if (sewn.has(key(a.x + ((b.x - a.x) * k) / n, a.y + ((b.y - a.y) * k) / n))) hit++;
        exposed += (len * hit) / Math.max(1, n - 1);
      } else if (!b.underlay) for (let k = 0; k <= n; k++) sewn.add(key(a.x + ((b.x - a.x) * k) / n, a.y + ((b.y - a.y) * k) / n));
    }
    return exposed;
  };
  it("no finishing loop around the eye holes (and so no hop between them on top of the fill)", () => {
    // The hole-winding bug edge-ran both eye holes LAST and hopped between
    // them straight across the finished face (24mm on the fox).
    expect(exposedTravel(face)).toBeLessThan(3);
    const reversedHoles = [face[0], [...face[1]].reverse(), [...face[2]].reverse()];
    expect(exposedTravel(reversedHoles)).toBeLessThan(3);
  });
  it("the finishing edge run traces the OUTLINE whatever the winding", () => {
    for (const paths of [face, [[...face[0]].reverse(), face[1], face[2]]]) {
      const st = generateDesign(project(paths)).filter((s) => !s.jump && !s.underlay);
      // The edge run walks the left side 0.4mm inside it: consecutive
      // stitches stepping straight DOWN that edge (row ends only touch it).
      let along = 0;
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1], b = st[i];
        if (Math.abs(a.x - 20.4) < 0.3 && Math.abs(b.x - 20.4) < 0.3 && Math.abs(b.y - a.y) > 1) along++;
      }
      expect(along).toBeGreaterThan(10);
    }
  });
});

describe("a line-art FRAME never floods the page it frames", () => {
  it("two thin frame bands (rings all wound alike, as traced) sew as lines — no stitch in the middle", () => {
    // The traced frame-edge badge's navy network, verbatim: outer band ~0.7mm,
    // inner band ~0.35mm, plus two fragments of the "EST" lettering.
    const traced: [number, number][][] = [[[4, 15.5], [96, 15.5], [96, 84.5], [4, 84.5]], [[4.69, 16.19], [95.2, 16.04], [95.31, 83.66], [4.8, 83.81]], [[6.64, 18.14], [93.36, 18.14], [93.36, 81.86], [6.64, 81.86]], [[6.99, 18.48], [93.12, 18.66], [92.99, 81.63], [6.86, 81.45]], [[40.23, 24.18], [40.23, 25.1], [37.98, 24.93], [37.68, 25.31], [37.87, 25.85], [38.28, 26.1], [38.94, 26.37], [39.65, 26.62], [40.22, 26.8], [40.45, 26.87], [40.45, 28.55], [39.59, 29.3], [37.98, 29.41], [36.43, 28.9], [36.43, 28.09], [38.9, 28.38], [39.23, 27.88], [36.55, 26.25], [36.43, 24.87], [36.63, 24.65], [37.09, 24.22], [37.64, 23.89], [38.16, 23.85], [38.84, 23.91], [39.51, 24.02], [40.02, 24.13]], [[31.49, 24.01], [35.17, 24.18], [34.99, 25.05], [32.87, 25.05], [32.87, 25.96], [34.88, 25.96], [35.11, 26.54], [34.88, 27], [33.04, 27], [32.87, 28.09], [35.11, 28.27], [35.34, 28.84], [35.11, 29.3], [31.49, 29.13]]];
    const paths: Path[] = traced.map((r) => r.map(([x, y]) => ({ x, y })));
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [{ id: "n", rgb: [20, 33, 61] }],
      objects: [
        { id: "f", name: "Navy outline", type: "fill", colorId: "n", paths, params: { fillStyle: "satin", lineArt: true, density: 0.4, underlay: true }, visible: true },
      ],
    };
    const st = generateDesign(project).filter((s) => !s.jump);
    // The leftover-patch mend traced band contours as separate solids and
    // tatami-filled the whole page inside the frame (15k stitches, 57m).
    // (away from the frame and from the two letter fragments up at y 24–30)
    const inside = st.filter((s) => s.x > 12 && s.x < 88 && s.y > 34 && s.y < 76);
    expect(inside.length).toBe(0);
    expect(st.length).toBeLessThan(4000);
  });
});

describe("line art: one satin-vs-bean decision per PEN, not per stroke", () => {
  it("both diagonals of an X drawn with one pen sew the same way", () => {
    // A 0.35mm box with an X inside; the diagonals trace a little wider
    // (~0.6mm, anti-aliasing), straddling the 0.55mm satin threshold — one
    // diagonal sewed as a heavy satin bar, the other as a thin bean.
    const band = (a: { x: number; y: number }, b: { x: number; y: number }, w: number): Path => {
      const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy);
      const nx = (-dy / L) * (w / 2), ny = (dx / L) * (w / 2);
      return [{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }, { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }];
    };
    const paths: Path[] = [
      band({ x: 10, y: 10 }, { x: 40, y: 10 }, 0.35),
      band({ x: 10, y: 40 }, { x: 40, y: 40 }, 0.35),
      band({ x: 10, y: 10 }, { x: 10, y: 40 }, 0.35),
      band({ x: 40, y: 10 }, { x: 40, y: 40 }, 0.35),
      band({ x: 12, y: 12 }, { x: 38, y: 38 }, 0.62),
      band({ x: 38, y: 12 }, { x: 12, y: 38 }, 0.48),
    ];
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [{ id: "k", rgb: [10, 10, 10] }],
      objects: [{ id: "x", name: "Ink lines", type: "fill", colorId: "k", paths, params: { fillStyle: "satin", lineArt: true, density: 0.4 }, visible: true }],
    };
    const st = generateDesign(project).filter((s) => !s.jump && !s.underlay);
    // Stitches near each diagonal (away from the centre crossing and the box).
    const nearDiag = (sign: 1 | -1) =>
      st.filter((s) => {
        const u = s.x - 25, v = s.y - 25;
        const off = sign > 0 ? Math.abs(u - v) / Math.SQRT2 : Math.abs(u + v) / Math.SQRT2;
        return off < 0.8 && Math.hypot(u, v) > 4 && Math.hypot(u, v) < 15;
      }).length;
    const a = nearDiag(1), b = nearDiag(-1);
    expect(Math.max(a, b) / Math.max(1, Math.min(a, b))).toBeLessThan(1.6);
  });
});

describe("line-art corners: a frame's sides are separate straight strokes", () => {
  it("a drawn window's outline sews ON its frame line, not sagging below it", () => {
    // The traced ink network of a line-art house, verbatim (7px pen on an
    // 800px drawing: 0.115mm/px, 4mm hoop margin). The left window's left,
    // bottom and right sides came out as ONE skeleton branch; smoothed whole,
    // the regularizer cut both corners and the outline hung below the frame.
    const traced: [number, number][][] = [[[20.15, 42.34], [25.33, 42.35], [25.33, 80.29], [74.54, 80.3], [74.55, 42.35], [79.74, 42.25], [49.95, 17.18]], [[49.91, 18.25], [77.63, 41.55], [22.26, 41.55]], [[73.63, 42.35], [73.63, 79.38], [56.15, 79.38], [56.15, 63.28], [43.73, 63.28], [43.73, 79.38], [26.25, 79.38], [26.25, 42.35]], [[32.23, 48.33], [32.23, 60.75], [45.8, 60.75], [45.8, 48.33]], [[54.08, 48.33], [54.08, 60.75], [67.65, 60.75], [67.65, 48.33]], [[38.56, 49.25], [38.56, 54.08], [33.15, 54.08], [33.15, 49.25]], [[44.88, 49.25], [44.88, 54.08], [39.48, 54.08], [39.48, 49.25]], [[60.41, 49.25], [60.41, 54.08], [55, 54.08], [55, 49.25]], [[66.73, 49.25], [66.73, 54.08], [61.33, 54.08], [61.33, 49.25]], [[38.56, 55], [38.56, 59.83], [33.15, 59.83], [33.15, 55]], [[44.88, 55], [44.88, 59.83], [39.48, 59.83], [39.48, 55]], [[60.41, 55], [60.41, 59.83], [55, 59.83], [55, 55]], [[66.73, 55], [66.73, 59.83], [61.33, 59.83], [61.33, 55]], [[55.23, 64.2], [55.23, 71.97], [54.95, 72.25], [54.03, 71.1], [53.11, 70.99], [52.01, 72.08], [52.24, 73.12], [52.99, 73.75], [53.8, 73.75], [55.23, 72.63], [55.23, 79.38], [44.65, 79.38], [44.65, 64.2]], [[15.1, 84.73], [15.15, 84.72], [15.3, 84.71], [15.54, 84.68], [15.86, 84.64], [16.26, 84.6], [16.74, 84.55], [17.27, 84.49], [17.86, 84.42], [18.5, 84.35], [19.18, 84.28], [19.9, 84.2], [20.64, 84.12], [21.4, 84.04], [22.18, 83.96], [22.96, 83.88], [23.74, 83.8], [24.52, 83.72], [25.28, 83.65], [26.02, 83.58], [26.73, 83.52], [27.4, 83.46], [28.04, 83.41], [28.6, 83.36], [29.17, 83.32], [29.74, 83.28], [30.31, 83.23], [30.88, 83.19], [31.45, 83.15], [32.02, 83.11], [32.59, 83.07], [33.16, 83.03], [33.74, 83], [34.31, 82.96], [34.89, 82.93], [35.47, 82.89], [36.06, 82.86], [36.64, 82.83], [37.24, 82.8], [37.83, 82.77], [38.43, 82.74], [39.03, 82.72], [39.64, 82.69], [40.25, 82.67], [40.87, 82.65], [41.49, 82.63], [42.12, 82.62], [42.76, 82.6], [43.29, 82.59], [43.84, 82.58], [44.39, 82.57], [44.94, 82.56], [45.5, 82.55], [46.06, 82.55], [46.62, 82.54], [47.19, 82.54], [47.77, 82.53], [48.34, 82.53], [48.92, 82.53], [49.5, 82.53], [50.09, 82.53], [50.68, 82.53], [51.27, 82.53], [51.86, 82.53], [52.45, 82.54], [53.05, 82.54], [53.64, 82.55], [54.24, 82.56], [54.84, 82.56], [55.44, 82.57], [56.04, 82.59], [56.64, 82.6], [57.24, 82.61], [57.84, 82.63], [58.44, 82.65], [59.05, 82.66], [59.65, 82.68], [60.25, 82.7], [60.84, 82.73], [61.44, 82.75], [62.04, 82.78], [62.63, 82.8], [63.23, 82.83], [63.82, 82.86], [64.44, 82.9], [65.09, 82.94], [65.76, 82.98], [66.45, 83.03], [67.17, 83.09], [67.9, 83.14], [68.64, 83.2], [69.4, 83.26], [70.16, 83.33], [70.94, 83.39], [71.71, 83.46], [72.49, 83.53], [73.26, 83.6], [74.04, 83.67], [74.8, 83.74], [75.56, 83.81], [76.3, 83.88], [77.03, 83.95], [77.75, 84.02], [78.44, 84.08], [79.11, 84.15], [79.76, 84.21], [80.38, 84.28], [80.97, 84.34], [81.53, 84.39], [82.05, 84.45], [82.53, 84.5], [82.98, 84.54], [83.38, 84.58], [83.74, 84.62], [84.05, 84.65], [84.31, 84.68], [84.51, 84.7], [84.66, 84.72], [84.76, 84.73], [84.79, 84.73], [84.5, 83.98], [73.23, 82.72], [50.12, 81.68], [28.04, 82.6], [15.38, 83.98]]];
    const project: Project = {
      ...createEmptyProject(),
      widthMm: 100,
      heightMm: 100,
      colors: [{ id: "k", rgb: [17, 17, 17] }],
      objects: [
        {
          id: "ink",
          name: "Ink lines",
          type: "fill",
          colorId: "k",
          paths: traced.map((r) => r.map(([x, y]) => ({ x, y }))),
          params: { fillStyle: "satin", lineArt: true, density: 0.4, underlay: true },
          visible: true,
        },
      ],
    };
    const st = generateDesign(project).filter((s) => !s.jump && !s.underlay && !s.travel);
    const px = (v: number) => v * 0.115 + 4;
    // Window frame's OUTER edge (rect 250..360 × 390..490px, 7px stroke);
    // x stops at 340px to stay clear of the door just below.
    const [L, T, B] = [px(246.5), px(386.5), px(493.5)];
    const near = st.filter((s) => s.x > L - 3 && s.x < px(340) && s.y > T - 3 && s.y < B + 3);
    const outside = near.filter((s) => s.x < L - 0.5 || s.y > B + 0.5);
    expect(outside.length).toBe(0);
  });
});
