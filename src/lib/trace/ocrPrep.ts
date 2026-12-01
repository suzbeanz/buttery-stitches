import type { RasterImage } from "./quantize";
import { arcPoint, type TextArc } from "./manualText";

/**
 * Prepare one cropped, straightened text line for OCR: logo lettering is often
 * light-on-dark (white type on a navy badge), small, and anti-aliased — exactly
 * what a general-purpose recognizer reads worst. This normalizes a crop to the
 * form it reads best: BLACK glyphs on a WHITE ground, hard-thresholded, with a
 * quiet white margin.
 *
 * Polarity comes from the crop's FRAME: the padding around a text line is the
 * ground it sits on, so if the frame is darker than the Otsu threshold the
 * ground is dark and the image is inverted. Pure (raw RGBA in, RGBA out) so it
 * is unit-testable without a DOM.
 */

/** Otsu's threshold over 8-bit luminance values. */
export function otsuThreshold(lum: Uint8Array): number {
  const hist = new Float64Array(256);
  for (const v of lum) hist[v]++;
  const total = lum.length;
  if (total === 0) return 128;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      bestT = t;
    }
  }
  return bestT;
}

export interface PreparedLine {
  image: RasterImage;
  /** true when the source had light text on a dark ground (and was inverted). */
  inverted: boolean;
  /** fraction of pixels classified as ink — near 0 or 1 means nothing legible. */
  inkFraction: number;
}

/** Margin (px) of white added around the line; recognizers expect a quiet zone. */
const OCR_MARGIN_PX = 12;

export function prepareLineForOcr(img: RasterImage): PreparedLine {
  const { width: w, height: h, data } = img;
  const lum = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    // Transparent pixels read as the page (white).
    const a = data[o + 3] / 255;
    const y = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
    lum[i] = Math.round(y * a + 255 * (1 - a));
  }
  const t = otsuThreshold(lum);
  // Ground polarity from the frame (outer ~8% of each side, at least 1px).
  const fx = Math.max(1, Math.round(w * 0.08));
  const fy = Math.max(1, Math.round(h * 0.08));
  let dark = 0;
  let n = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (x >= fx && x < w - fx && y >= fy && y < h - fy) continue;
      n++;
      if (lum[y * w + x] <= t) dark++;
    }
  const inverted = n > 0 && dark / n > 0.5;
  const W = w + 2 * OCR_MARGIN_PX;
  const H = h + 2 * OCR_MARGIN_PX;
  const out = new Uint8ClampedArray(W * H * 4).fill(255);
  let ink = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const isDark = lum[y * w + x] <= t;
      const isInk = inverted ? !isDark : isDark;
      if (!isInk) continue;
      ink++;
      const o = ((y + OCR_MARGIN_PX) * W + (x + OCR_MARGIN_PX)) * 4;
      out[o] = out[o + 1] = out[o + 2] = 0;
    }
  return { image: { width: W, height: H, data: out }, inverted, inkFraction: w * h > 0 ? ink / (w * h) : 0 };
}

/** Clean an OCR reading of a logo line: collapse whitespace, strip stray
 *  edge punctuation the recognizer hallucinates from border specks. Returns
 *  "" when nothing letter- or digit-like survives. */
export function cleanOcrText(raw: string): string {
  const s = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^A-Za-z0-9&]+|[^A-Za-z0-9&.!?'’]+$/g, "");
  return /[A-Za-z0-9]/.test(s) ? s : "";
}

/**
 * Is an OCR reading plausible for a text area of `glyphCount` detected letter
 * shapes? Auto-fill turns a reading into sewn lettering by default, so a false
 * positive is costly: a cartoon's three carrot leaves read as "w" and sewed as
 * a satin letter W. A real word reads roughly one character per shape (touching
 * letters can merge two into one shape; an i/j dot adds a shape), and anything
 * shorter than two characters is never trusted.
 */
export function readingMatchesGlyphs(text: string, glyphCount: number | undefined): boolean {
  const chars = text.replace(/[^A-Za-z0-9&]/g, "").length;
  if (chars < 2) return false;
  if (!glyphCount) return true;
  return chars >= Math.floor(glyphCount * 0.6) && chars <= Math.ceil(glyphCount * 2) + 1;
}

/**
 * Unroll an ARCHED text band into a straight strip for the recognizer (it
 * reads level lines only). Samples the source along the arc in reading order,
 * letter tops up: on the top of a circle the tops point outward, along the
 * bottom they point in. `map` converts mm to source pixels; the strip is
 * `pxPerMm` pixels per mm with `padMm` of margin all round. Bilinear samples;
 * outside the source reads as white.
 */
export function unrollArcBand(
  src: RasterImage,
  map: { mmPerPx: number; offsetX: number; offsetY: number },
  cl: { heightMm: number; lengthMm: number; arc: TextArc },
  pxPerMm: number,
  padMm: number,
): RasterImage {
  const W = Math.max(1, Math.round((cl.lengthMm + 2 * padMm) * pxPerMm));
  const H = Math.max(1, Math.round((cl.heightMm + 2 * padMm) * pxPerMm));
  const data = new Uint8ClampedArray(W * H * 4);
  const at = (x: number, y: number, c: number) =>
    x < 0 || y < 0 || x >= src.width || y >= src.height ? 255 : src.data[(y * src.width + x) * 4 + c];
  const sign = cl.arc.top ? 1 : -1;
  for (let v = 0; v < H; v++) {
    const cross = (sign * (H / 2 - v - 0.5)) / pxPerMm;
    for (let u = 0; u < W; u++) {
      const p = arcPoint(cl.arc, (u + 0.5) / pxPerMm - padMm, cross);
      const fx = (p.x - map.offsetX) / map.mmPerPx - 0.5;
      const fy = (p.y - map.offsetY) / map.mmPerPx - 0.5;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const o = (v * W + u) * 4;
      for (let c = 0; c < 3; c++) {
        const top = at(x0, y0, c) * (1 - tx) + at(x0 + 1, y0, c) * tx;
        const bot = at(x0, y0 + 1, c) * (1 - tx) + at(x0 + 1, y0 + 1, c) * tx;
        data[o + c] = top * (1 - ty) + bot * ty;
      }
      data[o + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}
