import { describe, it, expect } from "vitest";
import { createEmptyProject } from "../project";
import { fixStitches } from "../fix";
import { quantizeImage, sampleStride, borderBackgroundColor, type RasterImage } from "./quantize";
import { recognizeShape, snapTolMm } from "./recognize";
import { otsuThreshold, prepareLineForOcr, cleanOcrText, readingMatchesGlyphs, unrollArcBand } from "./ocrPrep";
import { applyManualText, detectTextClusters, type ManualTextResult } from "./manualText";
import { imageDataToObjects, livePaintObjects, detectLineArt, suggestColorCount } from "./index";
import type { EmbObject, Path } from "../../types/project";
import { tooSmallTextRows, SMALL_TEXT_WARN_MM, TEXT_READS_BEST_MM } from "./smallDetail";

/**
 * Regression locks for the image-wizard quality pass: each test pins one
 * defect found by driving real flat artwork (a badge, a cartoon, line art, and
 * the same badge saved as a lossy JPEG) through the wizard.
 */

function raster(w: number, h: number, paint: (x: number, y: number) => [number, number, number]): RasterImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const [r, g, b] = paint(x, y);
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  return { width: w, height: h, data };
}

/** Deterministic ±n jitter (no Math.random). */
const jitter = (x: number, y: number, n: number) => {
  const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return Math.round((v - Math.floor(v) - 0.5) * 2 * n);
};

describe("JPEG twins: one flat colour split by compression noise is re-united", () => {
  it("a noisy flat yellow disc on navy quantizes to ONE yellow, not two interleaved shades", () => {
    // Yellow disc whose pixels jitter ±10 in blue (what JPEG does to a flat
    // area); given a spare slot, k-means would split it into two twins.
    const img = raster(160, 160, (x, y) =>
      (x - 80) ** 2 + (y - 80) ** 2 < 55 ** 2 ? [242, 195, 48 + jitter(x, y, 10)] : [30, 42, 86],
    );
    const q = quantizeImage(img, 4);
    const yellows = q.palette.filter(([r, g, b]) => r > 200 && g > 160 && b < 110);
    expect(yellows.length).toBe(1);
  });

  it("close-but-separate colours that never interleave survive (cream cheek behind an outline on cream paper)", () => {
    // Cream paper, a dark outline ring, and a slightly different cream face
    // INSIDE it (ΔE≈5.6 — closer than a JPEG twin) — they never touch.
    const img = raster(160, 160, (x, y) => {
      const d = Math.hypot(x - 80, y - 80);
      if (d < 40) return [251, 243, 230];
      if (d < 48) return [42, 26, 16];
      return [255, 253, 248];
    });
    const q = quantizeImage(img, 3);
    expect(q.palette.length).toBe(3);
  });
});

describe("k-means seeds come from real colour areas, not scattered JPEG ringing", () => {
  it("a 10% light-blue area survives when ringing outliers are sprinkled along edges", () => {
    // White page, navy block, light-blue block, red dot — plus ~1% scattered
    // saturated outliers (what JPEG ringing leaves along every edge). Farthest-
    // point seeding used to spend slots on the outliers and fold the light
    // blue into white.
    const img = raster(200, 200, (x, y) => {
      const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const r = v - Math.floor(v);
      // ringing: each outlier a DIFFERENT colour (it spreads, never pools)
      if (r < 0.02) {
        const k = r / 0.02;
        return [Math.round(60 + 190 * k), Math.round(240 * (1 - k)), Math.round(120 + 120 * Math.sin(k * 40))];
      }
      if (x > 20 && x < 90 && y > 20 && y < 180) return [30, 54, 87];
      if (x > 110 && x < 180 && y > 20 && y < 90) return [168, 218, 220];
      if ((x - 145) ** 2 + (y - 140) ** 2 < 20 ** 2) return [228, 57, 69];
      return [255, 255, 255];
    });
    const q = quantizeImage(img, 5);
    const lightBlue = q.palette.some(([r, g, b]) => Math.abs(r - 168) < 20 && Math.abs(g - 218) < 20 && Math.abs(b - 220) < 20);
    expect(lightBlue).toBe(true);
  });
});

