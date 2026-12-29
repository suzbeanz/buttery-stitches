import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectTextClusters, smallTextLines, placeManualText, placeGuidedText, applyManualText } from "./manualText";
import { parseFont } from "../text/fonts";
import { makeObjectFromPaths } from "../objects";
import { pathsBounds } from "../geometry";
import { layoutText } from "../text/layout";
import type { EmbObject, Path } from "../../types/project";
import type { Font } from "opentype.js";

const here = dirname(fileURLToPath(import.meta.url));
function loadTtf(file: string): Font {
  const buf = readFileSync(join(here, "..", "text", "fonts", file));
  return parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

/** A square "glyph" block of side `s` mm centered at (cx,cy), as one fill object. */
function glyph(cx: number, cy: number, s: number, colorId: string): EmbObject {
  const h = s / 2;
  const ring: Path = [
    { x: cx - h, y: cy - h }, { x: cx + h, y: cy - h },
    { x: cx + h, y: cy + h }, { x: cx - h, y: cy + h },
  ];
  return makeObjectFromPaths("fill", [ring], colorId);
}

/** N glyph blocks in a row (a "word") — one object PER glyph. */
function word(x0: number, y: number, n: number, s: number, gap: number, colorId: string): EmbObject[] {
  return Array.from({ length: n }, (_, i) => glyph(x0 + i * (s + gap), y, s, colorId));
}

describe("detectTextClusters", () => {
  it("does NOT offer a word's counters (the page colour inside O/D/A) as a word of their own", () => {
    // Five 12mm squared O's in one black object, each with a 7mm counter; the
    // page colour fills the counters as one white object. The counters march
    // like a word too — they were read ("ADO" inside MEADOW) and sewn as white
    // lettering over the real word.
    const sq = (cx: number, cy: number, s: number, cw: boolean): Path => {
      const h = s / 2;
      const r = [{ x: cx - h, y: cy - h }, { x: cx + h, y: cy - h }, { x: cx + h, y: cy + h }, { x: cx - h, y: cy + h }];
      return cw ? r : r.reverse();
    };
    const xs = [10, 23.5, 37, 50.5, 64];
    const letters = makeObjectFromPaths("fill", xs.flatMap((x) => [sq(x, 30, 12, true), sq(x, 30, 7, false)]), "black");
    const counters = makeObjectFromPaths("fill", xs.map((x) => sq(x, 30, 7, true)), "white");
    const clusters = detectTextClusters([letters, counters]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].colorId).toBe("black");
    // The counter fill itself is left alone: on a badge it is the badge's own
    // colour, and removing it would leave fabric holes in the letters.
    expect(clusters[0].removeIds).toEqual([letters.id]);
  });

  it("does NOT offer two similar blobs (a cartoon's fists) as a text area", () => {
    // The exact false positive a user hit: two same-size compact blobs near
    // each other. Two members are never confidently a word (≥3 required).
    const fists = [glyph(20, 20, 8, "c1"), glyph(38, 24, 8, "c1")];
    expect(detectTextClusters(fists)).toHaveLength(0);
  });

  it("does NOT offer scattered same-size blobs off a common line as a word", () => {
    // Three blobs in a triangle — proximity-linked, but their centres don't
    // march along a line and the frame isn't word-shaped.
    const blobs = [glyph(20, 20, 8, "c1"), glyph(38, 30, 8, "c1"), glyph(24, 42, 8, "c1")];
    expect(detectTextClusters(blobs)).toHaveLength(0);
  });

  it("does NOT link blobs of different thread colors into one word", () => {
    const row = [glyph(20, 20, 5, "c1"), glyph(28, 20, 5, "c2"), glyph(36, 20, 5, "c1")];
    // c1 has only two members (too few); c2 has one — nothing qualifies.
    expect(detectTextClusters(row)).toHaveLength(0);
  });

  it("finds a horizontal row of similar glyphs as one cluster", () => {
    const objs = word(10, 20, 5, 4, 1.5, "c1"); // 5 letters, 4mm, at y=20
    const clusters = detectTextClusters(objs);
    expect(clusters.length).toBe(1);
    expect(Math.abs(clusters[0].angleDeg) % 180).toBeLessThan(5); // horizontal
    expect(clusters[0].heightMm).toBeGreaterThan(3);
    expect(clusters[0].heightMm).toBeLessThan(6);
    expect(clusters[0].removeIds.length).toBe(5);
  });

  it("reads a vertical (rotated) run's angle", () => {
    // 5 glyphs stacked in a column — the crest case.
    const objs = Array.from({ length: 5 }, (_, i) => glyph(30, 10 + i * 5.5, 4, "c1"));
    const clusters = detectTextClusters(objs);
    expect(clusters.length).toBe(1);
    expect(Math.abs(Math.abs(clusters[0].angleDeg) - 90)).toBeLessThan(5); // vertical
  });

  it("splits a big word and a small word of the same colour into two clusters", () => {
    // CITY (14mm) above ST LOUIS (4mm), both same colour, adjacent columns —
    // the exact merge that produced 20mm lettering before the size gate.
    const big = Array.from({ length: 4 }, (_, i) => glyph(50, 20 + i * 16, 14, "c1"));
    const small = Array.from({ length: 6 }, (_, i) => glyph(62, 20 + i * 5, 4, "c1"));
    const clusters = detectTextClusters([...big, ...small]);
    expect(clusters.length).toBe(2);
    const heights = clusters.map((c) => c.heightMm).sort((a, b) => a - b);
    expect(heights[0]).toBeLessThan(6); // the small word stayed small
    expect(heights[1]).toBeGreaterThan(12);
  });

  it("measures cap height correctly on a DIAGONAL run (no √2 inflation)", () => {
    // A word rotated to run at 45°: each 4mm letter is rotated with the baseline,
    // so its true extent PERPENDICULAR to the run is still 4mm. The old code
    // approximated each glyph as an axis-aligned square and projected its corners
    // onto the cross-axis → √2·4 ≈ 5.66mm (+41%), so re-typed diagonal crest text
    // came out ~40% too tall. It must now read ~4mm at any angle.
    const s = 4, deg = 45;
    const a = (deg * Math.PI) / 180;
    const ca = Math.cos(a), sa = Math.sin(a);
    const rotatedGlyph = (cx: number, cy: number): EmbObject => {
      const h = s / 2;
      const corners: [number, number][] = [[-h, -h], [h, -h], [h, h], [-h, h]];
      const ring: Path = corners.map(([x, y]) => ({ x: cx + x * ca - y * sa, y: cy + x * sa + y * ca }));
      return makeObjectFromPaths("fill", [ring], "c1");
    };
    const pitch = s + 1.5;
    const objs = Array.from({ length: 6 }, (_, i) => rotatedGlyph(20 + i * pitch * ca, 20 + i * pitch * sa));
    const clusters = detectTextClusters(objs, 1);
    expect(clusters.length).toBe(1);
    // True cap height is 4mm; accept a small tolerance, but nowhere near √2·4.
    expect(clusters[0].heightMm).toBeGreaterThan(3.5);
    expect(clusters[0].heightMm).toBeLessThan(4.6); // was ~5.66 before the fix
  });

  it("ignores a lone shape and a big logo mark (not text)", () => {
    const mark = makeObjectFromPaths("fill", [[
      { x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 0, y: 40 },
    ]], "c1"); // 40mm — way over glyph scale
    const lone = glyph(70, 70, 4, "c1"); // single glyph — a word needs ≥2
    expect(detectTextClusters([mark, lone]).length).toBe(0);
  });
});

