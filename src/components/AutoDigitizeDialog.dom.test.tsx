// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import type { Project } from "../types/project";

// A square fill object of the given color id.
const obj = (id: string, colorId: string, x: number) => ({
  id,
  name: id,
  type: "fill" as const,
  colorId,
  paths: [[{ x, y: 0 }, { x: x + 10, y: 0 }, { x: x + 10, y: 10 }, { x, y: 10 }]],
  params: {},
  visible: true,
});

const COLORS = [
  { id: "c1", rgb: [233, 68, 53] as [number, number, number], name: "Red" },
  { id: "c2", rgb: [53, 168, 84] as [number, number, number], name: "Green" },
  { id: "c3", rgb: [66, 133, 244] as [number, number, number], name: "Blue" },
];
const OBJECTS = [obj("o1", "c1", 0), obj("o2", "c2", 20), obj("o3", "c3", 40)];

vi.mock("../lib/image", () => ({
  loadImageData: vi.fn(async () => ({ width: 10, height: 10, data: new Uint8ClampedArray(400) })),
}));
vi.mock("../lib/trace", () => ({
  imageDataToObjects: vi.fn(() => ({ colors: COLORS, objects: OBJECTS })),
  estimateColorComplexity: vi.fn(() => 0),
  suggestColorCount: vi.fn(() => 4),
  detectLineArt: vi.fn(() => ({
    isLineArt: false,
    stats: {
      opaqueFraction: 1,
      inkFraction: 0,
      largestInkShare: 0,
      erosionSurvivor2: 1,
      meanInkLum: 255,
      enclosedFaces: 0,
      faceFlatness: 255,
    },
    suggestedColors: 4,
  })),
  livePaintObjects: vi.fn(() => ({ colors: COLORS, objects: OBJECTS })),
  furObjects: vi.fn(() => ({ colors: COLORS, objects: OBJECTS })),
  detectFurArt: vi.fn(() => ({
    isFurArt: false,
    stats: { opaqueFraction: 1, furMassCount: 0, ladderDeltaL: 0, maxFamilyHueDeg: 0 },
  })),
}));
// SVG vector-import path: jsdom has no SVG geometry engine (getCTM /
// getPointAtLength), so parseSvgShapes is mocked; the pure svgShapesToObjects
// mapping still runs for real on the mocked shapes.
vi.mock("../lib/trace/svgParse", () => ({
  parseSvgShapes: vi.fn(() => ({
    shapes: [
      {
        rings: [[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }]],
        fill: [200, 30, 30] as [number, number, number],
      },
    ],
    contentW: 100,
    contentH: 100,
    textCount: 2,
  })),
}));
// OCR loads a ~2MB tesseract worker — never in jsdom. The lettering-priority
// tests flip "Recognize text" on, which would otherwise reach for it.
vi.mock("../lib/trace/ocr", () => ({
  ocrWords: vi.fn(async () => []),
  // Auto-read finds nothing by default (jsdom also can't draw the crops), so
  // the typed-text path stays what the other tests exercise.
  readTextLines: vi.fn(async (lines: unknown[]) => lines.map(() => ({ text: "", confidence: 0 }))),
}));
// jsdom can't fetch the font — load a real .ttf from disk so the text-retype
// path actually places lettering (keeps the other tests' fonts.ts constants).
vi.mock("../lib/text/fonts", async (importActual) => {
  const actual = await importActual<typeof import("../lib/text/fonts")>();
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const buf = readFileSync(join(here, "..", "lib", "text", "fonts", "Oswald-Medium.ttf"));
  const font = actual.parseFont(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
  );
  return { ...actual, loadFont: vi.fn(async () => font) };
});

import AutoDigitizeDialog from "./AutoDigitizeDialog";
import { imageDataToObjects, detectLineArt, detectFurArt, livePaintObjects, furObjects } from "../lib/trace";
import { loadImageData } from "../lib/image";
import { readTextLines } from "../lib/trace/ocr";

const LINE_ART_YES = {
  isLineArt: true,
  stats: {
    opaqueFraction: 0.44,
    inkFraction: 0.23,
    largestInkShare: 0.83,
    erosionSurvivor2: 0.06,
    meanInkLum: 13,
    enclosedFaces: 14,
    faceFlatness: 3,
  },
  suggestedColors: 4,
};

const HOOP = { wMm: 100, hMm: 100, name: "4×4" };

function renderDialog(onApply = vi.fn()) {
  const file = new File([new Uint8Array([1, 2, 3])], "logo.png", { type: "image/png" });
  render(<AutoDigitizeDialog file={file} hoop={HOOP} onApply={onApply} onClose={vi.fn()} />);
  return onApply;
}

/** The canvas preview paints the flat artwork; it exposes the kept-object count
 *  as a data attribute so the (canvas-less) jsdom tests can assert on it. */
function previewCount(): string | null {
  return document.querySelector("[data-preview]")?.getAttribute("data-preview-objects") ?? null;
}
function wizardStep(): string | null {
  return document.querySelector("[data-wizard-step]")?.getAttribute("data-wizard-step") ?? null;
}

// The first trace runs after the image loads + the debounce; wait for it to
// land in the preview and for Next to unlock.
async function waitForTrace(count = "3") {
  await waitFor(() => expect(previewCount()).toBe(count), { timeout: 2000 });
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false),
  );
}
function clickNext() {
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
}
/** Step 0 → 1 (the color list). */
async function toColors(count = "3") {
  await waitForTrace(count);
  clickNext();
  await screen.findByText(/Colors found/);
}
async function toColorsFromImage() {
  clickNext();
  await screen.findByText(/Colors found/);
}
/** Click Add artwork on the wizard's LAST step (Colors normally; Text when
 *  text-like clusters were found) and return the applied project — the apply
 *  is synchronous verbatim artwork, no stitch pass. */
