import { describe, it, expect } from "vitest";
import {
  quantizeImage,
  medianCut,
  kmeansPalette,
  borderBackgroundColor,
  removeInnerBackdrop,
  type RGB,
  type RasterImage,
} from "./quantize";

/** Build a RasterImage from a per-pixel painter. */
function image(
  w: number,
  h: number,
  paint: (x: number, y: number) => [number, number, number, number],
): RasterImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const [r, g, b, a] = paint(x, y);
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  return { width: w, height: h, data };
}

function distinctColors(img: RasterImage): Set<string> {
  const s = new Set<string>();
  for (let i = 0; i < img.width * img.height; i++) {
    const o = i * 4;
    if (img.data[o + 3] === 0) continue;
    s.add(`${img.data[o]},${img.data[o + 1]},${img.data[o + 2]}`);
  }
  return s;
}

describe("medianCut", () => {
  it("returns the requested number of palette colors", () => {
    const colors: RGB[] = [];
    for (let i = 0; i < 100; i++) colors.push([i * 2, 255 - i, (i * 5) % 256]);
    expect(medianCut(colors, 4)).toHaveLength(4);
  });

  it("separates two clusters into two palette colors", () => {
    const colors: RGB[] = [];
    for (let i = 0; i < 20; i++) colors.push([240, 10, 10]); // red cluster
    for (let i = 0; i < 20; i++) colors.push([10, 10, 240]); // blue cluster
    const pal = medianCut(colors, 2);
    expect(pal).toHaveLength(2);
    // One palette entry is reddish, the other bluish.
    const reddish = pal.some((c) => c[0] > 150 && c[2] < 100);
    const bluish = pal.some((c) => c[2] > 150 && c[0] < 100);
    expect(reddish && bluish).toBe(true);
  });
});

describe("quantizeImage", () => {
  it("reduces a gradient to at most N colors", () => {
    const img = image(32, 32, (x) => [x * 8, 128, 255 - x * 8, 255]);
    const q = quantizeImage(img, 4);
    expect(distinctColors(q).size).toBeLessThanOrEqual(4);
  });

  it("keeps transparent pixels transparent", () => {
    const img = image(8, 8, (x) => (x < 4 ? [200, 0, 0, 255] : [0, 0, 0, 0]));
    const q = quantizeImage(img, 2);
    // A right-side pixel stays transparent.
    const o = (0 * 8 + 6) * 4;
    expect(q.data[o + 3]).toBe(0);
  });

  it("snaps a two-color image cleanly (no fringe)", () => {
    const img = image(16, 16, (x) => (x < 8 ? [220, 20, 30, 255] : [20, 60, 200, 255]));
    const q = quantizeImage(img, 2);
    expect(distinctColors(q).size).toBe(2);
  });

  it("majority-filters single-pixel speckle out of a flat field", () => {
    // A 64×64 red field with one lone blue pixel in the interior. The blue speck
    // is outvoted 8:1 by its neighbours, so the cleaned output is solid red — the
    // kind of quantization fleck that would otherwise become its own trimmed region.
    const img = image(64, 64, (x, y) =>
      x === 20 && y === 20 ? [20, 60, 200, 255] : [220, 20, 30, 255],
    );
    const q = quantizeImage(img, 2);
    const o = (20 * 64 + 20) * 4;
    expect([q.data[o], q.data[o + 1], q.data[o + 2]]).toEqual([220, 20, 30]);
  });

  it("preserves a solid block bigger than the filter kernel", () => {
    // A 6×6 blue block survives the majority filter (its interior keeps a blue
    // majority), so genuine detail is not eroded away.
    const img = image(64, 64, (x, y) =>
      x >= 20 && x < 26 && y >= 20 && y < 26 ? [20, 60, 200, 255] : [220, 20, 30, 255],
    );
    const q = quantizeImage(img, 2);
    const o = (22 * 64 + 22) * 4; // center of the block
    expect([q.data[o], q.data[o + 1], q.data[o + 2]]).toEqual([20, 60, 200]);
  });

  it("consolidates a small similar-color island but keeps a high-contrast feature", () => {
    // A light-tan field with two small blobs: a soft-brown one (a shading fleck,
    // close in color) and a near-black one (a feature, like an eye). After cleanup
    // the soft-brown fleck has melted into the tan around it, while the dark blob
    // stays its own color — exactly how consolidation must behave on a face.
    const tan: RGB = [210, 180, 140];
    const soft: RGB = [150, 120, 90]; // ~100 from tan → merges
    const dark: RGB = [30, 25, 20]; // ~250 from tan → preserved
    const inBlob = (x: number, y: number, cx: number, cy: number) =>
      x >= cx && x < cx + 6 && y >= cy && y < cy + 6;
    const img = image(100, 100, (x, y) => {
      if (inBlob(x, y, 20, 20)) return [...soft, 255];
      if (inBlob(x, y, 70, 70)) return [...dark, 255];
      return [...tan, 255];
    });
    const q = quantizeImage(img, 3);
    const at = (x: number, y: number) => {
      const o = (y * 100 + x) * 4;
      return [q.data[o], q.data[o + 1], q.data[o + 2]];
    };
    const field = at(0, 0); // the consolidated tan
    expect(at(22, 22)).toEqual(field); // soft-brown fleck merged into the field
    expect(at(72, 72)).not.toEqual(field); // dark feature preserved
  });

  it("leaves a clean flat-color design untouched", () => {
    // Two large halves: nothing to consolidate, so both colors survive intact —
    // a logo/flat-art import is not altered by the cleanup.
    const img = image(80, 80, (x) => (x < 40 ? [200, 30, 40, 255] : [30, 70, 200, 255]));
    const q = quantizeImage(img, 2);
    expect(distinctColors(q).size).toBe(2);
  });
});