describe("shape snapping centres on the SHAPE, not its vertex density", () => {
  it("an unevenly sampled circle snaps concentric with the true circle", () => {
    // Dense vertices on one side (a noisy, anti-aliased stretch), sparse on
    // the other — the vertex mean drifts toward the dense side.
    const ring: Path = [];
    for (let i = 0; i < 400; i++) {
      const t = (i / 400) * Math.PI; // dense half
      ring.push({ x: 50 + 30 * Math.cos(t), y: 50 + 30 * Math.sin(t) });
    }
    for (let i = 0; i < 20; i++) {
      const t = Math.PI + (i / 20) * Math.PI; // sparse half
      ring.push({ x: 50 + 30 * Math.cos(t), y: 50 + 30 * Math.sin(t) });
    }
    const rec = recognizeShape(ring, 1.0);
    expect(rec?.kind).toBe("circle");
    const xs = rec!.ring.map((p) => p.x);
    const ys = rec!.ring.map((p) => p.y);
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(50, 0);
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(50, 0);
  });
});

describe("paper inside the lines of a pure line drawing", () => {
  const traceOpts = (w: number) => ({ mmPerPx: 80 / w, offsetX: 10, offsetY: 10, removeBackground: true });

  it("a black outline drawing on white flags its enclosed white as page (skipped by default)", () => {
    const img = raster(200, 200, (x, y) => {
      const d = Math.hypot(x - 100, y - 100);
      return d > 70 && d < 76 ? [15, 15, 15] : [255, 255, 255];
    }) as unknown as ImageData;
    const res = imageDataToObjects(img, 2, traceOpts(200));
    const white = res.objects.filter((o) => res.colors.find((c) => c.id === o.colorId)!.rgb[0] > 200);
    expect(white.length).toBeGreaterThan(0);
    expect(white.every((o) => o.suspectedBackground)).toBe(true);
    // The linework itself is never flagged.
    expect(res.objects.filter((o) => o.params.lineArt).every((o) => !o.suspectedBackground)).toBe(true);
  });

  it("white lettering on a SOLID black badge is artwork — never flagged", () => {
    const img = raster(200, 200, (x, y) => {
      const d = Math.hypot(x - 100, y - 100);
      if (d < 80 && x > 85 && x < 115 && y > 70 && y < 130) return [255, 255, 255];
      return d < 80 ? [15, 15, 15] : [255, 255, 255];
    }) as unknown as ImageData;
    const res = imageDataToObjects(img, 2, traceOpts(200));
    expect(res.objects.some((o) => o.suspectedBackground && !o.name.includes("ring"))).toBe(false);
  });
});

describe("line-art auto-detection covers pure, thin line drawings", () => {
  it("a thin outline leaf (~2% ink, one enclosed area) is detected as line art", () => {
    const img = raster(256, 256, (x, y) => {
      const e = ((x - 128) / 70) ** 2 + ((y - 128) / 110) ** 2;
      const onOutline = Math.abs(Math.sqrt(e) - 1) < 0.012; // ~2px pen line
      const onVein = Math.abs(x - 128) < 1 && Math.abs(y - 128) < 100;
      return onOutline || onVein ? [20, 20, 20] : [250, 248, 244];
    }) as unknown as ImageData;
    expect(detectLineArt(img).isLineArt).toBe(true);
  });

  it("a solid-filled badge (no thin network) is still NOT line art", () => {
    const img = raster(256, 256, (x, y) =>
      (x - 128) ** 2 + (y - 128) ** 2 < 100 ** 2 ? [29, 43, 85] : [255, 255, 255],
    ) as unknown as ImageData;
    expect(detectLineArt(img).isLineArt).toBe(false);
  });
});

describe("paper inside the lines — Line art (live paint) mode", () => {
  const opts = { mmPerPx: 80 / 200, offsetX: 10, offsetY: 10, removeBackground: true };
  // Two outlined shapes on white paper: a dark ring and a dark square frame.
  const drawing = (fillInside: [number, number, number] | null) =>
    raster(200, 200, (x, y) => {
      const d = Math.hypot(x - 70, y - 100);
      if (d > 40 && d < 46) return [15, 15, 15];
      const inSq = x > 120 && x < 180 && y > 70 && y < 130;
      const edge = inSq && (x < 126 || x > 174 || y < 76 || y > 124);
      if (edge) return [15, 15, 15];
      if (fillInside && d <= 40) return fillInside;
      return [255, 255, 255];
    }) as unknown as ImageData;

  it("a pure line drawing's enclosed paper is flagged, not sewn", () => {
    const res = livePaintObjects(drawing(null), 3, opts);
    const faces = res.objects.filter((o) => !o.params.lineArt && o.name !== "Ink solids");
    expect(faces.length).toBeGreaterThan(0);
    expect(faces.every((o) => o.suspectedBackground)).toBe(true);
  });

  it("once any face is coloured, light faces are deliberate art and stay", () => {
    const res = livePaintObjects(drawing([234, 127, 35]), 3, opts);
    expect(res.objects.some((o) => o.suspectedBackground)).toBe(false);
  });
});