describe("placeManualText", () => {
  const font = loadTtf("Oswald-Medium.ttf");

  it("replaces a named cluster with authored lettering at its position/size", () => {
    const objs = word(10, 20, 4, 5, 1.5, "c1");
    const clusters = detectTextClusters(objs);
    const res = placeManualText({
      assignments: { [clusters[0].id]: "TEST" },
      clusters, objects: objs, font, fontId: "oswald",
    });
    expect(res.placed).toBe(1);
    expect(res.textObjects.length).toBe(1);
    expect(res.textObjects[0].paths.length).toBeGreaterThan(0);
    // The lettering lands over the cluster (centre within a few mm).
    const b = pathsBounds(res.textObjects[0].paths)!;
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    expect(Math.abs(cx - clusters[0].cx)).toBeLessThan(3);
    expect(Math.abs(cy - clusters[0].cy)).toBeLessThan(3);
    // Its ink colour is inherited from the traced glyphs.
    expect(res.textObjects[0].colorId).toBe("c1");
  });

  it("leaves an unnamed cluster as the plain trace", () => {
    const objs = word(10, 20, 4, 5, 1.5, "c1");
    const clusters = detectTextClusters(objs);
    const res = placeManualText({ assignments: {}, clusters, objects: objs, font });
    expect(res.placed).toBe(0);
    expect(applyManualText(objs, res)).toBe(objs); // untouched
  });

  it("applyManualText drops the replaced glyphs and appends the lettering", () => {
    const objs = word(10, 20, 4, 5, 1.5, "c1");
    const clusters = detectTextClusters(objs);
    const res = placeManualText({
      assignments: { [clusters[0].id]: "HI" }, clusters, objects: objs, font, fontId: "oswald",
    });
    const out = applyManualText(objs, res);
    // All 4 traced glyph objects removed, 1 lettering object added.
    expect(out.length).toBe(1);
    for (const id of res.removeIds) expect(out.some((o) => o.id === id)).toBe(false);
  });
});