describe("quantizeImage detail rescue", () => {
  const at = (q: RasterImage, x: number, y: number) => {
    const o = (y * q.width + x) * 4;
    return [q.data[o], q.data[o + 1], q.data[o + 2]] as RGB;
  };
  const isDark = (c: RGB) => c[0] < 70 && c[1] < 70 && c[2] < 70;

  it("restores an eye that consolidation dissolved into near-enough dark fur", () => {
    // Eye-black vs dark-brown sits at ~10,300 (chroma-weighted) — INSIDE the
    // 150² consolidation gate — so a sub-0.4%-area eye legally dissolves into
    // the fur around it. The rescue pass runs last precisely to hand it back.
    const brown: RGB = [90, 60, 30];
    const tan: RGB = [205, 160, 110];
    const eye: RGB = [20, 18, 16];
    const img = image(200, 200, (x, y) => {
      if (Math.hypot(x - 60, y - 60) < 7) return [...eye, 255]; // ~154px < 0.4% of 40k
      return y < 100 ? [...brown, 255] : [...tan, 255];
    });
    const q = quantizeImage(img, 3);
    expect(isDark(at(q, 60, 60))).toBe(true);
    // Restored to its EXISTING palette entry — no extra slot burned.
    expect(q.palette.length).toBe(3);
  });

  it("rescues BOTH eyes, sharing the one restored slot between look-alikes", () => {
    // Two sub-consolidation-size eyes on dark fur: both dissolve into the
    // brown (each ~154px < 0.4% of 40k, within the 150² gate), and the rescue
    // hands both back to the SAME still-existing eye palette entry.
    const brown: RGB = [90, 60, 30];
    const tan: RGB = [205, 160, 110];
    const eye: RGB = [20, 18, 16];
    const img = image(200, 200, (x, y) => {
      if (Math.hypot(x - 50, y - 50) < 7) return [...eye, 255];
      if (Math.hypot(x - 150, y - 50) < 7) return [...eye, 255];
      return y < 100 ? [...brown, 255] : [...tan, 255];
    });
    const q = quantizeImage(img, 3);
    expect(isDark(at(q, 50, 50)), `eye 1 got ${at(q, 50, 50)}`).toBe(true);
    expect(isDark(at(q, 150, 50)), `eye 2 got ${at(q, 150, 50)}`).toBe(true);
    expect(q.palette.length).toBe(3);
  });

  it("does NOT rescue a thin anti-alias band (the thinness gate)", () => {
    // Black|white with a 3px linear ramp: the mid-greys sit ~13,000 from both
    // sides (well past the rescue threshold) but the clump is a ribbon — a
    // blend band, not a feature.
    const img = image(200, 200, (x) => {
      const t = Math.max(0, Math.min(1, (x - 98.5) / 3));
      const v = Math.round(20 + t * 210);
      return [v, v, v, 255];
    });
    const q = quantizeImage(img, 2);
    expect(distinctColors(q).size).toBeLessThanOrEqual(2);
  });

  it("does NOT rescue a wide soft gradient between two colors (the segment gate)", () => {
    // An 8px ramp is thicker than the sliver bar, but its mean color lies on
    // the segment between its two bordering palette colors — still a blend.
    const img = image(200, 200, (x) => {
      const t = Math.max(0, Math.min(1, (x - 96) / 8));
      const v = Math.round(20 + t * 210);
      return [v, v, v, 255];
    });
    const q = quantizeImage(img, 2);
    expect(distinctColors(q).size).toBeLessThanOrEqual(2);
  });

  it("caps rescue slots and stays deterministic", () => {
    // Seven mutually-distinct saturated blobs on a two-field image at n=2:
    // rescue may add at most 4 extra palette entries, largest features first,
    // and two identical runs produce identical output.
    const hues: RGB[] = [
      [220, 30, 30],
      [30, 180, 40],
      [30, 60, 220],
      [230, 210, 40],
      [200, 40, 190],
      [40, 200, 210],
      [240, 140, 30],
    ];
    const paint = (x: number, y: number): [number, number, number, number] => {
      for (let k = 0; k < hues.length; k++) {
        const cx = 30 + (k % 4) * 45;
        const cy = 40 + Math.floor(k / 4) * 90;
        if (Math.hypot(x - cx, y - cy) < 8) return [...hues[k], 255];
      }
      return y < 100 ? [140, 140, 140, 255] : [70, 70, 70, 255];
    };
    const q1 = quantizeImage(image(200, 200, paint), 2);
    const q2 = quantizeImage(image(200, 200, paint), 2);
    expect(q1.palette.length).toBeLessThanOrEqual(2 + 4);
    expect(q1.palette).toEqual(q2.palette);
    expect([...q1.data]).toEqual([...q2.data]);
  });
});

