import { describe, expect, it } from "vitest";
import { splitFlatPatches } from "./facePatches";
import { detectLineArt, livePaintObjects } from "./livepaint";

type Rgb = [number, number, number];
const ORANGE: Rgb = [240, 138, 60];
const STRIPE: Rgb = [212, 111, 38]; // only 47 from the orange
const CREAM: Rgb = [255, 243, 224];
const PINK: Rgb = [244, 167, 160];
const INK: Rgb = [58, 36, 24];

/** Paint a picture from a colour function, 3×3 supersampled (blurred rims). */
function paint(W: number, H: number, at: (x: number, y: number) => Rgb): ImageData {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      const sum = [0, 0, 0];
      for (const dy of [0.17, 0.5, 0.83])
        for (const dx of [0.17, 0.5, 0.83]) at(i + dx, j + dy).forEach((v, c) => (sum[c] += v));
      data.set([sum[0] / 9, sum[1] / 9, sum[2] / 9, 255], (j * W + i) * 4);
    }
  return { width: W, height: H, data } as unknown as ImageData;
}
const inEllipse = (x: number, y: number, cx: number, cy: number, a: number, b: number) =>
  ((x - cx) / a) ** 2 + ((y - cy) / b) ** 2 <= 1;

/** An outlined head with two ears: orange above, cream below, a close-coloured forehead
 *  stripe, and a blush on the cream. Nothing inside has an outline. */
function head(): ImageData {
  return paint(600, 600, (x, y) => {
    if (!inEllipse(x, y, 300, 300, 260, 240)) {
      const ear = Math.min(Math.hypot(x - 110, y - 100), Math.hypot(x - 490, y - 100));
      return ear > 84 ? [255, 255, 255] : ear > 75 ? INK : ORANGE;
    }
    if (!inEllipse(x, y, 300, 300, 251, 231)) return INK;
    if (inEllipse(x, y, 190, 400, 36, 23)) return PINK;
    if (y > 330) return CREAM;
    if (y < 200 && Math.abs(x - 300) < (200 - y) * 0.45) return STRIPE;
    return ORANGE;
  });
}
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe("colour patches inside an outlined face", () => {
  const img = head();
  const found = detectLineArt(img);
  const res = livePaintObjects(img, found.suggestedColors, { mmPerPx: 0.15, offsetX: 0, offsetY: 0, removeBackground: true });

  it("suggests a thread for every drawn colour", () => {
    expect(found.isLineArt).toBe(true);
    expect(found.suggestedColors).toBe(5); // orange, stripe, cream, pink, ink
  });

  it("sews each patch in its own colour, unblended", () => {
    for (const want of [ORANGE, STRIPE, CREAM, PINK]) {
      expect(Math.min(...res.colors.map((c) => dist(c.rgb, want)))).toBeLessThan(12);
    }
  });

  it("keeps a floating blush a clean oval", () => {
    const pink = res.colors.find((c) => dist(c.rgb, PINK) < 12)!;
    const rings = res.objects.filter((o) => o.colorId === pink.id).flatMap((o) => o.paths);
    expect(rings).toHaveLength(1);
    for (const p of rings[0]) {
      const r = Math.hypot((p.x / 0.15 - 190) / 36, (p.y / 0.15 - 400) / 23);
      expect(r).toBeGreaterThan(0.9);
      expect(r).toBeLessThan(1.1);
    }
  });
});

describe("splitFlatPatches", () => {
  const split = (img: ImageData): number[] => {
    const counts = [img.width * img.height];
    splitFlatPatches(img, new Int32Array(counts[0]), counts, [0], 40, 2);
    return counts;
  };

  it("leaves soft shading alone instead of cutting it into bands", () => {
    // 55 apart end to end: no two flat colours, one slow blend.
    expect(split(paint(200, 200, (x) => [240 - x * 0.16, 138 - x * 0.16, 90 - x * 0.16]))).toHaveLength(1);
  });

  it("keeps TOUCHING patches of different colours apart", () => {
    const counts = split(paint(200, 200, (x, y) => (y < 120 ? ORANGE : x < 100 ? CREAM : STRIPE)));
    expect(counts).toHaveLength(3);
    expect(counts.reduce((a, b) => a + b)).toBe(200 * 200);
  });

  it("does not make a patch of the blurred rim between two colours", () => {
    const counts = split(paint(200, 200, (x) => (x < 80 ? ORANGE : x > 83 ? CREAM : [248, 190, 142])));
    expect(counts).toHaveLength(2);
  });
});
