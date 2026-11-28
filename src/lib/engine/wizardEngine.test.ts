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