async function addArtwork(onApply: ReturnType<typeof vi.fn>) {
  const btn = (await screen.findByRole("button", { name: /Add artwork/ })) as HTMLButtonElement;
  await waitFor(() => expect(btn.disabled).toBe(false));
  fireEvent.click(btn);
  await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
  return onApply.mock.calls[0][0] as Project;
}

describe("AutoDigitizeDialog (wizard)", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    // Re-establish the default trace result (clearAllMocks keeps any per-test
    // mockReturnValue override otherwise, leaking into later tests).
    vi.mocked(imageDataToObjects).mockReturnValue({ colors: COLORS, objects: OBJECTS });
    vi.mocked(livePaintObjects).mockReturnValue({ colors: COLORS, objects: OBJECTS });
    vi.mocked(furObjects).mockReturnValue({ colors: COLORS, objects: OBJECTS });
    vi.mocked(detectLineArt).mockReturnValue({
      isLineArt: false,
      stats: { ...LINE_ART_YES.stats, inkFraction: 0, enclosedFaces: 0 },
      suggestedColors: 4,
    });
    vi.mocked(detectFurArt).mockReturnValue({
      isFurArt: false,
      stats: { opaqueFraction: 1, furMassCount: 0, ladderDeltaL: 0, maxFamilyHueDeg: 0 },
    });
    // jsdom lacks object URLs.
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    // jsdom throws on canvas getContext; the preview guards on a null context, so
    // stub it to null (the kept-object count is asserted via the data attribute).
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
  });

  it("an unreadable file ends the Updating veil and shows a recoverable error", async () => {
    // A corrupt / unsupported file: decoding rejects, so no trace can ever run.
    vi.mocked(loadImageData).mockRejectedValueOnce(new Error("Could not decode that image."));
    renderDialog();
    // The error is announced (role=alert) with guidance, not a stack message.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/couldn't read that image file/i);
    // The "Updating…" veil must NOT spin forever — the trace will never arrive.
    expect(screen.queryByText(/updating…/i)).toBeNull();
    // The source pane explains itself instead of a broken-image glyph.
    expect(screen.getByText(/couldn't read this file/i)).toBeTruthy();
    // No result → the primary action stays disabled; Cancel is the way out.
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("auto-traces on the Image step and shows a live preview; color chips wait on step 2", async () => {
    renderDialog();
    await waitForTrace();
    expect(wizardStep()).toBe("0");
    expect(screen.getByText("Basics")).toBeTruthy();
    // The color list is NOT on this step.
    expect(screen.queryByRole("button", { name: /Red/ })).toBeNull();
    clickNext();
    await screen.findByText(/Colors found/);
    expect(wizardStep()).toBe("1");
    expect(screen.getByRole("button", { name: /Red/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Green/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Blue/ })).toBeTruthy();
    expect(screen.getAllByText("1 region")).toHaveLength(3);
    expect(previewCount()).toBe("3");
  });

  it("Colors is the final step when no text was found — its action is Add artwork", async () => {
    renderDialog();
    await toColors();
    // No Next on the last step; the primary action adds the artwork.
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.getByRole("button", { name: /Add artwork/ })).toBeTruthy();
    // The hand-off note explains editing happens in the studio, stitches later.
    expect(screen.getByText(/EDITABLE ARTWORK/)).toBeTruthy();
    // The skipped Text chip is visible but disabled.
    const text = screen.getByRole("button", { name: /Text/ }) as HTMLButtonElement;
    expect(text.disabled).toBe(true);
  });

  it("Back returns through the steps and choices survive navigation without a re-trace", async () => {
    renderDialog();
    await toColors();
    fireEvent.click(screen.getByRole("button", { name: /Red/ })); // skip Red
    await waitFor(() => expect(previewCount()).toBe("2"));
    const traces = vi.mocked(imageDataToObjects).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(wizardStep()).toBe("0");
    clickNext();
    await screen.findByText(/Colors found/);
    // The skip stuck, and navigating didn't re-trace.
    await waitFor(() => expect(previewCount()).toBe("2"));
    expect(vi.mocked(imageDataToObjects).mock.calls.length).toBe(traces);
  });

  it("visited step chips stay tappable; skipped ones don't", async () => {
    renderDialog();
    await toColors();
    // Jump straight back to Image via its chip.
    fireEvent.click(screen.getByRole("button", { name: /Image/ }));
    expect(wizardStep()).toBe("0");
    // No text clusters — the Text chip is disabled.
    const text = screen.getByRole("button", { name: /Text/ }) as HTMLButtonElement;
    expect(text.disabled).toBe(true);
    // Colors was visited — its chip jumps forward again.
    fireEvent.click(screen.getByRole("button", { name: /Colors/ }));
    expect(wizardStep()).toBe("1");
  });

  it("adds the traced artwork VERBATIM — no stitch pass touches the shapes", async () => {
    const onApply = renderDialog();
    await toColors();
    const project = await addArtwork(onApply);
    // Exactly the trace's colors and objects, untouched: same ids, same paths,
    // same params — the studio (Clean up · Stitch view) owns stitchification.
    expect(project.colors).toEqual(COLORS);
    expect(project.objects).toEqual(OBJECTS);
    expect(project.widthMm).toBe(HOOP.wMm);
    expect(project.heightMm).toBe(HOOP.hMm);
    expect(project.hoop).toEqual(HOOP);
  });

  it("consolidates TRUE near-duplicate colors, but never trims below the colour budget", async () => {
    // A flat red split by k-means into two nearly identical reds (ΔE < 10 — a
    // true duplicate, folds at any budget) plus a distinct blue AND a genuinely
    // darker red feature. The near-dup folds; the dark red is a real feature
    // within the user's requested count and must SURVIVE — the old unbounded
    // fringe rule collapsed a 7-colour trace to three and ate a beacon dome.
    const sliver = {
      ...obj("od", "c4", 60),
      paths: [[{ x: 60, y: 0 }, { x: 62, y: 0 }, { x: 62, y: 2 }, { x: 60, y: 2 }]],
    };
    vi.mocked(imageDataToObjects).mockReturnValue({
      colors: [
        { id: "c1", rgb: [218, 29, 34], name: "Red" },
        { id: "c2", rgb: [212, 27, 31], name: "Red dup" },
        { id: "c4", rgb: [152, 17, 20], name: "Dark red" },
        { id: "c3", rgb: [30, 40, 220], name: "Blue" },
      ],
      objects: [obj("o1", "c1", 0), obj("o2", "c2", 20), sliver, obj("o3", "c3", 40)],
    });
    const onApply = renderDialog();
    await toColors("4");
    // The near-duplicate red folded…
    await waitFor(() => expect(screen.queryByRole("button", { name: /Red dup/ })).toBeNull());
    // …but the real dark-red feature and the blue survive.
    expect(screen.getByRole("button", { name: /Dark red/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Blue/ })).toBeTruthy();
    const project = await addArtwork(onApply);
    expect(project.colors).toHaveLength(3);
    const ids = new Set(project.colors.map((c) => c.id));
    for (const o of project.objects) expect(ids.has(o.colorId)).toBe(true);
  });

  it("re-traces when the color count changes", async () => {
    renderDialog();
    await waitForTrace();
    const before = vi.mocked(imageDataToObjects).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "More colors" }));
    await waitFor(() =>
      expect(vi.mocked(imageDataToObjects).mock.calls.length).toBeGreaterThan(before),
    );
  });

  it("says how many thread colors the design really uses when it differs from the budget", async () => {
    // Budget 4 (suggestColorCount), the trace finds 3 — the bear said "8" but
    // listed 6, and the user couldn't tell which to trust.
    renderDialog();
    await waitForTrace();
    expect(screen.getByText(/Uses 3 thread colors/)).toBeTruthy();
    await toColorsFromImage();
    expect(document.querySelectorAll("[data-found-colors]").length).toBeLessThanOrEqual(1);
  });

  it("warns when the source image is too small for the hoop", async () => {
    // The mocked image is 10×10 px stretched over ~92mm.
    renderDialog();
    await waitForTrace();
    expect(screen.getByText(/This image is small \(10×10 px\)/)).toBeTruthy();
  });

  it("says so when a line of small text was too small to stitch, instead of dropping it silently", async () => {
    vi.mocked(imageDataToObjects).mockReturnValue({
      colors: COLORS,
      objects: OBJECTS,
      tooSmall: Array.from({ length: 20 }, (_, i) => ({ minX: 30 + i * 1.2, minY: 70, maxX: 30.3 + i * 1.2, maxY: 71.4 })),
    });
    renderDialog();
    await waitForTrace();
    expect(screen.getByText(/A line of small text \(about 1.4 mm tall\)/)).toBeTruthy();
  });

  it("warns when small lettering DID trace but won't read once stitched", async () => {
    // Eight letter-like blocks of varying width, 3mm tall: kept by the tracer,
    // so the left-out warning above never covered them.
    const widths = [1.2, 2, 0.8, 1.8, 2.2, 1, 1.6, 2];
    let x = 20;
    const paths = widths.map((w) => {
      const r = [{ x, y: 70 }, { x: x + w, y: 70 }, { x: x + w, y: 73 }, { x, y: 73 }];
      x += w + 0.7;
      return r;
    });
    vi.mocked(imageDataToObjects).mockReturnValue({
      colors: COLORS,
      objects: [...OBJECTS.slice(1), { id: "cap", name: "cap", type: "fill", colorId: "c1", paths, params: {}, visible: true }],
      tooSmall: [],
    });
    renderDialog();
    await waitForTrace();
    expect(screen.getByText(/A line of small text \(letters about 3\.0 mm tall\) will be hard to read/)).toBeTruthy();
    expect(screen.queryByText(/was left out/)).toBeNull();
  });

  it("re-traces when the detail level changes", async () => {
    renderDialog();
    await waitForTrace();
    const before = vi.mocked(imageDataToObjects).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Detailed" }));
    await waitFor(() =>
      expect(vi.mocked(imageDataToObjects).mock.calls.length).toBeGreaterThan(before),
    );
    // the detail choice reaches the tracer
    const lastOpts = vi.mocked(imageDataToObjects).mock.calls.at(-1)?.[2];
    expect(lastOpts?.detail).toBe("detailed");
  });

  it("toggling a color updates the preview WITHOUT re-tracing", async () => {
    renderDialog();
    await toColors();
    const before = vi.mocked(imageDataToObjects).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /Red/ })); // skip Red
    await waitFor(() => expect(previewCount()).toBe("2"));
    expect(vi.mocked(imageDataToObjects).mock.calls.length).toBe(before); // pure filter
  });

  it("text-retype: the Text step appears, and typing swaps the cluster for authored lettering", async () => {
    // A row of six small same-colour glyph blocks — a word the trace can't set
    // cleanly. The dialog should spot it and offer a text box on the Text step.
    const glyph = (id: string, x: number) => ({
      id,
      name: id,
      type: "fill" as const,
      colorId: "c1",
      paths: [[{ x, y: 0 }, { x: x + 3, y: 0 }, { x: x + 3, y: 4 }, { x, y: 4 }]],
      params: {},
      visible: true,
    });
    const wordObjs = Array.from({ length: 6 }, (_, i) => glyph(`g${i}`, 10 + i * 4.5));
    vi.mocked(imageDataToObjects).mockReturnValue({
      colors: [{ id: "c1", rgb: [20, 20, 20], name: "Black" }],
      objects: wordObjs,
    });
    const onApply = renderDialog();
    await toColors("6");
    // Text clusters exist → Colors is NOT final; Next lands on the Text step.
    clickNext();
    const box = (await screen.findByPlaceholderText(/Text area 1/, {}, { timeout: 2000 })) as HTMLInputElement;
    expect(wizardStep()).toBe("2");
    // Type the word; the traced glyphs are replaced by ONE authored lettering
    // object (fewer objects, and none of the original glyph ids remain).
    fireEvent.change(box, { target: { value: "HELLO" } });
    await waitFor(() => expect(previewCount()).toBe("1"));
    const project = await addArtwork(onApply);
    expect(project.objects).toHaveLength(1);
    expect(project.objects.some((o) => o.id.startsWith("g"))).toBe(false); // rough glyphs gone
    expect(project.objects[0].paths.length).toBeGreaterThan(0); // real lettering geometry
  });

  it("text auto-read: a confident OCR reading pre-fills the box; a typed box is never overwritten", async () => {
    // jsdom has no canvas: give the crop path a minimal 2D context whose pixels
    // read as dark strokes on a light ground, so a crop is produced.
    // Every other 2D call (the live preview's paths/fills) is a no-op.
    const ctx = new Proxy(
      {
        getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(255);
        for (let y = Math.floor(h * 0.3); y < Math.floor(h * 0.7); y++)
          for (let x = Math.floor(w * 0.2); x < Math.floor(w * 0.8); x += 3) {
            const o = (y * w + x) * 4;
            data[o] = data[o + 1] = data[o + 2] = 0;
          }
          return { width: w, height: h, data };
        },
      } as Record<string | symbol, unknown>,
      {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: () => true,
      },
    );
    const getCtx = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
    const hadImageData = "ImageData" in globalThis;
    if (!hadImageData)
      (globalThis as { ImageData?: unknown }).ImageData = class {
        constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
      };
    vi.mocked(readTextLines).mockImplementation(async (lines) => lines.map(() => ({ text: "HELLO", confidence: 91 })));
    try {
      const glyph = (id: string, x: number) => ({
        id,
        name: id,
        type: "fill" as const,
        colorId: "c1",
        paths: [[{ x, y: 0 }, { x: x + 3, y: 0 }, { x: x + 3, y: 4 }, { x, y: 4 }]],
        params: {},
        visible: true,
      });
      vi.mocked(imageDataToObjects).mockReturnValue({
        colors: [{ id: "c1", rgb: [20, 20, 20], name: "Black" }],
        objects: Array.from({ length: 6 }, (_, i) => glyph(`g${i}`, 10 + i * 4.5)),
      });
      // A realistically sized raster (the shared mock is a few pixels, where a
      // 4mm text area is sub-pixel and the crop is rightly rejected).
      vi.mocked(loadImageData).mockResolvedValueOnce({
        width: 400,
        height: 400,
        data: new Uint8ClampedArray(400 * 400 * 4),
      } as unknown as ImageData);
      const onApply = renderDialog();
      await toColors("6");
      clickNext();
      const box = (await screen.findByPlaceholderText(/Text area 1/, {}, { timeout: 2000 })) as HTMLInputElement;
      // Pre-filled from the reading and labelled for checking.
      await waitFor(() => expect(box.value).toBe("HELLO"));
      expect(box.getAttribute("aria-label")).toMatch(/read automatically/);
      expect(screen.getByText(/We read the words for you/)).toBeTruthy();
      // The default (untouched) result is crisp lettering, not the rough glyphs.
      await waitFor(() => expect(previewCount()).toBe("1"));
      // The user's own edit wins and drops the auto-read label.
      fireEvent.change(box, { target: { value: "HELL0" } });
      expect(box.value).toBe("HELL0");
      expect(box.getAttribute("aria-label")).not.toMatch(/read automatically/);
      const project = await addArtwork(onApply);
      expect(project.objects).toHaveLength(1);
      expect(project.objects[0].text?.content).toBe("HELL0"); // a real, re-editable text object
    } finally {
      getCtx.mockRestore();
      if (!hadImageData) delete (globalThis as { ImageData?: unknown }).ImageData;
      vi.mocked(readTextLines).mockImplementation(async (lines) => lines.map(() => ({ text: "", confidence: 0 })));
    }
  });

  it("says so when the text reader can't load, and still takes typed words", async () => {
    vi.mocked(readTextLines).mockImplementation(async () => null);
    try {
      vi.mocked(imageDataToObjects).mockReturnValue({
        colors: [{ id: "c1", rgb: [20, 20, 20], name: "Black" }],
        objects: Array.from({ length: 6 }, (_, i) => ({
          id: `g${i}`, name: `g${i}`, type: "fill" as const, colorId: "c1", params: {}, visible: true,
          paths: [[{ x: 10 + i * 4.5, y: 0 }, { x: 13 + i * 4.5, y: 0 }, { x: 13 + i * 4.5, y: 4 }, { x: 10 + i * 4.5, y: 4 }]],
        })),
      });
      renderDialog();
      await toColors("6");
      clickNext();
      const box = await screen.findByPlaceholderText(/Text area 1/, {}, { timeout: 2000 });
      await waitFor(() => expect(screen.getByText(/couldn't load the automatic reader/)).toBeTruthy());
      expect(screen.queryByText(/^Reading the/)).toBeNull();
      fireEvent.change(box, { target: { value: "HELLO" } });
      await waitFor(() => expect(previewCount()).toBe("1"));
    } finally {
      vi.mocked(readTextLines).mockImplementation(async (lines) => lines.map(() => ({ text: "", confidence: 0 })));
    }
  });

  it("keeps typed words when a colour or detail change re-traces the picture", async () => {
    let trace = 0;
    vi.mocked(imageDataToObjects).mockImplementation(() => {
      trace++; // every trace has fresh ids and slightly different outlines
      const d = trace * 0.05;
      return {
        colors: [{ id: `c${trace}`, rgb: [20, 20, 20], name: "Black" }],
        objects: Array.from({ length: 6 }, (_, i) => ({
          id: `t${trace}g${i}`, name: "g", type: "fill" as const, colorId: `c${trace}`, params: {}, visible: true,
          paths: [[{ x: 10 + i * 4.5, y: d }, { x: 13 + i * 4.5, y: d }, { x: 13 + i * 4.5, y: 4 }, { x: 10 + i * 4.5, y: 4 }]],
        })),
      };
    });
    renderDialog();
    await toColors("6");
    clickNext();
    fireEvent.change(await screen.findByPlaceholderText(/Text area 1/), { target: { value: "HELLO" } });
    await waitFor(() => expect(previewCount()).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    const before = trace;
    fireEvent.click(screen.getByRole("button", { name: "Detailed" }));
    await waitFor(() => expect(trace).toBeGreaterThan(before), { timeout: 2000 });
    await waitForTrace("1"); // still one lettering object, not six traced ones
    clickNext();
    clickNext();
    expect(((await screen.findByPlaceholderText(/Text area 1/)) as HTMLInputElement).value).toBe("HELLO");
  });

  it("a tap outside the wizard does not throw the work away", async () => {
    const onClose = vi.fn();
    render(<AutoDigitizeDialog file={new File([new Uint8Array([1])], "logo.png", { type: "image/png" })} hoop={HOOP} onApply={vi.fn()} onClose={onClose} />);
    await waitForTrace();
    const scrim = screen.getByRole("dialog").parentElement!;
    fireEvent.mouseDown(scrim);
    fireEvent.click(scrim);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a double tap on Next moves one step and adds nothing", async () => {
    const onApply = renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Next" }), { detail: 1 });
    expect(wizardStep()).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: /Add artwork/ }), { detail: 2 });
    await new Promise((r) => setTimeout(r, 100));
    expect(onApply).not.toHaveBeenCalled();
    await addArtwork(onApply); // a moment later the button works
  });

  it("applies only the kept colors", async () => {
    const onApply = renderDialog();
    await toColors();
    fireEvent.click(screen.getByRole("button", { name: /Red/ })); // skip Red
    await waitFor(() => expect(previewCount()).toBe("2"));
    const project = await addArtwork(onApply);
    expect(project.colors.map((c) => c.id)).toEqual(["c2", "c3"]);
    expect(project.objects.every((o) => o.colorId !== "c1")).toBe(true);
    expect(project.objects).toHaveLength(2);
  });

  it("recolors a traced shade, and the new rgb flows into the applied design", async () => {
    const onApply = renderDialog();
    await toColors();
    const recolor = screen.getByLabelText(/Recolor Red/) as HTMLInputElement;
    fireEvent.input(recolor, { target: { value: "#112233" } });
    const project = await addArtwork(onApply);
    const red = project.colors.find((c) => c.id === "c1");
    expect(red?.rgb).toEqual([0x11, 0x22, 0x33]);
  });

  it("renames a traced color, and the name flows into the applied design", async () => {
    const onApply = renderDialog();
    await toColors();
    const rename = screen.getByLabelText(/Rename Red/) as HTMLInputElement;
    fireEvent.change(rename, { target: { value: "Crimson" } });
    fireEvent.blur(rename);
    const project = await addArtwork(onApply);
    expect(project.colors.find((c) => c.id === "c1")?.name).toBe("Crimson");
  });

  it("merges similar shades, reducing the palette with no orphan colorIds", async () => {
    const onApply = renderDialog();
    await toColors();
    // Recolor Green to near-Red so the two are within the merge threshold.
    fireEvent.input(screen.getByLabelText(/Recolor Green/) as HTMLInputElement, {
      target: { value: "#e74637" }, // ≈ rgb(231,70,55), within ΔE of Red
    });
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.click(screen.getByRole("button", { name: /Merge similar shades/ }));
    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: /tap to (keep|skip)/ }).length).toBe(2),
    );
    const project = await addArtwork(onApply);
    expect(project.colors.length).toBe(2);
    const ids = new Set(project.colors.map((c) => c.id));
    expect(project.objects.every((o) => ids.has(o.colorId))).toBe(true);
  });

  it("matches the palette to real threads, stamping brand + code on the applied colors", async () => {
    const onApply = renderDialog();
    await toColors();
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.click(screen.getByRole("button", { name: /Match to thread colors/ }));
    const project = await addArtwork(onApply);
    expect(project.colors.every((c) => c.brand && c.code)).toBe(true);
  });

  it("applies a per-color stitch style: Outline → running, Satin → satin fill", async () => {
    const onApply = renderDialog();
    await toColors();
    // Per-color stitch style lives under Advanced options.
    expect(screen.queryByLabelText(/Stitch style for Red/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText(/Stitch style for Red/) as HTMLSelectElement, {
      target: { value: "outline" },
    });
    fireEvent.change(screen.getByLabelText(/Stitch style for Green/) as HTMLSelectElement, {
      target: { value: "satin" },
    });
    const project = await addArtwork(onApply);
    const red = project.objects.find((o) => o.colorId === "c1");
    const green = project.objects.find((o) => o.colorId === "c2");
    expect(red?.type).toBe("running");
    expect(green?.type).toBe("fill");
    expect(green?.params.fillStyle).toBe("satin");
  });

  it("keeps the color list calm — power tools hidden until Advanced is opened", async () => {
    renderDialog();
    await toColors();
    expect(screen.queryByRole("button", { name: /Merge similar shades/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Match to thread colors/ })).toBeNull();
    expect(screen.queryByLabelText(/Stitch style for Red/)).toBeNull();
    // Opening Advanced reveals them.
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    expect(screen.getByRole("button", { name: /Match to thread colors/ })).toBeTruthy();
    expect(screen.getByLabelText(/Stitch style for Red/)).toBeTruthy();
  });

  it("disables Add artwork when every color is dropped", async () => {
    renderDialog();
    await toColors();
    for (const name of [/Red/, /Green/, /Blue/]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    await waitFor(() => expect(previewCount()).toBe("0"));
    const add = screen.getByRole("button", { name: /Add artwork/ }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
  });

  it("offers a suspected-background ring as keep/skip (default skip), clearing the flag on keep", async () => {
    // The tracer can't tell a page halo from a deliberate rim, so it flags the
    // region instead of deleting it. The chip defaults to SKIP (junk is the
    // common case) but keeping it must be one tap — and an explicit keep clears
    // the flag so Check design never re-nags a decision the user already made.
    const ring = { ...obj("halo", "c1", 60), name: "Red ring (background?)", suspectedBackground: true };
    vi.mocked(imageDataToObjects).mockReturnValue({ colors: COLORS, objects: [...OBJECTS, ring] });
    const onApply = renderDialog();
    // Default: excluded from the live preview (3 of 4 objects) and from apply.
    await toColors("3");
    await screen.findByRole("button", { name: /Red ring \(background\?\)/ }, { timeout: 2000 });
    // Keep it → preview includes it.
    fireEvent.click(screen.getByRole("button", { name: /Red ring \(background\?\) — tap to keep/ }));
    await waitFor(() => expect(previewCount()).toBe("4"));
    const project = await addArtwork(onApply);
    const applied = project.objects.find((o) => o.name === "Red ring (background?)");
    expect(applied, "kept ring lands in the project").toBeDefined();
    expect(applied!.suspectedBackground, "explicit keep clears the flag").toBeUndefined();
  });

  it("skipping a suspected-background ring keeps it out of the applied project", async () => {
    const ring = { ...obj("halo", "c1", 60), name: "Red ring (background?)", suspectedBackground: true };
    vi.mocked(imageDataToObjects).mockReturnValue({ colors: COLORS, objects: [...OBJECTS, ring] });
    const onApply = renderDialog();
    await toColors("3");
    await screen.findByRole("button", { name: /Red ring \(background\?\)/ }, { timeout: 2000 });
    const project = await addArtwork(onApply);
    expect(project.objects.some((o) => o.name === "Red ring (background?)")).toBe(false);
    expect(project.objects).toHaveLength(3);
  });

  // ── Live-Paint (line art) method ─────────────────────────────────────────
  const LP_COLORS = [
    { id: "cw", rgb: [250, 250, 250] as [number, number, number], name: "White" },
    { id: "cb", rgb: [60, 180, 240] as [number, number, number], name: "Blue" },
    { id: "cink", rgb: [15, 15, 18] as [number, number, number], name: "Ink" },
  ];
  const LP_OBJECTS = [
    obj("f1", "cw", 0),
    obj("f2", "cb", 20),
    {
      ...obj("ink", "cink", 40),
      name: "Ink lines",
      params: { fillStyle: "satin" as const, lineArt: true },
    },
  ];

  it("auto-preselects Line art for detected outlined artwork and traces via livePaintObjects", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    vi.mocked(livePaintObjects).mockReturnValue({ colors: LP_COLORS, objects: LP_OBJECTS });
    renderDialog();
    await waitForTrace();
    const btn = screen.getByRole("button", { name: "Line art" }) as HTMLButtonElement;
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/we picked this for you/)).toBeTruthy();
    expect(vi.mocked(livePaintObjects)).toHaveBeenCalled();
    expect(vi.mocked(imageDataToObjects)).not.toHaveBeenCalled();
  });

  it("switching back to Standard trace re-traces via imageDataToObjects", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    vi.mocked(livePaintObjects).mockReturnValue({ colors: LP_COLORS, objects: LP_OBJECTS });
    renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Standard trace" }));
    await waitFor(() => expect(vi.mocked(imageDataToObjects)).toHaveBeenCalled());
  });

  const FUR_ART_YES = {
    isFurArt: true,
    stats: { opaqueFraction: 0.6, furMassCount: 3, ladderDeltaL: 40, maxFamilyHueDeg: 5 },
  };

  it("auto-preselects Fur for detected soft-shaded art and traces via furObjects", async () => {
    vi.mocked(detectFurArt).mockReturnValue(FUR_ART_YES);
    renderDialog();
    await waitForTrace();
    const btn = screen.getByRole("button", { name: "Fur" }) as HTMLButtonElement;
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/soft-shaded fur art, so we picked this/)).toBeTruthy();
    expect(vi.mocked(furObjects)).toHaveBeenCalled();
    expect(vi.mocked(imageDataToObjects)).not.toHaveBeenCalled();
  });

  it("the shade-overlap choice is visible: a magnified diagram changes with Subtle / Deep", async () => {
    // Synthetic users found the Subtle and Deep previews pixel-identical — the
    // 0.6mm difference is a third of a pixel at preview scale.
    vi.mocked(detectFurArt).mockReturnValue(FUR_ART_YES);
    renderDialog();
    await waitForTrace();
    const diagram = () => screen.getByRole("img", { name: /Shade overlap/ });
    fireEvent.click(screen.getByRole("button", { name: "Subtle" }));
    const subtle = Number(diagram().getAttribute("data-overlap-px"));
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    const deep = Number(diagram().getAttribute("data-overlap-px"));
    expect(deep - subtle).toBeGreaterThanOrEqual(10); // 0.6mm × 20 = 12px apart
    expect(diagram().getAttribute("aria-label")).toMatch(/1\.2 mm/);
  });

  it("Line art WINS when both detections fire (outlined shaded art is line art first)", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    vi.mocked(detectFurArt).mockReturnValue(FUR_ART_YES);
    vi.mocked(livePaintObjects).mockReturnValue({ colors: LP_COLORS, objects: LP_OBJECTS });
    renderDialog();
    await waitForTrace();
    const btn = screen.getByRole("button", { name: "Line art" }) as HTMLButtonElement;
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(vi.mocked(furObjects)).not.toHaveBeenCalled();
  });

  it("the Deep shade-overlap preset re-traces with furOverlapMm 1.2", async () => {
    vi.mocked(detectFurArt).mockReturnValue(FUR_ART_YES);
    renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Deep" }));
    await waitFor(() => {
      const calls = vi.mocked(furObjects).mock.calls;
      expect(calls[calls.length - 1][2]).toMatchObject({ furOverlapMm: 1.2 });
    });
    // …and the default preset traces at the measured 0.9mm norm.
    expect(vi.mocked(furObjects).mock.calls[0][2]).toMatchObject({ furOverlapMm: 0.9 });
  });

  it("the per-color style select offers Fur and apply stamps fillStyle: 'fur'", async () => {
    const onApply = renderDialog();
    await toColors();
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText(/Stitch style for Red/) as HTMLSelectElement, {
      target: { value: "fur" },
    });
    const project = await addArtwork(onApply);
    const red = project.objects.find((o) => o.colorId === "c1")!;
    expect(red.params.fillStyle).toBe("fur");
  });

  it("Sketch look maps big faces to open sketch fills; ink, text and small faces stay solid", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    // A big face (30×20mm = 600mm²), a tiny face (3×3mm = 9mm²), an ink-color
    // solid blob, and the ink line network. Only the big face may go sketch.
    const colors = [
      { id: "cw", rgb: [250, 250, 250] as [number, number, number], name: "White" },
      { id: "cink", rgb: [15, 15, 18] as [number, number, number], name: "Ink" },
    ];
    const bigFace = { ...obj("big", "cw", 0), paths: [[{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 20 }, { x: 0, y: 20 }]] };
    const tinyFace = { ...obj("tiny", "cw", 0), paths: [[{ x: 40, y: 0 }, { x: 43, y: 0 }, { x: 43, y: 3 }, { x: 40, y: 3 }]] };
    const inkSolid = { ...obj("solid", "cink", 50), name: "Ink solids", params: { fillStyle: "satin" as const } };
    const inkLines = { ...obj("ink", "cink", 60), name: "Ink lines", params: { fillStyle: "satin" as const, lineArt: true } };
    vi.mocked(livePaintObjects).mockReturnValue({ colors, objects: [bigFace, tinyFace, inkSolid, inkLines] });
    const onApply = renderDialog();
    await waitForTrace("4");
    // The Fill look toggle exists only for line art; flip it to Sketch.
    const openFills = () => document.querySelector("[data-preview]")?.getAttribute("data-preview-open-fills");
    expect(openFills()).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Sketch" }));
    // The preview SHOWS the open look (it rendered pixel-identical to Solid).
    await waitFor(() => expect(openFills()).toBe("1"));
    await toColors("4");
    const project = await addArtwork(onApply);
    const byId = new Map(project.objects.map((o) => [o.id, o]));
    expect(byId.get("big")!.params.fillStyle).toBe("sketch");
    expect(byId.get("big")!.params.density).toBe(0.8);
    expect(byId.get("tiny")!.params.fillStyle).toBeUndefined(); // small detail stays solid
    expect(byId.get("solid")!.params.fillStyle).toBe("satin"); // ink thread untouched
    expect(byId.get("ink")!.params.lineArt).toBe(true);
  });

  it("a per-color style override beats the sketch look", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    const colors = [{ id: "cw", rgb: [250, 250, 250] as [number, number, number], name: "White" }];
    const bigFace = { ...obj("big", "cw", 0), paths: [[{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 20 }, { x: 0, y: 20 }]] };
    vi.mocked(livePaintObjects).mockReturnValue({ colors, objects: [bigFace] });
    const onApply = renderDialog();
    await waitForTrace("1");
    fireEvent.click(screen.getByRole("button", { name: "Sketch" }));
    await toColors("1");
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    fireEvent.change(screen.getByLabelText(/Stitch style for White/) as HTMLSelectElement, {
      target: { value: "satin" },
    });
    const project = await addArtwork(onApply);
    expect(project.objects[0].params.fillStyle).toBe("satin");
  });

  it("the Fill look toggle is absent for the standard trace method", async () => {
    renderDialog(); // default mocks: not line art
    await waitForTrace();
    expect(screen.queryByRole("button", { name: "Sketch" })).toBeNull();
  });

  it("Line art applies colors verbatim (no fringe consolidation) with the ink object last", async () => {
    vi.mocked(detectLineArt).mockReturnValue(LINE_ART_YES);
    // Two near-identical whites that consolidateFringeColors WOULD merge —
    // live paint must keep the palette exactly as the trace produced it.
    const colors = [
      { id: "cw", rgb: [250, 250, 250] as [number, number, number], name: "White" },
      { id: "cw2", rgb: [247, 247, 247] as [number, number, number], name: "White 2" },
      { id: "cink", rgb: [15, 15, 18] as [number, number, number], name: "Ink" },
    ];
    const objects = [
      obj("f1", "cw", 0),
      obj("f2", "cw2", 20),
      { ...obj("ink", "cink", 40), name: "Ink lines", params: { fillStyle: "satin" as const, lineArt: true } },
    ];
    vi.mocked(livePaintObjects).mockReturnValue({ colors, objects });
    const onApply = renderDialog();
    await toColors();
    const project = await addArtwork(onApply);
    expect(project.colors.map((c) => c.id)).toEqual(["cw", "cw2", "cink"]);
    const last = project.objects[project.objects.length - 1];
    expect(last.params.lineArt).toBe(true);
  });

  // ── Up-front questions (fabric + "what matters most") ────────────────────

  it("untouched questions leave the auto path byte-identical: no fabric key, same object references", async () => {
    const onApply = renderDialog();
    await toColors();
    const project = await addArtwork(onApply);
    // REGRESSION GUARD for the one-click path: skipping both questions must
    // change NOTHING — no fabric key sneaks in, and the applied objects carry
    // the trace's exact data (no re-styling, no param stamps) byte for byte.
    expect("fabric" in project).toBe(false);
    expect(JSON.stringify(project.objects)).toBe(JSON.stringify(OBJECTS));
  });

  it("the fabric answer lands on the applied project for the engine's fabric profile", async () => {
    const onApply = renderDialog();
    await waitForTrace();
    fireEvent.change(screen.getByLabelText("Fabric"), { target: { value: "knit" } });
    await toColors();
    const project = await addArtwork(onApply);
    expect(project.fabric).toBe("knit");
  });

  it("the studio's existing fabric choice is preserved through a re-digitize", async () => {
    const onApply = vi.fn();
    const file = new File([new Uint8Array([1, 2, 3])], "logo.png", { type: "image/png" });
    render(
      <AutoDigitizeDialog
        file={file}
        hoop={HOOP}
        initialFabric="pile"
        onApply={onApply}
        onClose={vi.fn()}
      />,
    );
    await toColors();
    const project = await addArtwork(onApply);
    // The wizard replaces the whole project — losing a previously chosen fabric
    // would silently change the sew-out. It rides through untouched.
    expect(project.fabric).toBe("pile");
  });

  it("Crisp lettering biases detail to Detailed and never swaps words out unreviewed", async () => {
    renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Crisp lettering" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Detailed" }).getAttribute("aria-pressed")).toBe("true"),
    );
    // No silent whole-image OCR replacement: words are only offered, per text
    // area, on the Text step (it once read a badge's artwork as "(ad)").
    expect(screen.queryByRole("checkbox", { name: /Recognize text as lettering/ })).toBeNull();
    // …and the biased detail actually reaches the tracer.
    await waitFor(() =>
      expect(vi.mocked(imageDataToObjects).mock.calls.at(-1)?.[2]?.detail).toBe("detailed"),
    );
  });

  it("Fewer stitches biases to a smoother trace, one fewer color, lighter open fills", async () => {
    const onApply = renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Fewer stitches" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Smoother" }).getAttribute("aria-pressed")).toBe("true"),
    );
    // suggestColorCount mocks 4 → economy trims to 3, and the trace re-runs at 3.
    await waitFor(() => expect(vi.mocked(imageDataToObjects).mock.calls.at(-1)?.[1]).toBe(3));
    await toColors();
    const project = await addArtwork(onApply);
    for (const o of project.objects) {
      expect(o.params.density).toBe(0.35);
      expect(o.params.outline).toBe(false);
    }
  });

  it("Solid coverage stamps tighter density on plain fills only", async () => {
    const stroke = {
      ...obj("s1", "c1", 60),
      name: "Red outline",
      params: { fillStyle: "satin" as const, lineArt: true },
    };
    vi.mocked(imageDataToObjects).mockReturnValue({ colors: COLORS, objects: [...OBJECTS, stroke] });
    const onApply = renderDialog();
    await waitForTrace("4");
    fireEvent.click(screen.getByRole("button", { name: "Solid coverage" }));
    await toColors("4");
    const project = await addArtwork(onApply);
    const plain = project.objects.filter((o) => !o.params.lineArt);
    expect(plain.length).toBeGreaterThan(0);
    for (const o of plain) expect(o.params.density).toBe(0.27);
    // The line-art stroke network keeps its own spacing.
    const ink = project.objects.find((o) => o.params.lineArt)!;
    expect(ink.params.density).toBeUndefined();
  });

  it("an explicit detail choice survives a later priority change — bias never fights the user", async () => {
    renderDialog();
    await waitForTrace();
    fireEvent.click(screen.getByRole("button", { name: "Detailed" }));
    fireEvent.click(screen.getByRole("button", { name: "Fewer stitches" }));
    // Economy's smooth default must NOT override the user's Detailed.
    expect(screen.getByRole("button", { name: "Detailed" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Smoother" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("an SVG with <text> shows the Text-tool notice; rasters never do", async () => {
    // Vector import deliberately skips <text> (no rasterizing type) — the
    // dialog must say so and point at the studio's native Text tool.
    const file = new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
    // jsdom's File lacks Blob.text(); the dialog reads the SVG source with it.
    (file as unknown as { text: () => Promise<string> }).text = async () => "<svg/>";
    render(<AutoDigitizeDialog file={file} hoop={HOOP} onApply={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(previewCount()).toBe("1"), { timeout: 2000 });
    expect(screen.getByText(/Text tool/)).toBeTruthy();
    expect(screen.getByText(/2 text elements/)).toBeTruthy();
    cleanup();
    // A raster source (the parse mock is SVG-only) never shows the notice.
    renderDialog();
    await waitForTrace();
    expect(screen.queryByText(/Text tool/)).toBeNull();
  });
});