describe("placeGuidedText (keep original letterforms)", () => {
  const font = loadTtf("Oswald-Medium.ttf");

  it("guides each traced letter with its character's font topology, keeping the traced rings", () => {
    // Three letter blocks in a row → detected as one cluster; typed "ABC".
    const objs = word(10, 20, 3, 5, 1.5, "c1");
    const clusters = detectTextClusters(objs);
    expect(clusters.length).toBe(1);
    const res = placeGuidedText({
      assignments: { [clusters[0].id]: "ABC" }, clusters, objects: objs, font, fontId: "oswald",
    });
    expect(res.placed).toBe(1);
    expect(res.textObjects.length).toBe(3); // one guided object per letter
    // Each guided object reuses a TRACED region (original letterform), as satin.
    for (const o of res.textObjects) {
      expect(o.params.fillStyle).toBe("satin");
      expect(o.params.lineArt).toBe(true);
    }
  });

  it("does NOT guess when letter count != character count — leaves the plain trace", () => {
    const objs = word(10, 20, 3, 5, 1.5, "c1"); // 3 letters
    const clusters = detectTextClusters(objs);
    const res = placeGuidedText({
      assignments: { [clusters[0].id]: "HELLO" }, clusters, objects: objs, font, fontId: "oswald",
    });
    expect(res.placed).toBe(0); // 3 regions vs 5 chars → no guess
    expect(applyManualText(objs, res)).toBe(objs);
  });
});

describe("arched (circle) lettering", () => {
  const font = loadTtf("Oswald-Medium.ttf");
  // Badge text laid around a circle centred at (50,50), cap height 6mm,
  // exactly as the Text tool's circle mode lays it out.
  const arched = (text: string, side: "top" | "bottom"): EmbObject => {
    const { object } = layoutText({ text, font, heightMm: 6, colorId: "ink", circleRadiusMm: 30, circleSide: side });
    const b = pathsBounds(object.paths)!;
    // circle layout is centred on its own origin — move the circle centre to (50,50)
    const ox = 50 - (b.minX + b.maxX) / 2;
    const oy = side === "top" ? 50 - 30 - 3 - b.minY + (b.minY - b.minY) : 0;
    void oy;
    return { ...object, paths: object.paths.map((r) => r.map((p) => ({ x: p.x + ox, y: p.y }))) };
  };
  for (const side of ["top", "bottom"] as const) {
    it(`detects a ${side} arc as ONE word, measures its height along the radius, and retypes it on the same arc`, () => {
      const art = arched("STITCHWORKS", side);
      const plain = { ...art, text: undefined };
      const cl = detectTextClusters([plain]);
      expect(cl).toHaveLength(1);
      expect(cl[0].arc, "found as an arc").toBeDefined();
      expect(cl[0].arc!.top).toBe(side === "top");
      expect(cl[0].heightMm).toBeGreaterThan(5);
      expect(cl[0].heightMm).toBeLessThan(8.5);
      const res = placeManualText({ assignments: { [cl[0].id]: "STITCHWORKS" }, clusters: cl, objects: [plain], font });
      expect(res.placed).toBe(1);
      const placed = res.textObjects[0];
      expect(placed.text?.pathMm?.length).toBeGreaterThan(10);
      // Retyped lettering lands where the traced lettering was.
      const a = pathsBounds(art.paths)!, b = pathsBounds(placed.paths)!;
      for (const k of ["minX", "minY", "maxX", "maxY"] as const) expect(Math.abs(a[k] - b[k]), k).toBeLessThan(2.5);
      // …and every traced letter is inside the cluster (all dropped on replace).
      const out = applyManualText([plain], res);
      expect(out.some((o) => o.id === plain.id && o.paths.length > 0)).toBe(false);
    });
  }
  it("a straight word is still detected as straight (no arc)", () => {
    const { object } = layoutText({ text: "STITCHWORKS", font, heightMm: 6, colorId: "ink" });
    const cl = detectTextClusters([{ ...object, text: undefined }]);
    expect(cl).toHaveLength(1);
    expect(cl[0].arc).toBeUndefined();
  });
});