describe("OCR line preparation", () => {
  it("Otsu splits a bimodal histogram between its modes", () => {
    const lum = new Uint8Array([...Array(50).fill(20), ...Array(50).fill(230)]);
    const t = otsuThreshold(lum);
    expect(t).toBeGreaterThanOrEqual(20);
    expect(t).toBeLessThan(230);
  });

  it("light-on-dark text is inverted to dark glyphs on white, with a white margin", () => {
    const img = raster(60, 20, (x, y) => (y > 6 && y < 14 && x > 10 && x < 50 && x % 4 < 2 ? [250, 250, 250] : [20, 30, 80]));
    const p = prepareLineForOcr(img);
    expect(p.inverted).toBe(true);
    expect(p.image.data[0]).toBe(255); // margin is white
    expect(p.inkFraction).toBeGreaterThan(0.05);
    expect(p.inkFraction).toBeLessThan(0.4);
  });

  it("only trusts a reading whose length fits the detected letter shapes", () => {
    // A cartoon's three carrot leaves read as "w" — never auto-filled.
    expect(readingMatchesGlyphs("w", 3)).toBe(false);
    expect(readingMatchesGlyphs("X", 1)).toBe(false);
    // Real words: one char per shape, give or take merged/dotted letters.
    expect(readingMatchesGlyphs("BUTTER", 6)).toBe(true);
    expect(readingMatchesGlyphs("EST 2026", 6)).toBe(true);
    expect(readingMatchesGlyphs("KITCHEN", 7)).toBe(true);
    // A long hallucination over a 3-blob cluster is rejected.
    expect(readingMatchesGlyphs("ABCDEFGHIJKL", 3)).toBe(false);
  });

  it("cleans recognizer output: trims stray edge punctuation, rejects symbol-only junk", () => {
    expect(cleanOcrText("  |EST 2026_ ")).toBe("EST 2026");
    expect(cleanOcrText("~~ -- ")).toBe("");
    expect(cleanOcrText("BUTTER!")).toBe("BUTTER!");
  });
});

