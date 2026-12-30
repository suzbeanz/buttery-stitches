import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFont } from "../text/fonts";
import { layoutText } from "../text/layout";
import { createEmptyProject } from "../project";
import { pointInRings } from "../geometry";
import type { EmbObject, Path, Point } from "../../types/project";
import { designFor } from "./index";
import { bareLength, orderStrokes, walkInk } from "./letterroute";

const file = readFileSync(join(process.cwd(), "src/lib/text/fonts/Oswald-Medium.ttf"));
const font = parseFont(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);

function toRings(p: Point, rings: Path[]): number {
  let d = Infinity;
  for (const r of rings)
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      const dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1e-9)));
      d = Math.min(d, Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y));
    }
  return d;
}

/** Sew a word in the clean font: millimetres of thread lying in the open
 *  (over 0.35mm outside the letters) and how many times the thread is cut. */
function sew(content: string, heightMm: number): { exposed: number; trims: number } {
  const { object } = layoutText({ text: content, font, fontId: "oswald", heightMm, colorId: "c" } as Parameters<typeof layoutText>[0]);
  const move = (rs: Path[]) => rs.map((r) => r.map((p) => ({ x: p.x + 50, y: p.y + 50 })));
  const paths = move(object.paths);
  const word = {
    ...object,
    paths,
    satinCenterlines: object.satinCenterlines && move(object.satinCenterlines),
    text: { content, fontId: "oswald", heightMm, letterSpacingMm: 0 },
  } as EmbObject;
  const design = designFor({ ...createEmptyProject(), objects: [word], colors: [{ id: "c", rgb: [0, 0, 0], name: "Black" }] } as Parameters<typeof designFor>[0]);
  let exposed = 0;
  for (let i = 1; i < design.length; i++) {
    const a = design[i - 1], b = design[i];
    if (b.jump || b.trim) continue;
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(L / 0.1));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (!pointInRings(p, paths) && toRings(p, paths) > 0.35) exposed += L / n;
    }
  }
  return { exposed, trims: design.filter((s) => s.trim).length };
}

describe("thread between the strokes of a letter", () => {
  // Before: 2.6 to 4.7mm of thread across the openings.
  it.each([
    ["MNWHVK", 7],
    ["WILLOW", 9],
    ["MILLS", 7],
    ["HAVEN", 7],
    ["LOOM MILLS", 7],
  ])("%s at %dmm keeps its openings clear", (word, height) => {
    const { exposed, trims } = sew(word, height);
    expect(exposed).toBeLessThan(1);
    // At most one cut per letter: strokes inside a letter stay connected.
    expect(trims).toBeLessThanOrEqual(word.replace(" ", "").length);
  });

  it.each(["M", "W", "N", "H", "E"])("a single %s sews without a stray thread at any size", (letter) => {
    for (const height of [5, 7, 9, 12]) expect(sew(letter, height).exposed).toBeLessThan(0.3);
  });
});

describe("letter routing", () => {
  // A 10×10 U with 2mm strokes, open at the top.
  const U: Path[] = [
    [
      { x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 8 }, { x: 8, y: 8 },
      { x: 8, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 },
    ],
  ];

  it("measures the open fabric a straight move crosses", () => {
    expect(bareLength({ x: 1, y: 1 }, { x: 9, y: 1 }, U)).toBeGreaterThan(5);
    expect(bareLength({ x: 1, y: 9 }, { x: 9, y: 9 }, U)).toBe(0);
  });

  it("walks round the opening, not over it", () => {
    const way = walkInk({ x: 1, y: 1 }, { x: 9, y: 1 }, U)!;
    expect(way.length).toBeGreaterThan(2);
    for (let i = 1; i < way.length; i++) expect(bareLength(way[i - 1], way[i], U)).toBe(0);
  });

  it("finds no walk between separate shapes", () => {
    const apart: Path[] = [
      [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 2 }],
      [{ x: 6, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 2 }, { x: 6, y: 2 }],
    ];
    expect(walkInk({ x: 1, y: 1 }, { x: 7, y: 1 }, apart)).toBeNull();
  });

  it("sews the strokes end to end", () => {
    const left = [{ x: 1, y: 0 }, { x: 1, y: 9 }];
    const right = [{ x: 9, y: 0 }, { x: 9, y: 9 }];
    const base = [{ x: 1, y: 9 }, { x: 9, y: 9 }];
    const out = orderStrokes([left, right, base], null, U)!;
    for (let i = 1; i < out.length; i++) expect(out[i][0]).toEqual(out[i - 1].at(-1));
  });
});