describe("kmeansPalette", () => {
  const near = (p: RGB[], r: number, g: number, b: number) =>
    p.some((c) => Math.abs(c[0] - r) < 40 && Math.abs(c[1] - g) < 40 && Math.abs(c[2] - b) < 40);

  it("keeps distinct hues separate even when one color dominates", () => {
    // 90% cream + a little red + a little blue: median-cut tends to merge red &
    // blue under the cream's weight; k-means should keep all three.
    const samples: RGB[] = [];
    for (let i = 0; i < 90; i++) samples.push([245, 238, 200]);
    for (let i = 0; i < 6; i++) samples.push([200, 48, 44]);
    for (let i = 0; i < 6; i++) samples.push([40, 70, 150]);
    const pal = kmeansPalette(samples, 3);
    expect(pal).toHaveLength(3);
    expect(near(pal, 245, 238, 200)).toBe(true);
    expect(near(pal, 200, 48, 44)).toBe(true);
    expect(near(pal, 40, 70, 150)).toBe(true);
  });

  it("is deterministic", () => {
    const samples: RGB[] = Array.from({ length: 50 }, (_, i) => [i * 5, 255 - i * 5, 100] as RGB);
    expect(kmeansPalette(samples, 4)).toEqual(kmeansPalette(samples, 4));
  });
});