describe("re-set text replaces ONLY the glyphs, and closes the holes they leave", () => {
  const rect = (x: number, y: number, w: number, h: number): Path => [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
  const glyphs = Array.from({ length: 5 }, (_, i) => rect(20 + i * 4.5, 40, 3, 4));
  const wrapper = rect(20, 60, 25, 12); // same colour, NOT text
  const white: EmbObject = { id: "w", name: "White fill", type: "fill", colorId: "white", paths: [...glyphs, wrapper], params: {}, visible: true };
  // Navy ground with letter-shaped holes where the white glyphs sit.
  const navy: EmbObject = {
    id: "n",
    name: "Navy fill",
    type: "fill",
    colorId: "navy",
    paths: [rect(5, 5, 90, 90), ...glyphs.map((g) => [...g].reverse())],
    params: {},
    visible: true,
  };
  const clusters = detectTextClusters([navy, white]).filter((c) => c.colorId === "white");

  it("finds the word and keeps the same-colour wrapper when the word is replaced", () => {
    expect(clusters.length).toBe(1);
    const lettering: EmbObject = { id: "t", name: "HELLO", type: "fill", colorId: "white", paths: [rect(21, 40, 20, 4)], params: {}, visible: true };
    const res: ManualTextResult = { textObjects: [lettering], removeIds: clusters[0].removeIds, placed: 1, replaced: clusters, closeHoles: true };
    const out = applyManualText([navy, white], res);
    const w = out.find((o) => o.id === "w");
    expect(w?.paths).toEqual([wrapper]); // glyphs gone, wrapper kept
    const n = out.find((o) => o.id === "n");
    expect(n?.paths.length).toBe(1); // letter holes closed: solid ground under the new type
    expect(out.find((o) => o.id === "t")).toBeTruthy();
  });

  it("a re-set word also drops the old letters' counter islands (no orphans poking out)", () => {
    // Dark letters on a page: each letter carries a counter hole, and the page
    // showing through it was traced as a separate light island object.
    const letters: Path[] = [];
    const counters: Path[] = [];
    for (let i = 0; i < 5; i++) {
      const x = 20 + i * 6;
      letters.push(rect(x, 40, 4, 6), [...rect(x + 1.2, 41.5, 1.6, 2)].reverse());
      counters.push(rect(x + 1.2, 41.5, 1.6, 2));
    }
    const ink: EmbObject = { id: "ink", name: "Black fill", type: "fill", colorId: "black", paths: letters, params: {}, visible: true };
    const page: EmbObject = { id: "pg", name: "White fill", type: "fill", colorId: "white", paths: counters, params: {}, visible: true };
    const cl = detectTextClusters([ink, page]).filter((c) => c.colorId === "black");
    expect(cl.length).toBe(1);
    const lettering: EmbObject = { id: "t", name: "WORDS", type: "fill", colorId: "black", paths: [rect(22, 40, 20, 6)], params: {}, visible: true };
    const out = applyManualText([ink, page], { textObjects: [lettering], removeIds: cl[0].removeIds, placed: 1, replaced: cl, closeHoles: true });
    expect(out.find((o) => o.id === "pg")).toBeUndefined(); // every island was an old counter
    expect(out.find((o) => o.id === "ink")).toBeUndefined(); // every glyph replaced
    expect(out.find((o) => o.id === "t")).toBeTruthy();
  });

  it("guided (same-shape) replacement swaps glyphs but leaves the ground's holes alone", () => {
    const res: ManualTextResult = { textObjects: [], removeIds: clusters[0].removeIds, placed: 1, replaced: clusters, closeHoles: false };
    const out = applyManualText([navy, white], res);
    expect(out.find((o) => o.id === "n")?.paths.length).toBe(navy.paths.length);
  });
});

describe("colour count and palette on flat cartoon art", () => {
  type C = [number, number, number];
  // Horizontal bands of exact colours with the given pixel shares.
  const bands = (w: number, h: number, cols: [C, number][]): RasterImage => {
    const rows: C[] = [];
    for (const [c, share] of cols) for (let i = 0; i < Math.round(share * h); i++) rows.push(c);
    return raster(w, h, (_x, y) => rows[Math.min(y, rows.length - 1)]);
  };
  it("the colour sampler never aliases onto a few columns (stride coprime with width)", () => {
    // 700px wide: the old stride of 140px saw only columns 0,140,…,560 — a
    // red area between them did not exist for the suggestion.
    const img = raster(700, 800, (x) => (x < 140 ? [30, 44, 85] : x >= 150 && x < 270 ? [229, 57, 70] : [255, 255, 255]));
    expect(suggestColorCount(img as unknown as ImageData, 2, 12)).toBe(3);
    for (const [total, width] of [[560000, 700], [640000, 800], [1000, 10]])
      expect(gcdOf(sampleStride(total, width, 4000), width)).toBe(1);
  });
  it("a solid sibling hue counts: a dark hill beside a mid-green one", () => {
    const img = bands(800, 800, [
      [[255, 255, 255], 0.6],
      [[92, 184, 92], 0.39],
      [[63, 143, 63], 0.01],
    ]);
    expect(suggestColorCount(img as unknown as ImageData, 2, 12)).toBe(3);
  });
  it("k-means at the true count returns the art's exact colours, no mud between them", () => {
    // An owl's palette with its real shares; seeding from the overall mean
    // left a greige centre (#beaa9c) owning two browns.
    const owl: [C, number][] = [
      [[255, 255, 255], 0.592],
      [[111, 71, 43], 0.129],
      [[232, 201, 160], 0.09],
      [[166, 117, 77], 0.051],
      [[139, 94, 60], 0.0505],
      [[192, 143, 98], 0.0417],
      [[245, 179, 53], 0.0127],
      [[36, 26, 20], 0.0068],
      [[240, 138, 36], 0.0062],
    ];
    const pal = quantizeImage(bands(700, 2000, owl), 9).palette;
    for (const [c] of owl) expect(Math.min(...pal.map((p) => (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2))).toBeLessThan(50);
  });
});

function gcdOf(a: number, b: number): number {
  return b === 0 ? a : gcdOf(b, a % b);
}

describe("a frame drawn to the image edge is design, the page inside it is not", () => {
  // White page, a 6px navy frame running off the edge, a thin inner frame
  // line, a red heart-ish disc in the middle.
  const NAVY: [number, number, number] = [20, 33, 61];
  const framed = (frameW: number) =>
    raster(400, 300, (x, y) => {
      const e = Math.min(x, y, 399 - x, 299 - y);
      if (e < frameW) return NAVY;
      if (e >= 22 && e < 25) return NAVY;
      if ((x - 200) ** 2 + (y - 150) ** 2 < 60 ** 2) return [214, 40, 40];
      return [255, 255, 255];
    });
  it("the background is the page behind the frame, not the frame", () => {
    expect(borderBackgroundColor(framed(6))).toEqual([255, 255, 255]);
    // A DEEP border band is a real background, frame logic stays out of it.
    expect(borderBackgroundColor(framed(40))).toEqual(NAVY);
  });
  it("traces the frame as navy design and offers the page as a skippable background", () => {
    const img = framed(6);
    const { colors, objects } = imageDataToObjects(img as unknown as ImageData, 3, { mmPerPx: 0.25, removeBackground: true });
    const navy = colors.find((c) => c.rgb[2] > 50 && c.rgb[0] < 40);
    expect(navy, "navy kept as a thread").toBeDefined();
    const navyObjs = objects.filter((o) => o.colorId === navy!.id);
    const xs = navyObjs.flatMap((o) => o.paths.flat().map((p) => p.x));
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(90); // the full-width frame (100mm canvas)
    const white = colors.find((c) => c.rgb[0] > 240 && c.rgb[1] > 240);
    for (const o of objects.filter((q) => q.colorId === white?.id)) expect(o.suspectedBackground, o.name).toBe(true);
  });
});

describe("the tracer reports what it drops as too small to stitch", () => {
  it("a tagline of 2×6px letter strokes under a logo comes back as a text row", () => {
    // 600×400 white page, a dark-red disc (the logo), and under it a caption
    // of tiny dark-red strokes — each under the 1mm² despeckle floor.
    const img = raster(600, 400, (x, y) => {
      if ((x - 300) ** 2 + (y - 170) ** 2 < 120 ** 2) return [106, 4, 15];
      if (y >= 330 && y < 336 && x >= 200 && x < 400 && x % 8 < 2) return [106, 4, 15];
      return [255, 255, 255];
    });
    const mmPerPx = 0.153;
    const r = imageDataToObjects(img as unknown as ImageData, 2, { mmPerPx, removeBackground: true, detail: "balanced" });
    const rows = tooSmallTextRows(r.tooSmall ?? []);
    expect(rows.length).toBe(1);
    expect(rows[0].maxX - rows[0].minX).toBeGreaterThan(25); // ~200px × 0.153
  });
});

describe("the too-small message never contradicts itself", () => {
  it("debris as tall as readable lettering is not reported as small text", () => {
    const row = (h: number) => Array.from({ length: 20 }, (_, i) => ({ minX: 10 + i * 2, minY: 50, maxX: 10.4 + i * 2, maxY: 50 + h }));
    expect(tooSmallTextRows(row(2))).toHaveLength(1);
    expect(tooSmallTextRows(row(TEXT_READS_BEST_MM + 0.2))).toHaveLength(0);
    expect(SMALL_TEXT_WARN_MM).toBeLessThan(TEXT_READS_BEST_MM);
  });
});

describe("unrollArcBand — arched text becomes a level strip for OCR", () => {
  // 200×200 px at 0.5mm/px (100mm). A dark band 4mm thick around a circle of
  // radius 30mm centred at (50,50)mm, inked only on the LEFT half (x < 50mm).
  const img = raster(200, 200, (x, y) => {
    const mx = x * 0.5 + 0.25, my = y * 0.5 + 0.25;
    const d = Math.hypot(mx - 50, my - 50);
    return Math.abs(d - 30) < 2 && mx < 50 ? [20, 20, 20] : [255, 255, 255];
  });
  const map = { mmPerPx: 0.5, offsetX: 0, offsetY: 0 };
  for (const top of [true, false]) {
    it(`${top ? "top" : "bottom"} arc: band level across the middle, read left→right`, () => {
      // 140° of arc centred on the top (or bottom), reading left→right.
      const sweep = (140 * Math.PI) / 180;
      const mid = top ? -Math.PI / 2 : Math.PI / 2;
      const arc = { cx: 50, cy: 50, r: 30, top, startRad: top ? mid - sweep / 2 : mid + sweep / 2, sweepRad: top ? sweep : -sweep };
      const strip = unrollArcBand(img, map, { heightMm: 4, lengthMm: sweep * 30, arc }, 4, 1);
      const dark = (u: number, v: number) => strip.data[(v * strip.width + u) * 4] < 128;
      const mid_v = Math.floor(strip.height / 2);
      const q1 = Math.floor(strip.width * 0.25), q3 = Math.floor(strip.width * 0.75);
      expect(dark(q1, mid_v), "left half inked").toBe(true);
      expect(dark(q3, mid_v), "right half blank").toBe(false);
      expect(dark(q1, 0), "pad row above the band is blank").toBe(false);
      expect(dark(q1, strip.height - 1), "pad row below the band is blank").toBe(false);
    });
  }
});

describe("hairline drawings (1px pen lines) are line art, not an empty trace", () => {
  // 800×800 white page; 1px dark-grey pen strokes, SEPARATE pieces: two circles
  // (a spiral's turns), a stem, and two leaf outlines beside it.
  const near = (d: number) => Math.abs(d) < 0.6;
  const img = raster(800, 800, (x, y) => {
    const ring = (cx: number, cy: number, r: number) => near(Math.hypot(x - cx, y - cy) - r);
    const leaf = (cx: number, cy: number) => near(Math.hypot((x - cx) / 2.4, y - cy) - 30);
    const ink = ring(160, 160, 40) || ring(160, 160, 90) || (near(x - 420) && y > 150 && y < 750) || leaf(560, 300) || leaf(280, 520);
    return ink ? [70, 70, 70] : [255, 255, 255];
  });
  it("is detected as line art", () => {
    // Point-sampled at detection size the lines became dots and the separate
    // strokes failed the one-network test; the Standard trace then dropped all.
    expect(detectLineArt(img as unknown as ImageData).isLineArt).toBe(true);
  });
  it("live paint traces every stroke (continuous, across the whole drawing)", () => {
    const r = livePaintObjects(img as unknown as ImageData, 2, { mmPerPx: 0.115, removeBackground: true });
    const ink = r.objects.find((o) => o.params.lineArt);
    expect(ink, "an ink-line object").toBeDefined();
    const xs = ink!.paths.flat().map((p) => p.x), ys = ink!.paths.flat().map((p) => p.y);
    // spans from the left circle (x≈70px) to the right leaf (x≈632px)
    expect((Math.max(...xs) - Math.min(...xs)) / 0.115).toBeGreaterThan(500);
    expect((Math.max(...ys) - Math.min(...ys)) / 0.115).toBeGreaterThan(600);
  });
});

describe("the wizard traces uploads at a resolution that keeps 1px detail", () => {
  it("caps at ≥1000px, not 512 (where hairline drawings traced to nothing and whiskers vanished)", async () => {
    const { MAX_TRACE_DIM_PX } = await import("../image");
    expect(MAX_TRACE_DIM_PX).toBeGreaterThanOrEqual(1000);
  });
});

describe("shape snapping never turns a small letter into a primitive", () => {
  // A 5mm-tall "D" outline (straight stem, round bowl) — within a FIXED 1mm
  // of an ellipse, so "GOODS" traced as "GOOOS".
  const D: Path = [];
  for (let i = 0; i <= 16; i++) {
    const a = -Math.PI / 2 + (i / 16) * Math.PI;
    D.push({ x: 10 + 2.5 * Math.cos(a), y: 10 + 2.5 * Math.sin(a) });
  }
  D.push({ x: 9.2, y: 12.5 }, { x: 8.8, y: 12.1 }, { x: 8.8, y: 7.9 }, { x: 9.2, y: 7.5 });
  it("a 5mm D keeps its straight stem", () => {
    expect(recognizeShape(D, 1.0)?.kind, "the old fixed 1mm snapped it").toBe("ellipse");
    const tol = snapTolMm(D);
    expect(tol).toBeLessThan(0.3);
    const rec = recognizeShape(D, tol);
    expect(rec?.kind === "ellipse" || rec?.kind === "circle").toBe(false);
  });
  it("a 40mm traced circle still snaps clean", () => {
    const ring: Path = [];
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * 2 * Math.PI;
      const wobble = 0.25 * Math.sin(i * 7);
      ring.push({ x: 50 + (20 + wobble) * Math.cos(a), y: 50 + (20 + wobble) * Math.sin(a) });
    }
    expect(recognizeShape(ring, snapTolMm(ring))?.kind).toBe("circle");
  });
});

describe("line-art colour suggestion counts patches drawn INSIDE a face", () => {
  it("an outlined orange face with darker stripes (no outline of their own) suggests the stripe colour too", () => {
    // 600×600 white page; a black-outlined orange disc with three darker
    // orange stripes painted inside it, and a black-outlined pink nose.
    const img = raster(600, 600, (x, y) => {
      const d = Math.hypot(x - 300, y - 300);
      const dn = Math.hypot(x - 300, y - 380);
      const e1 = Math.hypot(x - 230, y - 300), e2 = Math.hypot(x - 370, y - 300);
      if (Math.abs(d - 200) < 5 || Math.abs(dn - 30) < 4 || Math.abs(e1 - 28) < 4 || Math.abs(e2 - 28) < 4) return [40, 30, 25];
      if (dn < 30) return [247, 166, 183];
      if (e1 < 28 || e2 < 28) return [255, 255, 255];
      if (d < 200) {
        for (const sx of [250, 300, 350]) if (Math.abs(x - sx) < 10 && y > 140 && y < 230) return [217, 119, 43];
        return [244, 162, 89];
      }
      return [255, 255, 255];
    });
    const la = detectLineArt(img as unknown as ImageData);
    expect(la.isLineArt).toBe(true);
    // orange, stripe orange, pink, eye white + ink = 5 (the stripes, drawn
    // without an outline, were never counted: 4)
    expect(la.suggestedColors).toBe(5);
  });
});

describe("shape snapping never pushes the edge far off the artwork", () => {
  it("a quadrilateral with ARCHED top/bottom and slanted sides is not snapped to its rectangle", () => {
    // 76×64mm: top and bottom bow ~4.6mm, sides lean 2.3mm — the mean
    // distance to the box stays under the old 2mm gate, the worst is ~6mm.
    const ring: Path = [];
    const q = (t: number, a: [number, number], c: [number, number], b: [number, number]) => ({
      x: (1 - t) ** 2 * a[0] + 2 * (1 - t) * t * c[0] + t * t * b[0],
      y: (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * c[1] + t * t * b[1],
    });
    for (let i = 0; i < 40; i++) ring.push(q(i / 40, [9, 14], [46, 4.6], [83, 14]));
    for (let i = 0; i < 40; i++) ring.push({ x: 83 + (2.3 * i) / 40, y: 14 + (64 * i) / 40 });
    for (let i = 0; i < 40; i++) ring.push(q(i / 40, [85.3, 78], [46, 87.4], [6.9, 78]));
    for (let i = 0; i < 40; i++) ring.push({ x: 6.9 + (2.1 * i) / 40, y: 78 - (64 * i) / 40 });
    const rec = recognizeShape(ring, snapTolMm(ring));
    expect(rec?.kind).not.toBe("rectangle");
    expect(rec?.kind).not.toBe("roundedRect");
  });
  it("a traced (lightly jittered) rectangle still snaps", () => {
    const ring: Path = [];
    const j = (i: number) => 0.12 * Math.sin(i * 3.7);
    for (let i = 0; i < 40; i++) ring.push({ x: 10 + (60 * i) / 40, y: 10 + j(i) });
    for (let i = 0; i < 30; i++) ring.push({ x: 70 + j(i), y: 10 + (40 * i) / 30 });
    for (let i = 0; i < 40; i++) ring.push({ x: 70 - (60 * i) / 40, y: 50 + j(i) });
    for (let i = 0; i < 30; i++) ring.push({ x: 10 + j(i), y: 50 - (40 * i) / 30 });
    expect(recognizeShape(ring, snapTolMm(ring))?.kind).toBe("rectangle");
  });
});

describe("a shape sitting inside another colour sews ON TOP of it", () => {
  it("a logo's blue letter inside the yellow field traces after the yellow, the blue band before it", () => {
    // Blue band ring around a yellow field; a blue "O" (ring) sits in the
    // field. Band and letter share the thread, so they traced as ONE object
    // sewn before the yellow — whose edges and travel then lay over the O.
    const BLUE: [number, number, number] = [29, 63, 143];
    const img = raster(600, 600, (x, y) => {
      const d = Math.hypot(x - 300, y - 300);
      const o = Math.hypot(x - 300, y - 330);
      if (d >= 220 && d < 270) return BLUE;
      if (d < 220) return o >= 40 && o < 70 ? BLUE : [242, 194, 48];
      return [255, 255, 255];
    });
    const { colors, objects } = imageDataToObjects(img as unknown as ImageData, 2, { mmPerPx: 0.15, removeBackground: true, detail: "balanced" });
    const blue = colors.find((c) => c.rgb[2] > 120)!.id;
    const yellowIdx = objects.findIndex((o) => o.colorId !== blue);
    const spanX = (o: (typeof objects)[number]) => {
      const xs = o.paths.flat().map((p) => p.x);
      return Math.max(...xs) - Math.min(...xs);
    };
    const letter = objects.findIndex((o) => o.colorId === blue && spanX(o) < 25);
    const band = objects.findIndex((o) => o.colorId === blue && spanX(o) > 60);
    expect(letter, "the O is its own object").toBeGreaterThanOrEqual(0);
    expect(band).toBeLessThan(yellowIdx);
    expect(letter).toBeGreaterThan(yellowIdx);
  });
});

describe("small drawn details survive the trace and Clean up", () => {
  it("consolidation keeps a drawn shade-mark (~300px) but melts a 36px fleck and a 1px JPEG ribbon", async () => {
    const { _consolidateRegions } = await import("./quantize");
    // Label map: a tan field (0) with an owl-chevron-sized island (1, 20×15px)
    // of a darker tan-brown — ~77 apart on the clustering metric, mostly
    // lightness — and a 6×6 fleck (2). The 150 radius melted the chevrons.
    const W = 600, H = 600;
    const labels = new Int16Array(W * H);
    for (let y = 60; y < 75; y++) for (let x = 60; x < 80; x++) labels[y * W + x] = 1;
    for (let y = 440; y < 446; y++) for (let x = 440; x < 446; x++) labels[y * W + x] = 2;
    // …and a JPEG compression blotch: same colour, MORE pixels (120), but a
    // ragged 1px ribbon — no body. It must melt, or a q60 JPEG monogram gains
    // two noise threads that break its "EST 1998" apart.
    // (a 4-connected staircase: right 3, down 1, …)
    for (let i = 0, x = 200, y = 300; i < 120; i++) {
      labels[y * W + x] = 3;
      if (i % 4 === 3) y++;
      else x++;
    }
    const palette: [number, number, number][] = [[232, 201, 154], [176, 122, 66], [150, 120, 90], [176, 122, 66]];
    _consolidateRegions(labels, W, H, palette);
    expect(labels[67 * W + 70]).toBe(1); // the mark keeps its colour
    expect(labels[442 * W + 442]).toBe(0); // the fleck melts into the field
    expect(labels[300 * W + 200]).toBe(0); // the ribbon melts too
  });
  it("a 1.4mm dot traced as a small square is not stripped as a sliver", () => {
    // Its mean width (2A/P) lands at ~0.5mm — the sliver cut — but it is a
    // compact dot, not long thin fringe.
    const dot: Path = [{ x: 10, y: 10 }, { x: 10.58, y: 10.58 }, { x: 10, y: 11.16 }, { x: 9.42, y: 10.58 }];
    const big: Path = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 0, y: 40 }];
    const project = { ...createEmptyProject(), objects: [
      { id: "b", name: "Body", type: "fill", colorId: "c", paths: [big], params: {}, visible: true },
      { id: "d", name: "Dots", type: "fill", colorId: "k", paths: [dot, dot.map((p) => ({ x: p.x + 20, y: p.y }))], params: {}, visible: true },
    ] } as unknown as Parameters<typeof fixStitches>[0];
    const fixed = fixStitches(project);
    expect(fixed.objects.find((o) => o.id === "d")?.paths.length).toBe(2);
  });
});
