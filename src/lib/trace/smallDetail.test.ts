import { describe, it, expect } from "vitest";
import { tooSmallTextRows } from "./smallDetail";

const box = (x: number, y: number, w: number, h: number) => ({ minX: x, minY: y, maxX: x + w, maxY: y + h });

describe("tooSmallTextRows — dropped pieces that are really a line of text", () => {
  it("finds a tagline that shattered into sub-millimetre letter fragments", () => {
    // 1.5mm-tall caption, ~25 fragments along 30mm (the 10px "PREMIUM QUALITY" tagline).
    const frags = Array.from({ length: 25 }, (_, i) => box(35 + i * 1.2, 70 + (i % 3) * 0.1, 0.3, 1.0 + (i % 2) * 0.3));
    const rows = tooSmallTextRows(frags);
    expect(rows.length).toBe(1);
    expect(rows[0].maxX - rows[0].minX).toBeGreaterThan(25);
  });
  it("ignores scattered specks (noise, a stray dot) — they never line up", () => {
    const specks = Array.from({ length: 25 }, (_, i) => box((i * 37) % 90, (i * 53) % 90, 0.3, 0.3));
    expect(tooSmallTextRows(specks)).toEqual([]);
  });
  it("ignores a short cluster (a few dots, not a word)", () => {
    expect(tooSmallTextRows(Array.from({ length: 4 }, (_, i) => box(10 + i, 10, 0.3, 1)))).toEqual([]);
  });
  it("splits two captions far apart on the same baseline", () => {
    const a = Array.from({ length: 8 }, (_, i) => box(5 + i * 1.1, 50, 0.3, 1));
    const b = Array.from({ length: 8 }, (_, i) => box(60 + i * 1.1, 50, 0.3, 1));
    expect(tooSmallTextRows([...a, ...b]).length).toBe(2);
  });
});