describe("borderBackgroundColor", () => {
  it("returns the dominant border color, not the (bigger) center subject", () => {
    // Cream border, a large dark subject filling the middle.
    const img = image(20, 20, (x, y) =>
      x > 4 && x < 16 && y > 4 && y < 16 ? [30, 30, 30, 255] : [245, 238, 200, 255],
    );
    expect(borderBackgroundColor(img)).toEqual([245, 238, 200]);
  });

  it("returns null for a fully transparent border", () => {
    const img = image(8, 8, () => [0, 0, 0, 0]);
    expect(borderBackgroundColor(img)).toBeNull();
  });
});

describe("removeInnerBackdrop", () => {
  const at = (img: RasterImage, x: number, y: number) => {
    const o = (y * img.width + x) * 4;
    return { r: img.data[o], g: img.data[o + 1], b: img.data[o + 2], a: img.data[o + 3] };
  };

  /** Clipart-on-a-card: transparent margins, a white card, a green rect subject
   *  with a white island inside it (the classic white-ball-on-a-green). */
  const cardScene = (x: number, y: number): [number, number, number, number] => {
    if (x < 15 || x >= 45) return [0, 0, 0, 0]; // transparent margins
    if (x >= 28 && x < 32 && y >= 18 && y < 22) return [255, 255, 255, 255]; // island
    if (x >= 20 && x < 40 && y >= 10 && y < 30) return [40, 160, 60, 255]; // subject
    return [255, 255, 255, 255]; // the card
  };

  it("strips the card, keeps the subject AND its same-colour interior island", () => {
    const res = removeInnerBackdrop(image(60, 40, cardScene));
    expect(res).not.toBeNull();
    const { image: out, card } = res!;
    expect(card[0]).toBeGreaterThan(250); // the card was the white
    expect(at(out, 17, 2).a).toBe(0); // card pixel → transparent
    expect(at(out, 25, 20).a).toBe(255); // subject survives
    expect(at(out, 30, 20).a).toBe(255); // interior white island survives
    expect(at(out, 5, 5).a).toBe(0); // margins stay transparent
  });

  it("peels a thin frame line first, then the card behind it", () => {
    const framed = image(60, 40, (x, y) => {
      const c = cardScene(x, y);
      if (c[3] === 0) return c;
      // a 2px grey border line around the card, as downloaded images often have
      if (x < 17 || x >= 43 || y < 2 || y >= 38) return [128, 128, 128, 255];
      return c;
    });
    const res = removeInnerBackdrop(framed);
    expect(res).not.toBeNull();
    const { image: out } = res!;
    expect(at(out, 16, 20).a).toBe(0); // frame stripped
    expect(at(out, 20, 20).a).toBe(255); // subject survives (x=20 is subject)
    expect(at(out, 25, 5).a).toBe(0); // card behind the frame stripped too
  });

  it("never strips a transparent-PNG logo's own outer colour", () => {
    // A green disc on transparency — the subject itself meets the transparent
    // border, and its silhouette is not rectangular.
    const logo = image(60, 60, (x, y) => {
      const dx = x - 30, dy = y - 30;
      return dx * dx + dy * dy <= 400 ? [40, 160, 60, 255] : [0, 0, 0, 0];
    });
    expect(removeInnerBackdrop(logo)).toBeNull();
  });

  it("returns null for an opaque border (the opaque-background path handles it)", () => {
    const img = image(40, 40, (x, y) =>
      x >= 10 && x < 30 && y >= 10 && y < 30 ? [200, 40, 40, 255] : [255, 255, 255, 255],
    );
    expect(removeInnerBackdrop(img)).toBeNull();
  });

  it("stops peeling at the card: a rectangular subject layer behind it survives", () => {
    // White card on transparent margins; ON the card a rectangular green field
    // with a red mark inside. Stripping must take the card and STOP — the green
    // field is the subject (it is rectangular and dominates the new boundary,
    // but the card was the first LARGE strip).
    const img = image(60, 40, (x, y) => {
      if (x < 15 || x >= 45) return [0, 0, 0, 0];
      if (x >= 22 && x < 26 && y >= 16 && y < 20) return [220, 40, 40, 255]; // red mark
      if (x >= 19 && x < 41 && y >= 8 && y < 32) return [40, 160, 60, 255]; // green field
      return [255, 255, 255, 255]; // the card
    });
    const res = removeInnerBackdrop(img);
    expect(res).not.toBeNull();
    const { image: out } = res!;
    expect(at(out, 16, 3).a).toBe(0); // card stripped
    expect(at(out, 20, 10).a).toBe(255); // green field survives
    expect(at(out, 23, 17).a).toBe(255); // red mark survives
  });

  it("leaves a solid one-colour rectangle alone — it IS the subject, not a card", () => {
    const img = image(60, 40, (x) => (x < 15 || x >= 45 ? [0, 0, 0, 0] : [40, 80, 200, 255]));
    expect(removeInnerBackdrop(img)).toBeNull();
  });
});

