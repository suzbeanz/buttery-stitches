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
