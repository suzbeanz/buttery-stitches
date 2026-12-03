/**
 * Browser image helpers. Loading happens entirely client-side via a canvas —
 * the uploaded image never leaves the machine.
 */

/**
 * Decode an image File and return its pixels as ImageData, downscaled so the
 * longest side is at most `maxDim` (keeps tracing fast and memory sane).
 *
 * 1024, not 512: at 512 a 100mm design is traced at ~0.2mm per pixel, and
 * 1px detail melted into the page — a hairline pen drawing traced to
 * NOTHING, a cartoon kitten lost its whiskers — while the wizard itself asks
 * for 700px+ uploads. At 1024 an 800px upload traces at its own resolution
 * (≈1.6× the trace time, well under a second for flat art).
 */
export const MAX_TRACE_DIM_PX = 1024;

export async function loadImageData(file: File, maxDim = MAX_TRACE_DIM_PX): Promise<ImageData> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode that image."));
      el.src = url;
    });

    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    // Shrink in HALVING steps: a single large downscale (a 4000px upload →
    // 512px is 8×) samples only a few source pixels per output pixel, so flat
    // art comes out aliased — stair-stepped edges and speckle that traced
    // worse than the same art uploaded at 800px. Each ≤2× step averages
    // properly, so a big file is never worse than a small one.
    let src: CanvasImageSource = img;
    let sw = img.width;
    let sh = img.height;
    while (sw / 2 >= w && sh / 2 >= h) {
      const step = document.createElement("canvas");
      step.width = Math.max(w, Math.round(sw / 2));
      step.height = Math.max(h, Math.round(sh / 2));
      const sctx = step.getContext("2d");
      if (!sctx) break;
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(src, 0, 0, step.width, step.height);
      src = step;
      sw = step.width;
      sh = step.height;
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}