describe("blend-sliver dissolution", () => {
  it("dissolves a thin anti-alias band between two colours", () => {
    // Black region | 2px mid-grey blend band | white region. The grey is exactly
    // the AA ribbon a source's edge smoothing produces; it must flow into its
    // two sides instead of surviving as its own colour.
    const img = image(90, 90, (x) => {
      if (x < 40) return [20, 20, 20, 255];
      if (x < 43) return [138, 138, 138, 255];
      return [250, 250, 250, 255];
    });
    const q = quantizeImage(img, 3);
    expect(distinctColors(q).size).toBeLessThanOrEqual(2);
  });

  it("keeps a blobby intermediate-coloured FEATURE (a grey hubcap)", () => {
    // Same grey, but as a 20×20 disc inside the white — a real feature, thick,
    // must survive even though its colour sits between black and white.
    const img = image(90, 90, (x, y) => {
      if (x < 30) return [20, 20, 20, 255];
      if ((x - 60) ** 2 + (y - 45) ** 2 <= 100) return [138, 138, 138, 255];
      return [250, 250, 250, 255];
    });
    const q = quantizeImage(img, 3);
    const grey = [...distinctColors(q)].some((c) => {
      const [r, g, b] = c.split(",").map(Number);
      return r > 90 && r < 190 && Math.abs(r - g) < 25 && Math.abs(g - b) < 25;
    });
    expect(grey).toBe(true);
  });
});

describe("perceptual (chroma-weighted) clustering", () => {
  it("keeps a pale-blue region distinct from white (window glass on a page)", () => {
    // Light blue (191,226,252) vs white: nearly equal luma, clearly different
    // chroma. Plain RGB euclidean merges them; the weighted metric must not.
    const samples: RGB[] = [];
    for (let i = 0; i < 700; i++) samples.push([250, 250, 250]);
    for (let i = 0; i < 80; i++) samples.push([191, 226, 252]);
    for (let i = 0; i < 180; i++) samples.push([210, 30, 35]);
    for (let i = 0; i < 120; i++) samples.push([10, 10, 12]);
    const pal = kmeansPalette(samples, 4);
    const paleBlue = pal.some((c) => c[2] > 235 && c[2] - c[0] > 30);
    expect(paleBlue).toBe(true);
  });
});

describe("removeInnerBackdrop — only paper is a backing card", () => {
  it("keeps a saturated patch rectangle carrying the design (it IS the subject)", () => {
    // A teal patch with a yellow star on transparency: rectangular and
    // dominant at the transparent boundary, but no backing card is teal.
    const img = image(60, 40, (x, y) => {
      if (x < 6 || x >= 54 || y < 4 || y >= 36) return [0, 0, 0, 0];
      if (x >= 14 && x < 24 && y >= 14 && y < 26) return [244, 211, 94, 255];
      return [42, 157, 143, 255];
    });
    expect(removeInnerBackdrop(img)).toBeNull();
  });
});
