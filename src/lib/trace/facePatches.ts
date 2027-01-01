/**
 * Colour PATCHES inside an outlined face: a fox's darker forehead stripe, a
 * blush on a cheek, the shaded side of a head. They have no outline of their
 * own, so the region between the ink lines holds several flat colours.
 *
 * Each face is read as its own little palette: the colours its FLAT pixels (not
 * the blurred rims between two colours) really have. Touching patches of
 * different colours stay apart, and a rim never becomes a patch or a tail on one.
 */

/** Two flat colours closer than this (RGB) are one thread. Same bar as the
 *  wizard's colour suggestion. */
const PATCH_MIN_DIST = 40;
/** A colour this far from the face's main one is a patch however uneven it is;
 *  a closer one must also be drawn FLAT, or soft shading falls into bands. */
const PATCH_SURE_DIST = 60;
/** "Flat": this share of its even pixels lies this close (RGB) to their mean.
 *  A drawn colour is ~1 even on a JPEG; a slice of a gradient about 0.6. */
const FLAT_RADIUS = 10;
const FLAT_MIN_SHARE = 0.8;
/** A pixel this close (RGB) to a colour IS that colour, not a blend of two. */
const PURE_RADIUS = 20;
/** Neighbouring pixels within this (RGB) lie on even ground, not on a rim. */
const EVEN_STEP = 12;

type Rgb = [number, number, number];
const d2 = (data: Uint8ClampedArray, p: number, c: Rgb) =>
  (data[p * 4] - c[0]) ** 2 + (data[p * 4 + 1] - c[1]) ** 2 + (data[p * 4 + 2] - c[2]) ** 2;

/**
 * Split every face in `faceIds` into its flat colours, in place: pixels of a
 * patch get a NEW label (appended to `counts`), the main colour keeps the old
 * one. A patch must be `minPx` large and more than 2×`rimPx` wide.
 */
export function splitFlatPatches(
  img: { width: number; height: number; data: Uint8ClampedArray },
  labels: Int32Array,
  counts: number[],
  faceIds: number[],
  minPx: number,
  rimPx: number,
): void {
  const { width: W, height: H, data } = img;
  const pixels = new Map<number, number[]>(faceIds.map((id) => [id, []]));
  for (let p = 0; p < W * H; p++) if (data[p * 4 + 3] >= 128) pixels.get(labels[p])?.push(p);
  const around = (p: number): number[] => {
    const i = p % W;
    const out: number[] = [];
    if (i > 0) out.push(p - 1);
    if (i < W - 1) out.push(p + 1);
    if (p >= W) out.push(p - W);
    if (p < W * (H - 1)) out.push(p + W);
    return out;
  };
  // Scratch over the whole raster; only the current face's cells are touched.
  const tone = new Int16Array(W * H).fill(-1);
  const depth = new Int16Array(W * H);
  const owner = new Int32Array(W * H).fill(-1);

  for (const [id, px] of pixels) {
    if (px.length < 2 * minPx) continue;
    const even = px.filter((p) => {
      const c: Rgb = [data[p * 4], data[p * 4 + 1], data[p * 4 + 2]];
      return around(p).every((q) => labels[q] !== id || d2(data, q, c) <= EVEN_STEP ** 2);
    });
    const tones = flatTones(data, even, minPx);
    if (tones.length < 2) continue;

    for (const p of px) {
      let best = Infinity;
      tones.forEach((t, k) => {
        const d = d2(data, p, t);
        if (d < best) {
          best = d;
          tone[p] = k;
        }
      });
    }
    // Depth inside the own tone: a rim is at most `rimPx` deep and has no core.
    let core = px;
    for (const p of px) depth[p] = 0;
    for (let r = 1; r <= rimPx; r++) {
      core = core.filter((p) => around(p).every((q) => labels[q] !== id || (tone[q] === tone[p] && depth[q] >= r - 1)));
      for (const p of core) depth[p] = r;
    }
    // One patch per connected core; the main tone keeps the face's own label.
    const blobs: { tone: number; cells: number[] }[] = [];
    for (const s of core) {
      if (owner[s] >= 0) continue;
      const cells = [s];
      owner[s] = blobs.length;
      for (let k = 0; k < cells.length; k++) {
        for (const q of around(cells[k])) {
          if (labels[q] !== id || owner[q] >= 0 || depth[q] < rimPx || tone[q] !== tone[s]) continue;
          owner[q] = blobs.length;
          cells.push(q);
        }
      }
      blobs.push({ tone: tone[s], cells });
    }
    // Grow back from the cores: first over the own tone, just as deep as it was
    // peeled, then the rims go to whichever patch reaches them first.
    const grow = (steps: number, ownToneOnly: boolean) => {
      let front = px.filter((p) => owner[p] >= 0);
      for (let n = 0; n < steps && front.length; n++) {
        const next: number[] = [];
        for (const p of front) {
          for (const q of around(p)) {
            if (labels[q] !== id || owner[q] >= 0 || (ownToneOnly && tone[q] !== tone[p])) continue;
            owner[q] = owner[p];
            blobs[owner[p]].cells.push(q);
            next.push(q);
          }
        }
        front = next;
      }
    };
    grow(2 * rimPx, true);
    // A sliver too thin to have a core but of a pure colour (the cream between a
    // blush and a whisker) belongs to that colour, not to the patch beside it.
    const main = tones.map((_, k) =>
      blobs.reduce((m, b, i) => (b.tone === k && (m < 0 || b.cells.length > blobs[m].cells.length) ? i : m), -1),
    );
    for (const p of px) {
      if (owner[p] >= 0 || main[tone[p]] < 0 || d2(data, p, tones[tone[p]]) > PURE_RADIUS ** 2) continue;
      owner[p] = main[tone[p]];
      blobs[owner[p]].cells.push(p);
    }
    grow(Infinity, false);
    for (const b of blobs) {
      if (b.tone === 0 || b.cells.length < minPx) continue;
      for (const p of b.cells) labels[p] = counts.length;
      counts.push(b.cells.length);
      counts[id] -= b.cells.length;
    }
    for (const p of px) {
      owner[p] = -1;
      tone[p] = -1;
    }
  }
}

/** The flat colours of a set of even pixels, the most common first. */
function flatTones(data: Uint8ClampedArray, even: number[], minPx: number): Rgb[] {
  const bins = new Map<number, number[]>();
  for (const p of even) {
    const key = ((data[p * 4] >> 3) << 10) | ((data[p * 4 + 1] >> 3) << 5) | (data[p * 4 + 2] >> 3);
    const s = bins.get(key) ?? [0, 0, 0, 0];
    s[0] += data[p * 4];
    s[1] += data[p * 4 + 1];
    s[2] += data[p * 4 + 2];
    s[3]++;
    bins.set(key, s);
  }
  const tones: Rgb[] = [];
  for (const s of [...bins.values()].sort((a, b) => b[3] - a[3])) {
    const seed: Rgb = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
    const gap = (t: Rgb) => Math.hypot(t[0] - seed[0], t[1] - seed[1], t[2] - seed[2]);
    if (tones.some((t) => gap(t) < PATCH_MIN_DIST)) continue;
    const near = even.filter((p) => d2(data, p, seed) <= (PATCH_MIN_DIST / 2) ** 2);
    if (near.length < minPx / 2) continue;
    if (tones.length && gap(tones[0]) < PATCH_SURE_DIST) {
      const flat = near.filter((p) => d2(data, p, seed) <= FLAT_RADIUS ** 2).length;
      if (flat < FLAT_MIN_SHARE * near.length) continue;
    }
    tones.push(seed);
  }
  return tones;
}