describe("smallTextLines — lettering that traced but won't read once stitched", () => {
  const font = loadTtf("Oswald-Medium.ttf");
  /** Glyph outlines whose CAPITALS stand `capMm` tall, centred at (50, y).
   *  layoutText sizes a line by its full extent (tails included), so a leading
   *  "H" is set with it, measured, and dropped. */
  const line = (text: string, capMm: number, y: number, deg = 0): Path[] => {
    const [h, ...rest] = layoutText({ text: `H${text}`, font, fontId: "oswald", heightMm: 10, colorId: "c", name: text }).object.paths;
    const hb = pathsBounds([h])!, b = pathsBounds(rest)!;
    const k = capMm / (hb.maxY - hb.minY), mx = (b.minX + b.maxX) / 2, my = (hb.minY + hb.maxY) / 2;
    const a = (deg * Math.PI) / 180, c = Math.cos(a), n = Math.sin(a);
    return rest.map((r) => r.map((p) => {
      const u = (p.x - mx) * k, v = (p.y - my) * k;
      return { x: 50 + u * c - v * n, y: y + u * n + v * c };
    }));
  };
  const fill = (paths: Path[]) => makeObjectFromPaths("fill", paths, "c1");

  it("reports the letters' own size, not the line's extent with its descenders", () => {
    for (const mm of [3, 4]) {
      for (const text of ["SINCE 2019", "garden supply"]) {
        const got = smallTextLines([fill(line(text, mm, 50))]);
        expect(got, `${text} ${mm}mm`).toHaveLength(1);
        expect(Math.abs(got[0] - mm), `${text} ${mm}mm read as ${got[0]}`).toBeLessThan(0.45);
      }
    }
  });
  it("stays quiet for lettering at the recommended size", () => {
    for (const text of ["SINCE 2019", "garden supply"]) expect(smallTextLines([fill(line(text, 5, 50))])).toHaveLength(0);
  });
  it("finds a caption even when stacked same-colour lines hide it from the text areas", () => {
    const art = [fill([...line("LOOM MILLS", 6, 40), ...line("SINCE EIGHTY", 4, 48), ...line("FINE WOOL GOODS", 3.5, 55)])];
    const areas = detectTextClusters(art, 0).filter((c) => (c.letterHeightMm ?? 99) < 4.5);
    const lines = smallTextLines(art);
    expect(lines).toHaveLength(2);
    expect(areas.length).toBeLessThan(2); // why text areas alone can't drive the warning
  });
  it("finds angled small text", () => {
    expect(smallTextLines([fill(line("SINCE 2019", 3.5, 50, 40))])).toHaveLength(1);
  });
  it("does not call a row of identical beads, or three feather marks, text", () => {
    expect(smallTextLines(word(10, 20, 10, 3, 1.5, "c1"))).toHaveLength(0);
    expect(smallTextLines([glyph(20, 20, 2, "c1"), glyph(26, 20, 3, "c1"), glyph(32, 20, 2.5, "c1")])).toHaveLength(0);
  });
});
