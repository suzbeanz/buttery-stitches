import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, ChevronDown, Eye, EyeOff, Minus, Plus } from "lucide-react";
import type { EmbObject, FabricType, Hoop, Project, ThreadColor } from "../types/project";
import { FABRICS } from "../types/project";
import { loadImageData } from "../lib/image";
import {
  imageDataToObjects,
  estimateColorComplexity,
  suggestColorCount,
  detectLineArt,
  detectFurArt,
  livePaintObjects,
  furObjects,
  type DigitizeDetail,
} from "../lib/trace";
import { readTextLines } from "../lib/trace/ocr";
import { prepareLineForOcr, cleanOcrText, readingMatchesGlyphs, unrollArcBand } from "../lib/trace/ocrPrep";
import {
  detectTextClusters,
  smallTextLines,
  placeManualText,
  placeGuidedText,
  applyManualText,
  type DetectedTextCluster,
} from "../lib/trace/manualText";
import { carryWords, placeWord, type PlacedWord } from "../lib/trace/textWords";
import { loadFont, DEFAULT_FONT_ID } from "../lib/text/fonts";
import type { Font } from "opentype.js";
import { parseSvgShapes } from "../lib/trace/svgParse";
import { svgShapesToObjects } from "../lib/trace/svgImport";
import { mergeSimilarColors, consolidateFringeColors } from "../lib/thread/reduce";
import { matchColorsToChart } from "../lib/thread/match";
import { carryColorEdits } from "../lib/thread/carryEdits";
import { THREAD_CHARTS } from "../lib/thread/catalog";
import { pathsBounds, type Bounds } from "../lib/geometry";
import { tooSmallTextRows, TEXT_READS_BEST_MM } from "../lib/trace/smallDetail";
import { recolorThread } from "../lib/trace/colorname";
import { isLightThread } from "../lib/thread/match";
import { polygonArea } from "../lib/trace/classify";
import { styleObject, SKETCH_DENSITY, STITCH_STYLE_OPTIONS, type StitchStyle } from "../lib/stitchStyle";
import { priorityDefaults, applyPriorityParams, type DigitizePriority } from "../lib/digitizePriority";
import { useEscapeToClose, useDialogFocus } from "./useEscapeToClose";
import { logError } from "../lib/log";

/**
 * Auto-digitize WIZARD — the ARTWORK step of the pipeline, deliberately not the
 * stitch step. Digitizing well is user-assisted: this dialog only turns the
 * image into clean, editable VECTOR artwork (Image · Colors · Text), previewed
 * flat exactly as it will land. The artwork is added to the studio as ordinary
 * shapes the user can reshape, recolor, delete and paint-bucket with the full
 * editing toolset — and only then turned into stitches (Clean up · Check ·
 * Stitch view). Nothing re-traces on navigation: all state lives in place, so
 * Back/Next is instant. Best for clean logos and line art; photos are out of
 * scope and warned about — embroidery is flat color and line, not continuous
 * tone.
 */

/** Wizard steps. Text auto-skips when the trace found no text-like clusters. */
const STEP_LABELS = ["Image", "Colors", "Text"] as const;
type WizardStep = 0 | 1 | 2;

/** Above this estimated color count, the image is probably a photo. */
const PHOTO_COMPLEXITY = 160;
/** Above this many mm per source pixel the image is too small for the hoop:
 *  curves stair-step and thin parts fall below a pixel (a 250px kitten on a
 *  100mm design is 0.37mm/px). Warned, never blocked. */
const LOW_RES_MM_PER_PX = 0.33;
/** …and the resolution the warning recommends instead. */
const GOOD_MM_PER_PX = 0.15;
/** How long to wait after a settings change before re-tracing (ms). */
const RETRACE_DEBOUNCE_MS = 250;
const MIN_COLORS = 2;
const MAX_COLORS = 12;

/** How the image becomes stitches (Image-step choice, auto-preselected). */
type DigitizeMethod = "standard" | "lineart" | "fur";

/** Overall FILL LOOK for line art: flat solid color (a patch), or the open
 *  sketch rows of the hand-drawn commercial style (fabric shows through). */
type FillLook = "solid" | "sketch";

/** Faces below this area keep their solid fill even in the sketch look: the
 *  reference designs satin their small details (a rat's feet, an eye) — two
 *  sketch rows across a tiny face read broken, not textured. */
const SKETCH_MIN_FACE_MM2 = 30;

const rgbToHex = (rgb: [number, number, number]) =>
  "#" + rgb.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("");
const hexToRgb = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

/** Two taps closer together than this are one double tap. */
const DOUBLE_TAP_MS = 400;

export default function AutoDigitizeDialog({
  file,
  hoop,
  hasExistingWork = false,
  initialFabric,
  onApply,
  onClose,
}: {
  file: File;
  hoop: Hoop;
  hasExistingWork?: boolean;
  /** The studio's current fabric, so the wizard's fabric question starts from
   *  (and preserves) it. Undefined = never chosen anywhere yet. */
  initialFabric?: FabricType;
  onApply: (project: Project) => void;
  onClose: () => void;
}) {
  const [imageData, setImageData] = useState<ImageData | null>(null);
  // A vector (SVG) source is imported EXACTLY — its shapes become stitch objects
  // directly, skipping the raster tracer's resolution ceiling. Null for rasters.
  const isSvg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  const [svgShapes, setSvgShapes] = useState<{
    shapes: ReturnType<typeof parseSvgShapes>;
  } | null>(null);
  const [numColors, setNumColors] = useState(4);
  const [userSetColors, setUserSetColors] = useState(false);
  // DIGITIZING METHOD. "standard": posterize-by-color trace. "lineart": the
  // Live-Paint model for outlined cartoon art — dark linework becomes one
  // stroke network sewn LAST, every enclosed face between the lines becomes a
  // flat color fill sampled from the image. (Photos are deliberately NOT a
  // mode: continuous tone isn't embroiderable and we don't pretend otherwise.)
  // Auto-detection preselects lineart until the user chooses explicitly.
  const [method, setMethod] = useState<DigitizeMethod>("standard");
  const [userSetMethod, setUserSetMethod] = useState(false);
  // FILL LOOK (line art only): solid patch color, or the open sketch-row
  // texture of the hand-drawn commercial style. A pure param overlay — no
  // re-trace — mapped over the faces at preview/apply time.
  const [look, setLook] = useState<FillLook>("solid");
  // SHADE OVERLAP (fur only): how far each darker shade tucks under the next
  // lighter one, baked into the traced geometry. 0.9mm = the measured
  // commercial norm; the presets bracket it.
  const [furOverlap, setFurOverlap] = useState(0.9);
  const [removeBackground, setRemoveBackground] = useState(true);
  const [detail, setDetail] = useState<DigitizeDetail>("balanced");
  const [userSetDetail, setUserSetDetail] = useState(false);
  // UP-FRONT QUESTIONS (small and skippable — sensible defaults, never block
  // the one-click path). Fabric flows into the applied project so the engine's
  // existing fabric profile (density/pull/underlay multipliers) picks it up;
  // undefined = never chosen anywhere, and the key is then omitted so the
  // untouched auto path stays byte-identical. The priority biases the wizard's
  // SUGGESTED defaults via one pure function (lib/digitizePriority) — an
  // explicit user choice always wins over the bias.
  const [fabric, setFabric] = useState<FabricType | undefined>(initialFabric);
  const [priority, setPriority] = useState<DigitizePriority>("balanced");
  // Text-retype assist: detected text-like clusters + the string the user types
  // for each. Typed clusters are replaced with crisp authored lettering — the
  // professional move for text OCR can't read (small, stylized, rotated).
  const [textClusters, setTextClusters] = useState<DetectedTextCluster[]>([]);
  const [textAssign, setTextAssign] = useState<Record<string, string>>({});
  // "keep original letterforms" mode: guide clean satin down the TRACED letter
  // shapes (their type, our stitch quality) instead of re-setting in our font.
  const [textKeepShapes, setTextKeepShapes] = useState(false);
  // AUTO-READ: each detected text area is OCR'd on its own (cropped, levelled,
  // dark-on-light) and its box PRE-FILLED, so the default result is crisp
  // lettering instead of traced pixels — the user only checks the spelling.
  // Boxes the user has typed in are never overwritten.
  const [ocrStatus, setOcrStatus] = useState<"idle" | "reading" | "read" | "unread" | "unavailable">("idle");
  const [autoReadIds, setAutoReadIds] = useState<Set<string>>(new Set());
  const userTypedIds = useRef<Set<string>>(new Set());
  // WORDS SURVIVE A RE-TRACE. Each trace finds the text areas afresh, under new
  // ids, so changing a colour or the detail silently threw typed words away.
  // The picture hasn't changed, so what was said about a spot still holds.
  const wordsRef = useRef<PlacedWord[]>([]);
  const [font, setFont] = useState<Font | null>(null);
  // Power tools (per-color stitch style, palette merge/match) stay tucked until
  // asked for, so the first view is calm and most users never need them.
  const [advanced, setAdvanced] = useState(false);
  const [updating, setUpdating] = useState(true); // a trace is in flight
  const [error, setError] = useState<string | null>(null);
  // The source file couldn't be decoded at all (corrupt / unsupported format).
  // Everything downstream is dead, so the panes show a clear error state
  // instead of a broken-image glyph and a forever-"Updating…" veil.
  const [loadFailed, setLoadFailed] = useState(false);
  // The live trace result. Re-runs (debounced) whenever the settings change.
  const [result, setResult] = useState<{ colors: ThreadColor[]; objects: EmbObject[] } | null>(null);
  // Lines of lettering the trace had to drop as too small to stitch at this
  // size — said out loud instead of vanishing (a 10px tagline under a logo).
  const [smallTextRows, setSmallTextRows] = useState<Bounds[]>([]);
  // Lines that DID trace but whose letters are too small to read once sewn
  // (lettering size, mm, smallest first).
  const [hardToReadLines, setHardToReadLines] = useState<number[]>([]);
  const [keptIds, setKeptIds] = useState<Set<string>>(new Set());
  // COLOUR EDITS SURVIVE A RE-TRACE. Changing the colour count (or detail)
  // re-traces with fresh colour ids; recolours, renames and skips used to be
  // silently reset. Each trace records every colour's ORIGINAL traced shade and
  // name; the next trace hands an edit to the new colour nearest that shade.
  const tracedRef = useRef<Map<string, { rgb: [number, number, number]; name?: string }>>(new Map());
  const resultRef = useRef(result);
  resultRef.current = result;
  const keptRef = useRef(keptIds);
  keptRef.current = keptIds;
  // Objects the tracer flagged as possible leftover page background, excluded
  // by default — a deliberate rim and a page halo look identical, so the USER
  // decides here (a visible keep/skip chip) instead of the tracer silently
  // deleting possible art.
  const [excludedIds, setExcludedIds] = useState<Set<string>>(new Set());
  // Per-color stitch style override (by colorId). "auto" = the trace's own
  // fill/line-art classification; otherwise force the whole color one way.
  const [styleById, setStyleById] = useState<Record<string, StitchStyle>>({});
  // Wizard position + the furthest step reached (completed chips stay tappable).
  const [step, setStep] = useState<WizardStep>(0);
  const [maxStep, setMaxStep] = useState<WizardStep>(0);
  useEscapeToClose(onClose);
  const dialogRef = useDialogFocus<HTMLDivElement>();

  const goTo = (s: WizardStep) => {
    setStep(s);
    setMaxStep((m) => (s > m ? s : m));
  };
  // The Text step only exists when the trace found text-like clusters; the
  // Colors step is final otherwise (its primary action becomes Add artwork).
  const hasTextStep = textClusters.length > 0;
  const lastStep: WizardStep = hasTextStep ? 2 : 1;
  // A DOUBLE TAP is one tap. The next step's button sits where Next was, so the
  // second tap skipped a step (or added the artwork unseen). Hold the buttons
  // for a moment after a pointer press; keyboard presses (detail 0) pass.
  const [settling, setSettling] = useState(false);
  useEffect(() => {
    if (!settling) return;
    const t = setTimeout(() => setSettling(false), DOUBLE_TAP_MS);
    return () => clearTimeout(t);
  }, [settling]);
  const goNext = (e: React.MouseEvent) => {
    if (e.detail > 0) setSettling(true);
    goTo((Math.min(lastStep, step + 1)) as WizardStep);
  };
  const goBack = () => setStep((Math.max(0, step - 1)) as WizardStep);

  // Created and revoked by the SAME effect: a useMemo'd URL revoked by an
  // effect cleanup broke the preview whenever the effect re-ran (React's
  // dev double-mount revoked it under the still-loading <img>).
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setPreviewUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  // Source image as a canvas + the SAME mm mapping the trace uses, so cluster
  // quads (mm) can be cropped back out of the image for thumbnails.
  const srcCanvas = useMemo(() => {
    if (!imageData) return null;
    const c = document.createElement("canvas");
    c.width = imageData.width;
    c.height = imageData.height;
    try {
      c.getContext("2d")?.putImageData(imageData, 0, 0);
    } catch {
      return null;
    }
    return c;
  }, [imageData]);
  const mmMap = useMemo(() => {
    if (!imageData) return null;
    const fit = 0.92;
    const mmPerPx = Math.min(hoop.wMm / imageData.width, hoop.hMm / imageData.height) * fit;
    return {
      mmPerPx,
      offsetX: (hoop.wMm - imageData.width * mmPerPx) / 2,
      offsetY: (hoop.hMm - imageData.height * mmPerPx) / 2,
    };
  }, [imageData, hoop]);

  useEffect(() => {
    let alive = true;
    setLoadFailed(false);
    wordsRef.current = []; // another picture, other words
    loadImageData(file)
      .then((d) => alive && setImageData(d))
      .catch((e) => {
        logError(`Couldn't load image: ${(e as Error).message}`, (e as Error).stack);
        if (!alive) return;
        // No pixels → no trace will ever run: end the "updating" veil and show
        // a recoverable error instead of an eternal spinner.
        setLoadFailed(true);
        setUpdating(false);
        setError("Couldn't read that image file. Try a PNG, JPG, GIF, WebP, or SVG export of your artwork.");
      });
    // Vector source: also parse its shapes for the exact-geometry import path.
    if (isSvg) {
      file
        .text()
        .then((txt) => {
          if (alive) setSvgShapes({ shapes: parseSvgShapes(txt) });
        })
        .catch(() => alive && setSvgShapes({ shapes: null }));
    }
    return () => {
      alive = false;
    };
  }, [file, isSvg]);

  const complexity = useMemo(
    () => (imageData ? estimateColorComplexity(imageData) : 0),
    [imageData],
  );
  const looksLikePhoto = complexity > PHOTO_COMPLEXITY;
  // Visible <text> elements in a vector import: deliberately NOT traced
  // (rasterized type sews badly) — the notice points at the native Text tool.
  const svgTextCount = isSvg ? svgShapes?.shapes?.textCount ?? 0 : 0;
  // Live-Paint detection: does the image read as outlined line art (a dark
  // connected line network enclosing flat color faces)? Raster sources only.
  const lineArt = useMemo(
    () => (imageData && !isSvg ? detectLineArt(imageData) : null),
    [imageData, isSvg],
  );

  // Fur detection: a ladder of same-hue shades laid as large interlocking
  // masses — the soft-shaded coat look. Raster sources only.
  const furDetect = useMemo(
    () => (imageData && !isSvg ? detectFurArt(imageData) : null),
    [imageData, isSvg],
  );

  // Auto-preselect the method for detected art classes — the posterize trace
  // visibly butchers both (line art's ink becomes filled blobs; a shade
  // ladder loses its dark→light layering and overlaps). Line art wins when
  // both fire: outlined cartoon art with shaded fills is line art first. The
  // user's explicit choice always wins.
  useEffect(() => {
    if (userSetMethod) return;
    if (lineArt?.isLineArt) setMethod("lineart");
    else if (furDetect?.isFurArt) setMethod("fur");
  }, [lineArt, furDetect, userSetMethod]);

  // Adaptive default color count, graded to the image's dominant-color count
  // (flat logos land low, busy art/photos higher) instead of a binary 4/8. Once
  // the user nudges the stepper we stop steering. Line art counts its actual
  // face colors + ink instead — the generic suggester's area floor misses a
  // cartoon's small-but-real features (a mouth is <1% of the pixels).
  useEffect(() => {
    if (!imageData || userSetColors) return;
    if (method === "lineart" && lineArt?.isLineArt) {
      // Face-exact structural count — the priority bias never trims it (dropping
      // a face color deletes a real cartoon feature, not "a stitch saving").
      setNumColors(Math.max(MIN_COLORS, Math.min(MAX_COLORS, lineArt.suggestedColors)));
      return;
    }
    // Fur needs room for the shade ladder: the commercial norm is 4 fur shades
    // plus at least one detail color, so floor the suggestion at 5. The floor
    // re-applies AFTER the priority bias so economy can never starve the ladder.
    const floor = method === "fur" ? 5 : MIN_COLORS;
    const base = Math.max(floor, suggestColorCount(imageData, MIN_COLORS, MAX_COLORS));
    setNumColors(Math.max(floor, priorityDefaults(priority, base).colorCount));
  }, [imageData, userSetColors, method, lineArt, priority]);

  // The priority question steers the DEFAULT detail level — but only until the
  // user touches that control themselves.
  useEffect(() => {
    const d = priorityDefaults(priority, MIN_COLORS); // colorCount unused here
    if (!userSetDetail) setDetail(d.detail);
  }, [priority, userSetDetail]);

  // LIVE re-trace: whenever the image or any setting changes, re-digitize after a
  // short debounce so dragging the stepper doesn't trace on every tick. The trace
  // (and optional OCR) runs off the debounce; the preview shows an "updating" veil.
  useEffect(() => {
    if (!imageData) return;
    // A vector import waits for its shapes to finish parsing.
    if (isSvg && !svgShapes) return;
    let alive = true;
    setUpdating(true);
    const handle = setTimeout(async () => {
      try {
        const fit = 0.92;
        const mmPerPx = Math.min(hoop.wMm / imageData.width, hoop.hMm / imageData.height) * fit;
        const offsetX = (hoop.wMm - imageData.width * mmPerPx) / 2;
        const offsetY = (hoop.hMm - imageData.height * mmPerPx) / 2;
        // VECTOR path: import the SVG's shapes exactly (no raster ceiling). Falls
        // back to the raster tracer if the SVG couldn't be parsed.
        // LINE-ART path: the Live-Paint model — faces between the dark linework
        // fill flat, the ink network sews last on top.
        const liveArt = method === "lineart" && !isSvg;
        const furArt = method === "fur" && !isSvg;
        const traceOpts = { mmPerPx, offsetX, offsetY, removeBackground, detail, furOverlapMm: furOverlap };
        const traced =
          isSvg && svgShapes?.shapes
            ? svgShapesToObjects(svgShapes.shapes.shapes, {
                contentW: svgShapes.shapes.contentW,
                contentH: svgShapes.shapes.contentH,
                hoopWmm: hoop.wMm,
                hoopHmm: hoop.hMm,
                maxColors: numColors,
                removeBackground,
              })
            : liveArt
              ? livePaintObjects(imageData, numColors, traceOpts)
              : furArt
                ? furObjects(imageData, numColors, traceOpts)
                : imageDataToObjects(imageData, numColors, traceOpts);
        // Collapse near-duplicate palette entries k-means split off a flat region
        // (anti-alias bands, thin shadow shades) so the body doesn't fragment and
        // thread slots aren't wasted. Area-aware, so distinct colors stay.
        // Live paint SKIPS this: its palette is already face-exact, and the
        // outer-ring-area weighting would over-weigh the ink silhouette (and the
        // ΔE30 fringe rule could merge an eye-white into the hat-white, or a
        // dark face color INTO the ink colorId — dragging the ink group forward
        // in fixStitches' color-grouped ordering).
        // FUR skips it too: adjacent fur SHADES are close by design, and a ΔE
        // merge would collapse the very layering (and its dark→light order)
        // the mode exists to produce.
        const { colors, objects } = liveArt || furArt
          ? traced
          : consolidateFringeColors(
              {
                version: 1,
                widthMm: hoop.wMm,
                heightMm: hoop.hMm,
                // Listed per-property (not spread) so the effect's dependency
                // list can name exactly what it reads.
                hoop: { wMm: hoop.wMm, hMm: hoop.hMm, name: hoop.name },
                colors: traced.colors,
                objects: traced.objects,
              },
              // Fringe cleanup may collapse duplicates, never the user's colour
              // budget — the trace already chose the best numColors clusters.
              numColors,
            );

        // Words are NEVER swapped out silently during the trace. (A whole-image
        // OCR pass used to replace every object under each box it thought was a
        // word, with no review — on a badge it read the artwork as "(ad)" and
        // deleted the design.) Text is read per detected text area on the Text
        // step instead, where every word is shown beside its crop to check.
        const finalObjects = objects;
        if (!alive) return;
        const { colors: carried, skipped } = carryColorEdits(
          colors,
          resultRef.current?.colors ?? [],
          tracedRef.current,
          keptRef.current,
        );
        tracedRef.current = new Map(colors.map((c) => [c.id, { rgb: c.rgb, name: c.name }]));
        setResult({ colors: carried, objects: finalObjects });
        setSmallTextRows("tooSmall" in traced && traced.tooSmall ? tooSmallTextRows(traced.tooSmall) : []);
        setHardToReadLines(smallTextLines(finalObjects));
        // Keep all by default each trace — except colours whose earlier twin the
        // user had skipped.
        setKeptIds(new Set(carried.filter((c) => !skipped.has(c.id)).map((c) => c.id)));
        // Suspected-background regions start EXCLUDED but visible as a chip.
        setExcludedIds(new Set(finalObjects.filter((o) => o.suspectedBackground).map((o) => o.id)));
        setStyleById({}); // a fresh trace = fresh colorIds, so clear overrides
        // Offer the text-retype assist for any text-like clusters in the trace.
        const clusters = detectTextClusters(finalObjects);
        const words = carryWords(wordsRef.current, clusters);
        setTextClusters(clusters);
        setTextAssign(words.assign);
        setAutoReadIds(words.read);
        userTypedIds.current = words.typed;
        setOcrStatus("idle");
        setError(
          objects.length === 0
            ? "No shapes found. Try more colors or turn off background removal."
            : null,
        );
      } catch (e) {
        logError(`Digitize failed: ${(e as Error).message}`, (e as Error).stack);
        if (alive) setError((e as Error).message);
      } finally {
        if (alive) setUpdating(false);
      }
    }, RETRACE_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(handle);
    };
  }, [imageData, svgShapes, isSvg, numColors, removeBackground, detail, hoop.wMm, hoop.hMm, hoop.name, method, furOverlap]);

  // AUTO-READ the detected text areas once the user is past the Image step
  // (settings mostly final, so the trace — and its cluster ids — are stable).
  useEffect(() => {
    if (step < 1 || textClusters.length === 0 || !srcCanvas || !mmMap) return;
    let alive = true;
    setOcrStatus("reading");
    const crops = textClusters.map((cl) => cropClusterForOcr(srcCanvas, mmMap, cl));
    const usable = crops.map((c, i) => [c, i] as const).filter((e): e is readonly [HTMLCanvasElement, number] => !!e[0]);
    readTextLines(usable.map(([c]) => c))
      .then((readings) => {
        if (!alive) return;
        if (!readings) return setOcrStatus("unavailable");
        const filled: Record<string, string> = {};
        readings.forEach((r, k) => {
          const cl = textClusters[usable[k][1]];
          const text = cleanOcrText(r.text);
          if (
            text &&
            r.confidence >= OCR_MIN_CONFIDENCE &&
            readingMatchesGlyphs(text, cl.glyphCount) &&
            !userTypedIds.current.has(cl.id)
          )
            filled[cl.id] = text;
        });
        const ids = Object.keys(filled);
        if (ids.length > 0) {
          setTextAssign((prev) => {
            const next = { ...prev };
            for (const id of ids) if (!userTypedIds.current.has(id) && !(next[id] ?? "").trim()) next[id] = filled[id];
            return next;
          });
          setAutoReadIds((prev) => new Set([...prev, ...ids]));
          for (const id of ids) placeWord(wordsRef.current, textClusters.find((c) => c.id === id)!, filled[id], false);
        }
        setOcrStatus(ids.length > 0 ? "read" : "unread");
      })
      .catch(() => alive && setOcrStatus("unread"));
    return () => {
      alive = false;
    };
    // Re-read only when the clusters themselves change (a fresh trace); moving
    // between steps must not re-run recognition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textClusters, srcCanvas, mmMap, step >= 1]);

  // Load the lettering font once — the text-retype assist needs it.
  useEffect(() => {
    let alive = true;
    loadFont(DEFAULT_FONT_ID).then((f) => alive && setFont(f)).catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const colorById = useMemo(
    () => new Map((result?.colors ?? []).map((c) => [c.id, c] as const)),
    [result],
  );
  // Traced objects with any user-typed text swapped for authored lettering. This
  // is a pure overlay on the trace (no re-trace), so typing updates the preview
  // instantly. Falls back to the plain trace when nothing is typed or the font
  // hasn't loaded.
  const objectsWithText = useMemo(() => {
    if (!result) return [];
    const named = Object.values(textAssign).some((v) => v.trim().length > 0);
    if (!named || !font || textClusters.length === 0) return result.objects;
    const place = textKeepShapes ? placeGuidedText : placeManualText;
    const res = place({
      assignments: textAssign,
      clusters: textClusters,
      objects: result.objects,
      font,
      fontId: DEFAULT_FONT_ID,
    });
    return applyManualText(result.objects, res);
  }, [result, textAssign, textClusters, font, textKeepShapes]);
  // The ink thread's objects (stroke network + solid blobs) never take the
  // sketch look — open rows down the linework would erase the drawing.
  const inkColorIds = useMemo(
    () => new Set((result?.objects ?? []).filter((o) => o.params.lineArt).map((o) => o.colorId)),
    [result],
  );
  // The FILL LOOK overlay: in sketch look, each big-enough face becomes an open
  // sketch fill. Linework, ink solids, authored lettering and small detail
  // faces keep their solid treatment (the reference designs do exactly this).
  const lookStyled = (o: EmbObject): EmbObject => {
    if (look !== "sketch" || method !== "lineart") return o;
    if (o.params.lineArt || o.text || inkColorIds.has(o.colorId)) return o;
    const area = o.paths.reduce((s, r) => s + Math.abs(polygonArea(r)), 0);
    if (area < SKETCH_MIN_FACE_MM2) return o;
    return { ...o, type: "fill", params: { ...o.params, fillStyle: "sketch", density: SKETCH_DENSITY } };
  };
  const keptObjects = useMemo(
    () =>
      result
        ? objectsWithText
            .filter((o) => keptIds.has(o.colorId) && !excludedIds.has(o.id))
            .map((o) => styleObject(lookStyled(o), styleById[o.colorId] ?? "auto"))
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lookStyled closes over look/method/inkColorIds, listed directly
    [result, objectsWithText, keptIds, excludedIds, styleById, look, method, inkColorIds],
  );

  const setColors = (n: number) => {
    setUserSetColors(true);
    setNumColors(Math.max(MIN_COLORS, Math.min(MAX_COLORS, n)));
  };

  const toggleColor = (id: string) =>
    setKeptIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Edit the traced palette in place (no re-trace): recolor swaps a shade,
  // rename labels it. Both flow straight into `result.colors`, so the preview
  // and the applied design pick them up.
  const recolor = (id: string, rgb: [number, number, number]) =>
    setResult((prev) => (prev ? { ...prev, ...recolorThread(prev.colors, prev.objects, id, rgb) } : prev));
  const setStyle = (id: string, style: StitchStyle) => setStyleById((prev) => ({ ...prev, [id]: style }));
  const rename = (id: string, name: string) =>
    setResult((prev) =>
      prev
        ? { ...prev, colors: prev.colors.map((c) => (c.id === id ? { ...c, name: name.trim() || undefined } : c)) }
        : prev,
    );

  // Collapse near-duplicate shades (anti-alias bands, JPEG noise) under a ΔE
  // threshold — fewer, cleaner threads without a re-trace.
  const MERGE_DELTA_E = 10;
  const mergeSimilar = () => {
    if (!result) return;
    // Live paint: the ink color/object sit out the merge. A ΔE≤10 merge of a
    // near-black face color INTO the ink colorId would remap ids and drag the
    // ink group forward in fixStitches' color-grouped ordering — the linework
    // must stay the last thing sewn. Fur: the SHADE ladder sits out entirely —
    // adjacent fur shades are close by design, and merging two collapses the
    // dark→light layering the mode exists to produce.
    const inkIds = new Set(
      method === "lineart"
        ? result.objects.filter((o) => o.params.lineArt).map((o) => o.colorId)
        : method === "fur"
          ? result.objects.filter((o) => o.params.fillStyle === "fur").map((o) => o.colorId)
          : [],
    );
    const mergeColors = result.colors.filter((c) => !inkIds.has(c.id));
    const mergeObjects = result.objects.filter((o) => !inkIds.has(o.colorId));
    const merged = mergeSimilarColors(
      { version: 1, widthMm: hoop.wMm, heightMm: hoop.hMm, hoop: { ...hoop }, colors: mergeColors, objects: mergeObjects },
      MERGE_DELTA_E,
    );
    const inkColors = result.colors.filter((c) => inkIds.has(c.id));
    const inkObjects = result.objects.filter((o) => inkIds.has(o.colorId));
    setResult({
      colors: [...merged.colors, ...inkColors],
      objects: [...merged.objects, ...inkObjects],
    });
    setKeptIds(new Set([...merged.colors, ...inkColors].map((c) => c.id)));
  };

  // Snap the traced palette to the nearest real threads (name + code + exact spool
  // rgb), so the design lands ready to order instead of as raw scanned colors.
  const matchToThreads = () => {
    if (!result) return;
    setResult({ ...result, colors: matchColorsToChart(result.colors, THREAD_CHARTS[0]) });
  };

  /** Add the kept ARTWORK to the studio — verbatim vector shapes, no stitch
   *  pass. Turning artwork into stitches is the studio's job (Clean up · Check
   *  · Stitch view), AFTER the user has reshaped and recolored the tracing
   *  with the full editing toolset. Instant: no engine, no cleanup. */
  // Adding a big trace runs the stitch engine synchronously (seconds on a
  // detailed cartoon). Show a busy state and let it PAINT before the work
  // starts, so the tap visibly registers instead of the page just freezing.
  const [applying, setApplying] = useState(false);
  function requestApply() {
    if (applying) return;
    setApplying(true);
    requestAnimationFrame(() =>
      setTimeout(() => {
        try {
          apply();
        } finally {
          setApplying(false);
        }
      }, 0),
    );
  }

  function apply() {
    if (!result) return;
    const colors = result.colors.filter((c) => keptIds.has(c.id));
    // The priority's density/outline defaults stamp onto plain solid fills only
    // (pure, identity for "balanced" — see lib/digitizePriority), AFTER the
    // style overrides so an explicit sketch/fur density always wins.
    const bias = priorityDefaults(priority, numColors);
    const objects = objectsWithText
      .filter((o) => keptIds.has(o.colorId) && !excludedIds.has(o.id))
      // An explicit KEEP is a decision — clear the flag so Check design never
      // re-nags about an object the user already ruled on.
      .map((o) => (o.suspectedBackground ? { ...o, suspectedBackground: undefined } : o))
      .map((o) => styleObject(lookStyled(o), styleById[o.colorId] ?? "auto"))
      .map((o) => applyPriorityParams(o, bias));
    if (objects.length === 0) return;
    const project: Project = {
      version: 1,
      widthMm: hoop.wMm,
      heightMm: hoop.hMm,
      hoop: { ...hoop },
      // Only include the fabric when one was ever chosen (here or already in
      // the studio) — an untouched question leaves the project byte-identical.
      ...(fabric !== undefined ? { fabric } : {}),
      colors,
      objects,
    };
    try {
      onApply(project);
    } catch (e) {
      logError(`Apply failed: ${(e as Error).message}`, (e as Error).stack);
      setError((e as Error).message);
    }
  }

  return createPortal(
    // Portaled to <body>: this dialog mounts inside the top bar, and any
    // scroll/transform ancestor there silently clips a fixed overlay on iOS
    // Safari (a header overflow once reduced this dialog to a title sliver).
    // A tap OUTSIDE does nothing: on a phone it is a slip, and it threw away
    // everything typed and chosen. Cancel (or Escape) closes.
    <div className="anim-scrim-in fixed inset-0 z-50 flex items-center justify-center bg-navy/40 p-2 sm:p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label="Turn an image into stitches"
        className="anim-press-in max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-sm border-[2.5px] border-ink bg-cream p-3 shadow-press outline-none sm:p-5"
      >
        <h2 className="mb-2 font-label text-lg font-semibold uppercase tracking-[0.08em] text-navy">
          Turn an image into stitches
        </h2>

        {/* Step chips: where you are, where you've been (visited chips stay
            tappable), and that Text only exists when text was found. */}
        <ol className="mb-3 flex flex-wrap items-center gap-1" aria-label="Steps" data-wizard-step={step}>
          {STEP_LABELS.map((label, i) => {
            const skipped = i === 2 && !hasTextStep;
            const reachable = i <= maxStep && !skipped;
            const current = step === i;
            return (
              <li key={label} className="flex items-center gap-1">
                {i > 0 && <span className="text-navy/25" aria-hidden>·</span>}
                <button
                  type="button"
                  onClick={() => reachable && goTo(i as WizardStep)}
                  disabled={!reachable}
                  aria-current={current ? "step" : undefined}
                  className={`flex items-center gap-1 rounded-full border-2 py-0.5 pl-1 pr-2.5 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink ${
                    current
                      ? "border-ink bg-ink text-cream"
                      : reachable
                        ? "border-ink/40 text-navy/80 hover:border-ink hover:bg-butter-200"
                        : "border-ink/15 text-navy/30"
                  }`}
                >
                  <span
                    className={`grid h-4.5 min-h-[18px] w-4.5 min-w-[18px] place-items-center rounded-full text-[10px] tabular-nums ${
                      current ? "bg-cream/20" : reachable ? "bg-ink/10" : "bg-ink/5"
                    }`}
                    aria-hidden
                  >
                    {i < maxStep && !current && !skipped ? <Check size={11} /> : i + 1}
                  </span>
                  {label}
                  {skipped && <span className="normal-case tracking-normal text-navy/30"> (none)</span>}
                </button>
              </li>
            );
          })}
        </ol>

        {step === 0 && (
        <>
        {/* Source image beside the LIVE stitch preview. */}
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <figure className="m-0">
            <figcaption className="mb-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
              Your image
            </figcaption>
            <div className="flex h-28 items-center justify-center rounded border border-navy/10 bg-[repeating-conic-gradient(#eee_0_25%,#fff_0_50%)] bg-[length:16px_16px] p-2 sm:h-40">
              {loadFailed ? (
                // The browser's broken-image glyph explains nothing — name the problem.
                <span className="flex items-center gap-1.5 text-[12px] text-navy/80">
                  <AlertTriangle size={14} className="shrink-0 text-stamp" aria-hidden />
                  Couldn&apos;t read this file
                </span>
              ) : (
                // eslint-disable-next-line jsx-a11y/img-redundant-alt
                previewUrl ? <img src={previewUrl} alt="Image to digitize" className="max-h-full max-w-full object-contain" /> : null
              )}
            </div>
          </figure>
          <figure className="m-0">
            <figcaption className="mb-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
              Traced artwork
            </figcaption>
            <DigitizePreview objects={keptObjects} colorById={colorById} updating={updating} />
          </figure>
        </div>

        {looksLikePhoto && (
          <div className="mb-3 rounded bg-butter-200 px-2 py-1.5 text-[12px] text-navy">
            <p className="flex gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-stamp" aria-hidden />
              <span>
                This looks like a photo. Embroidery is flat color and clean lines — photos
                aren&apos;t supported and won&apos;t digitize well. Clean illustrations, logos and
                outlined artwork give great results.
              </span>
            </p>
          </div>
        )}

        {!isSvg && imageData && mmMap && mmMap.mmPerPx > LOW_RES_MM_PER_PX && (
          <div className="mb-3 rounded bg-butter-200 px-2 py-1.5 text-[12px] text-navy" data-low-res>
            <p className="flex gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-stamp" aria-hidden />
              <span>
                This image is small ({imageData.width}×{imageData.height} px) for a{" "}
                {Math.round(Math.max(imageData.width, imageData.height) * mmMap.mmPerPx)} mm design — curves
                and thin details may come out blocky. A larger original (at least{" "}
                {Math.ceil((Math.max(imageData.width, imageData.height) * mmMap.mmPerPx) / GOOD_MM_PER_PX / 100) * 100} px
                across) stitches smoother.
              </span>
            </p>
          </div>
        )}

        {smallTextRows.length > 0 && (
          <div className="mb-3 rounded bg-butter-200 px-2 py-1.5 text-[12px] text-navy" data-small-text>
            <p className="flex gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-stamp" aria-hidden />
              <span>
                {smallTextRows.length === 1 ? "A line of small text" : `${smallTextRows.length} lines of small text`} (about{" "}
                {Math.max(0.1, Math.round((smallTextRows[0].maxY - smallTextRows[0].minY) * 10) / 10)} mm tall) is too small
                to stitch at this size and was left out. Embroidered lettering reads best at {TEXT_READS_BEST_MM} mm or taller — make the design
                larger, or add the words afterwards with the Text tool at a sewable size.
              </span>
            </p>
          </div>
        )}

        {hardToReadLines.length > 0 && (
          <div className="mb-3 rounded bg-butter-200 px-2 py-1.5 text-[12px] text-navy" data-hard-to-read>
            <p className="flex gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-stamp" aria-hidden />
              <span>
                {hardToReadLines.length === 1 ? "A line of small text" : `${hardToReadLines.length} lines of small text`}{" "}
                (letters about {hardToReadLines[0].toFixed(1)} mm tall) will be hard to read once stitched. Embroidered
                lettering reads best at {TEXT_READS_BEST_MM} mm or taller — make the design larger, or leave the small
                words out.
              </span>
            </p>
          </div>
        )}

        {svgTextCount > 0 && (
          <div className="mb-3 rounded bg-butter-200 px-2 py-1.5 text-[12px] text-navy">
            <p className="flex gap-1.5">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-stamp" aria-hidden />
              <span>
                This SVG has {svgTextCount === 1 ? "a text element" : `${svgTextCount} text elements`} that
                won&apos;t be traced. After adding the artwork, use the studio&apos;s Text tool to set
                the words as crisp lettering.
              </span>
            </p>
          </div>
        )}

        {/* UP-FRONT QUESTIONS — what a digitizer would ask before tracing:
            what it's sewn onto, and what to optimize for. Small, prefilled and
            skippable; the one-click path never waits on them. */}
        <fieldset className="mb-3 rounded-sm border-2 border-ink/15 bg-butter-50 p-3">
          <legend className="px-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
            Your project
          </legend>

          <label className="mb-1 flex items-center justify-between gap-2">
            <span className="text-sm text-navy">Fabric</span>
            <select
              value={fabric ?? "woven"}
              onChange={(e) => setFabric(e.target.value as FabricType)}
              aria-label="Fabric"
              className="appearance-none rounded-sm border-2 border-ink/30 bg-cream px-2 py-1 text-sm text-navy outline-none focus:ring-1 focus:ring-ink/40"
            >
              {(Object.keys(FABRICS) as FabricType[]).map((id) => (
                <option key={id} value={id}>
                  {FABRICS[id].name}
                </option>
              ))}
            </select>
          </label>
          <p className="mb-3 text-[11px] text-navy/80">
            What you&apos;ll stitch onto. Stretchy or textured fabric automatically gets tighter
            rows, more pull compensation and heavier underlay.
          </p>

          <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="text-sm text-navy">What matters most</span>
            <div
              className="inline-flex flex-wrap overflow-hidden rounded-sm border-2 border-ink/30"
              role="group"
              aria-label="What matters most"
            >
              {(
                [
                  ["balanced", "Balanced"],
                  ["lettering", "Crisp lettering"],
                  ["coverage", "Solid coverage"],
                  ["economy", "Fewer stitches"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  onClick={() => setPriority(value)}
                  aria-pressed={priority === value}
                  className={`px-2.5 py-1 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink ${
                    priority === value ? "bg-ink text-cream" : "bg-cream text-navy/80 hover:bg-butter-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <p className="text-[11px] text-navy/80">
            {priority === "lettering"
              ? "Traces fine detail; any words are read for you on the Text step to re-set as clean satin type."
              : priority === "coverage"
                ? "Packs the rows a touch tighter so fills sew fully covered on the first try."
                : priority === "economy"
                  ? "Bolder, simpler trace with lighter fills — fewer colors, thread stops and stitches."
                  : "A good middle ground — the suggested settings below stay as detected."}
          </p>
        </fieldset>

        {/* DIGITIZING METHOD — always visible for rasters, so the choice isn't
            buried in a warning banner. Auto-detection preselects Line art for
            outlined cartoon artwork and Photo never preselects itself. */}
        {!isSvg && (
          <div className="mb-3">
            <div
              className="inline-flex overflow-hidden rounded-sm border-2 border-ink/30"
              role="group"
              aria-label="Digitizing method"
            >
              {([["standard", "Standard trace"], ["lineart", "Line art"], ["fur", "Fur"]] as const).map(
                ([value, label]) => (
                  <button
                    key={value}
                    onClick={() => {
                      setUserSetMethod(true);
                      setMethod(value);
                    }}
                    aria-pressed={method === value}
                    className={`px-3 py-1 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink ${
                      method === value ? "bg-ink text-cream" : "bg-cream text-navy/80 hover:bg-butter-200"
                    }`}
                  >
                    {label}
                  </button>
                ),
              )}
            </div>
            <p className="mt-1 text-[11px] text-navy/80">
              {method === "lineart"
                ? "Outlined cartoon art: every area between the lines fills flat with its own color, and the dark linework sews last on top."
                : method === "fur"
                  ? "Layered fur: shades sew dark to light, each lock fills along its own flow, and neighboring shades tuck under each other — the soft-shaded animal look, no outlines."
                  : "Flattens the image to solid color regions and stitches each one."}
              {method === "lineart" && lineArt?.isLineArt && !userSetMethod && (
                <span className="text-navy/80"> Looks like outlined line art, so we picked this for you.</span>
              )}
              {method === "fur" && furDetect?.isFurArt && !userSetMethod && (
                <span className="text-navy/80"> Looks like soft-shaded fur art, so we picked this for you.</span>
              )}
            </p>

            {/* FILL LOOK — line art only: flat patch color vs the open
                sketch-row texture of the hand-drawn commercial style. */}
            {method === "lineart" && (
              <div className="mt-2">
                <div
                  className="inline-flex overflow-hidden rounded-sm border-2 border-ink/30"
                  role="group"
                  aria-label="Fill look"
                >
                  {([["solid", "Solid"], ["sketch", "Sketch"]] as const).map(([value, label]) => (
                    <button
                      key={value}
                      onClick={() => setLook(value)}
                      aria-pressed={look === value}
                      className={`px-3 py-1 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink ${
                        look === value ? "bg-ink text-cream" : "bg-cream text-navy/80 hover:bg-butter-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[11px] text-navy/80">
                  {look === "sketch"
                    ? "Open pencil-stroke rows, like hand-drawn shading — the fabric shows through. Small details stay solid. The preview shows flat color; Stitch view shows the open rows."
                    : "Flat color like a patch — every area fills fully."}
                </p>
              </div>
            )}

            {/* SHADE OVERLAP — fur only: how far each darker shade tucks under
                the next lighter one (baked into the traced shapes). */}
            {method === "fur" && (
              <div className="mt-2">
                <div
                  className="inline-flex overflow-hidden rounded-sm border-2 border-ink/30"
                  role="group"
                  aria-label="Shade overlap"
                >
                  {([[0.6, "Subtle"], [0.9, "Standard"], [1.2, "Deep"]] as const).map(([value, label]) => (
                    <button
                      key={value}
                      onClick={() => setFurOverlap(value)}
                      aria-pressed={furOverlap === value}
                      className={`px-3 py-1 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink ${
                        furOverlap === value ? "bg-ink text-cream" : "bg-cream text-navy/80 hover:bg-butter-200"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="mt-1 flex items-start gap-2">
                  <OverlapDiagram overlapMm={furOverlap} />
                  <p className="text-[11px] text-navy/80">
                    How far each darker shade tucks under the next — Deep hides seams on loose knits,
                    Subtle keeps thin locks light. The difference is under a millimetre, so it shows in
                    the sew-out, not in the preview above; the close-up shows it 20× enlarged.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {/* BASICS — the few controls most designs need, grouped so the dialog
            reads calm and "ready to apply" at a glance. */}
        {(
        <fieldset className="mb-4 rounded-sm border-2 border-ink/15 bg-butter-50 p-3">
          <legend className="px-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
            Basics
          </legend>

          {/* Colors stepper. */}
          <div className="mb-1 flex items-center justify-between">
            <span className="text-sm text-navy">Colors</span>
            <div className="flex items-center gap-2">
              <StepBtn label="Fewer colors" onClick={() => setColors(numColors - 1)} disabled={numColors <= MIN_COLORS}>
                <Minus size={15} />
              </StepBtn>
              <span className="w-6 text-center text-sm font-semibold tabular-nums text-navy">{numColors}</span>
              <StepBtn label="More colors" onClick={() => setColors(numColors + 1)} disabled={numColors >= MAX_COLORS}>
                <Plus size={15} />
              </StepBtn>
            </div>
          </div>
          {/* The stepper is a BUDGET; the trace can land on fewer threads (the
              background isn't stitched, near-duplicate shades merge). Say what
              the design actually uses so the count never contradicts the list. */}
          {result && result.colors.length !== numColors && (
            <p className="mb-1 text-right text-[11px] font-semibold text-navy/80" data-found-colors={result.colors.length}>
              Uses {result.colors.length} thread {result.colors.length === 1 ? "color" : "colors"}
              {result.colors.length < numColors ? " — this art has no more distinct shades" : ""}
            </p>
          )}
          <p className="mb-3 text-[11px] text-navy/80">
            More colors catch finer detail and thin parts (and add thread changes); fewer keep it bold
            and simple. Logos look best at 3–5; try 6–8 for detailed multi-shade artwork. The preview updates as you change this.
          </p>

          {/* Detail level — steers trace smoothing, simplification, and despeckling. */}
          <div className="mb-1 flex items-center justify-between">
            <span className="text-sm text-navy">Detail</span>
            <div className="inline-flex overflow-hidden rounded-sm border-2 border-ink/30" role="group" aria-label="Detail level">
              {([["smooth", "Smoother"], ["balanced", "Balanced"], ["detailed", "Detailed"]] as const).map(([value, label]) => (
                <button
                  key={value}
                  onClick={() => {
                    setUserSetDetail(true);
                    setDetail(value);
                  }}
                  aria-pressed={detail === value}
                  className={`px-3 py-1 font-label text-[11px] font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink ${
                    detail === value ? "bg-ink text-cream" : "bg-cream text-navy/80 hover:bg-butter-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <p className="mb-3 text-[11px] text-navy/80">
            Smoother keeps it bold and drops tiny stray pieces; Detailed catches fine lines and small
            features (more stitches and thread stops). The preview updates as you change this.
          </p>

          <label className="flex items-center gap-2 text-sm text-navy">
            <input type="checkbox" checked={removeBackground} onChange={(e) => setRemoveBackground(e.target.checked)} className="accent-ink" />
            Remove background
          </label>
          <p className="mb-2 ml-6 text-[11px] text-navy/80">
            Turns the flat backdrop transparent so only the subject is stitched.
          </p>

        </fieldset>
        )}
        </>
        )}

        {/* Steps past the first keep the live preview in view — it's the anchor
            every choice reflects into. */}
        {step > 0 && (
          <figure className="m-0 mb-3">
            <figcaption className="mb-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
              Traced artwork
            </figcaption>
            <DigitizePreview objects={keptObjects} colorById={colorById} updating={updating} />
          </figure>
        )}

        {/* Text-retype assist — type what small/stylized/rotated text says and it's
            re-set in crisp satin, the professional move OCR can't do. */}
        {step === 2 && textClusters.length > 0 && (
          <fieldset className="mb-4 min-w-0 rounded-sm border-2 border-ink/15 bg-butter-50 p-3">
            <p className="mb-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
              {ocrStatus === "read"
                ? "Text found — check the words for crisp lettering"
                : "Text found — type what it says for crisp lettering"}
            </p>
            <p className="mb-2 text-[11px] text-navy/80" aria-live="polite">
              {ocrStatus === "reading" ? (
                <>Reading the {textClusters.length === 1 ? "text" : `${textClusters.length} text areas`}…</>
              ) : ocrStatus === "read" ? (
                <>
                  We read the words for you so they sew as crisp lettering — check the spelling
                  against each preview. Clear a box to keep the traced shape instead.
                </>
              ) : (
                <>
                  We spotted {textClusters.length === 1 ? "a text area" : `${textClusters.length} text areas`}.{" "}
                  {ocrStatus === "unavailable" &&
                    "We couldn't load the automatic reader (it needs the internet), so this one's yours. "}
                  Type the exact words so each sews sharp instead of tracing rough pixels. Leave a box
                  blank to keep the plain trace.
                </>
              )}
            </p>
            {/* Two ways to make text crisp: re-set it in our clean font, or keep
                the artwork's own letterforms and lay clean satin down them. */}
            <div className="mb-2 flex rounded-sm border border-ink/15 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setTextKeepShapes(false)}
                className={`flex-1 rounded-[2px] px-2 py-1 font-label uppercase tracking-wide ${!textKeepShapes ? "bg-ink text-cream" : "text-navy/80"}`}
              >
                Clean font
              </button>
              <button
                type="button"
                onClick={() => setTextKeepShapes(true)}
                className={`flex-1 rounded-[2px] px-2 py-1 font-label uppercase tracking-wide ${textKeepShapes ? "bg-ink text-cream" : "text-navy/80"}`}
              >
                Keep original letters
              </button>
            </div>
            <p className="mb-2 text-[11px] text-navy/80">
              {textKeepShapes
                ? "Keeps the logo's exact letterforms and lays clean satin down each stroke — the original type, sewn crisply."
                : "Re-sets the words in a clean satin font. Sharpest, but swaps the original typeface for ours."}
            </p>
            <div className="flex flex-col gap-1.5">
              {textClusters.map((cl, i) => (
                <label key={cl.id} className="flex items-center gap-2 text-sm text-navy">
                  <span
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ink/15 text-[10px] font-semibold text-navy"
                    title={`~${cl.heightMm.toFixed(0)}mm tall${Math.abs(cl.angleDeg) > 20 ? ", angled" : ""}`}
                  >
                    {i + 1}
                  </span>
                  {/* A crop of the ACTUAL text this box refers to — on a phone
                      the preview is small or scrolled away, and "Text area 2
                      (4mm)" says nothing about WHICH words it means. */}
                  <ClusterThumb cluster={cl} src={srcCanvas} map={mmMap} />
                  <input
                    type="text"
                    value={textAssign[cl.id] ?? ""}
                    onChange={(e) => {
                      userTypedIds.current.add(cl.id);
                      setAutoReadIds((prev) => {
                        if (!prev.has(cl.id)) return prev;
                        const next = new Set(prev);
                        next.delete(cl.id);
                        return next;
                      });
                      placeWord(wordsRef.current, cl, e.target.value, true);
                      setTextAssign((prev) => ({ ...prev, [cl.id]: e.target.value }));
                    }}
                    aria-label={`Text area ${i + 1}${autoReadIds.has(cl.id) ? " (read automatically — check the spelling)" : ""}`}
                    placeholder={`Text area ${i + 1} (${cl.heightMm.toFixed(0)}mm${Math.abs(cl.angleDeg) > 20 ? ", angled" : ""})`}
                    className="min-w-0 flex-1 rounded-sm border border-ink/20 bg-white px-2 py-1 text-sm text-navy placeholder:text-navy/35"
                  />
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {/* Color list — tap to keep or skip; the preview updates instantly. */}
        {step === 1 && result && result.colors.length > 0 && (
          <div className="mb-4 rounded-sm border-2 border-ink/15 bg-butter-50 p-3">
            <p className="mb-1.5 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80">
              Colors found — recolor or rename a shade, or skip a stray one
            </p>
            <div className="flex flex-col gap-1">
              {result.colors.map((c) => {
                const kept = keptIds.has(c.id);
                const regions = result.objects.filter((o) => o.colorId === c.id).length;
                const rgbStr = `rgb(${c.rgb.join(",")})`;
                return (
                  <div
                    key={c.id}
                    className={`flex flex-wrap items-center gap-x-2 gap-y-1 rounded-sm border-2 px-2 py-1.5 text-sm transition ${
                      kept ? "border-ink bg-butter-200 text-navy" : "border-ink/20 bg-cream text-navy/80"
                    }`}
                  >
                    {/* recolor: native picker styled as the swatch */}
                    <input
                      type="color"
                      value={rgbToHex(c.rgb)}
                      onChange={(e) => recolor(c.id, hexToRgb(e.target.value))}
                      aria-label={`Recolor ${c.name ?? rgbStr}`}
                      title="Change this color"
                      className={`h-5 w-5 shrink-0 cursor-pointer rounded-sm border border-navy/30 bg-transparent p-0 ${kept ? "" : "opacity-40"}`}
                    />
                    {/* rename: commit on Enter / blur */}
                    <input
                      type="text"
                      defaultValue={c.name ?? ""}
                      placeholder={rgbStr}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      }}
                      onBlur={(e) => rename(c.id, e.target.value)}
                      aria-label={`Rename ${c.name ?? rgbStr}`}
                      className="min-w-0 flex-1 basis-24 truncate rounded-sm bg-transparent px-1 py-0.5 outline-none focus:bg-cream focus:ring-1 focus:ring-ink/40"
                    />
                    <span className="tabular-nums text-[11px] text-navy/80">
                      {regions} region{regions === 1 ? "" : "s"}
                    </span>
                    {/* per-color stitch style (advanced): auto / satin / outline */}
                    {advanced && (
                      <select
                        value={styleById[c.id] ?? "auto"}
                        onChange={(e) => setStyle(c.id, e.target.value as StitchStyle)}
                        aria-label={`Stitch style for ${c.name ?? rgbStr}`}
                        className="shrink-0 appearance-none rounded-sm border border-ink/30 bg-cream px-1.5 py-0.5 text-[11px] text-navy outline-none focus:ring-1 focus:ring-ink/40"
                      >
                        {STITCH_STYLE_OPTIONS.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      onClick={() => toggleColor(c.id)}
                      aria-pressed={kept}
                      aria-label={`${c.name ?? rgbStr} — tap to ${kept ? "skip" : "keep"}`}
                      className="flex shrink-0 items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                    >
                      {kept ? (
                        <Eye size={15} className="text-navy/80" aria-hidden />
                      ) : (
                        <EyeOff size={15} className="text-navy/80" aria-hidden />
                      )}
                      <span className="w-8 font-label text-[10px] font-semibold uppercase tracking-wide">
                        {kept ? "Keep" : "Skip"}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Suspected page-background regions: the tracer can't tell a wanted
                rim from the page showing through, so it never decides silently —
                each suspect is a visible keep/skip here, default skipped. */}
            {result.objects.filter((o) => o.suspectedBackground).map((o) => {
              const excluded = excludedIds.has(o.id);
              return (
                <div
                  key={o.id}
                  className={`mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-sm border-2 px-2 py-1.5 text-sm transition ${
                    excluded ? "border-ink/25 bg-cream text-navy/80" : "border-ink bg-butter-200 text-navy"
                  }`}
                >
                  <AlertTriangle size={15} className="shrink-0 text-stamp" aria-hidden />
                  <span className="min-w-0 flex-1 basis-40 font-body text-[13px] leading-snug">
                    &ldquo;{o.name}&rdquo; looks like the page showing through, not artwork — {excluded ? "skipped" : "kept"}.
                    {excluded ? " If it's part of your design (say, a white area on dark fabric), keep it." : ""}
                  </span>
                  <button
                    onClick={() =>
                      setExcludedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(o.id)) next.delete(o.id);
                        else next.add(o.id);
                        return next;
                      })
                    }
                    aria-pressed={!excluded}
                    aria-label={`${o.name} — tap to ${excluded ? "keep" : "skip"}`}
                    className="flex shrink-0 items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                  >
                    {excluded ? (
                      <EyeOff size={15} className="text-navy/80" aria-hidden />
                    ) : (
                      <Eye size={15} className="text-navy/80" aria-hidden />
                    )}
                    <span className="w-8 font-label text-[10px] font-semibold uppercase tracking-wide">
                      {excluded ? "Skip" : "Keep"}
                    </span>
                  </button>
                </div>
              );
            })}

            {/* Power tools — per-color stitch style (above) plus palette merge/match
                — stay tucked behind this toggle so the list reads calm by default. */}
            <button
              onClick={() => setAdvanced((v) => !v)}
              aria-expanded={advanced}
              className="mt-2 flex items-center gap-1 rounded-sm font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80 transition hover:text-navy focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              <ChevronDown size={13} className={`transition-transform ${advanced ? "rotate-180" : ""}`} aria-hidden />
              Advanced options
            </button>

            {advanced && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {result.colors.length > 1 && (
                  <button
                    onClick={mergeSimilar}
                    className="rounded-sm border-2 border-ink/40 px-2.5 py-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80 transition hover:border-ink hover:bg-butter-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                  >
                    Merge similar shades
                  </button>
                )}
                <button
                  onClick={matchToThreads}
                  className="rounded-sm border-2 border-ink/40 px-2.5 py-1 font-label text-[10px] font-semibold uppercase tracking-wide text-navy/80 transition hover:border-ink hover:bg-butter-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                >
                  Match to thread colors
                </button>
              </div>
            )}
          </div>
        )}

        {step === lastStep && (
          <p className="mb-3 text-[12px] text-navy/80">
            This adds EDITABLE ARTWORK — reshape, recolor or delete any piece in the studio,
            then use Clean up and Stitch view when you&apos;re ready to make stitches.
            {hasExistingWork && " It replaces your current design (undo with ⌘/Ctrl+Z)."}
          </p>
        )}

        {error && (
          <p role="alert" className="mb-3 text-[12px] text-stamp">
            {error}
          </p>
        )}

        {/* Always in view: on a phone Next sat a screen below the fold. */}
        <div className="sticky -bottom-3 z-10 -mx-3 -mb-3 flex items-center justify-between gap-2 border-t-2 border-ink/15 bg-cream px-3 py-2 sm:-bottom-5 sm:-mx-5 sm:-mb-5 sm:px-5 sm:py-3">
          <button
            onClick={onClose}
            className="min-h-11 rounded-sm border-2 border-ink px-4 py-2 font-label text-xs font-semibold uppercase tracking-wide text-ink hover:bg-butter-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
          >
            Cancel
          </button>
          <div className="flex gap-2">
            {step > 0 && (
              <button
                onClick={goBack}
                className="min-h-11 rounded-sm border-2 border-ink px-4 py-2 font-label text-xs font-semibold uppercase tracking-wide text-ink hover:bg-butter-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
              >
                Back
              </button>
            )}
            {step < lastStep ? (
              <button
                onClick={goNext}
                disabled={!result || updating || settling}
                className="min-h-11 rounded-sm border-2 border-ink bg-ink px-4 py-2 font-label text-xs font-semibold uppercase tracking-wide text-cream shadow-press-sm transition-transform hover:bg-ink-deep active:translate-y-[2px] active:shadow-none disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
              >
                Next
              </button>
            ) : (
              <button
                onClick={requestApply}
                disabled={keptObjects.length === 0 || updating || applying || settling}
                aria-busy={applying}
                className="min-h-11 rounded-sm border-2 border-ink bg-ink px-4 py-2 font-label text-xs font-semibold uppercase tracking-wide text-cream shadow-press-sm transition-transform hover:bg-ink-deep active:translate-y-[2px] active:shadow-none disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
              >
                {applying ? "Adding…" : "Add artwork"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A square stepper button (icon) for the color count. */
function StepBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className="grid h-7 w-7 place-items-center rounded-sm border-2 border-ink text-ink hover:bg-butter-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink disabled:opacity-30 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

/** A live FLAT preview of the kept artwork — the vector shapes exactly as they
 *  will land in the studio for editing (this wizard's product is ARTWORK; the
 *  stitch look belongs to the studio's Stitch view). Drawing flat polygons
 *  instead of running the whole engine per keystroke also makes every toggle
 *  instant, on phones too. A veil dims it while a fresh trace is in flight. */
/** Fur shade overlap, magnified: a darker shade band tucking under the next
 *  lighter one by `overlapMm`, drawn 20× life size so Subtle / Standard / Deep
 *  differ visibly (at preview scale the difference is a third of a pixel). */
function OverlapDiagram({ overlapMm }: { overlapMm: number }) {
  const PX_PER_MM = 20;
  const ov = overlapMm * PX_PER_MM;
  const band = 30;
  return (
    <svg
      width={band * 2 + 8}
      height={30}
      viewBox={`0 0 ${band * 2 + 8} 30`}
      role="img"
      aria-label={`Shade overlap ${overlapMm} mm, shown 20 times enlarged`}
      data-overlap-px={ov}
      className="shrink-0 rounded-sm border border-ink/20 bg-white"
    >
      {/* darker shade (sewn first) runs on under the lighter one */}
      <rect x={4} y={6} width={band + ov / 2} height={18} fill="#7a4a2a" />
      <rect x={4 + band - ov / 2} y={6} width={band + ov / 2} height={18} fill="#d9a066" fillOpacity={0.85} />
      <line x1={4 + band - ov / 2} x2={4 + band + ov / 2} y1={27} y2={27} stroke="#173A7A" strokeWidth={1.5} />
    </svg>
  );
}

/** Row spacing (mm) the preview hatches an open fill with — a little wider
 *  than the real rows so the open look reads at thumbnail size. */
const PREVIEW_OPEN_ROW_MM = 1.6;
const isOpenFill = (o: EmbObject) => o.params.fillStyle === "sketch" || o.params.fillStyle === "crosshatch";

function DigitizePreview({
  objects,
  colorById,
  updating,
}: {
  objects: EmbObject[];
  colorById: Map<string, ThreadColor>;
  updating: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const box = useMemo(() => {
    const b = pathsBounds(objects.flatMap((o) => o.paths));
    if (!b) return null as null | { minX: number; minY: number; w: number; h: number };
    const pad = 2;
    return { minX: b.minX - pad, minY: b.minY - pad, w: b.maxX - b.minX + pad * 2, h: b.maxY - b.minY + pad * 2 };
  }, [objects]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap || !box) return;
    const draw = () => {
      // getContext returns null with no 2d support, and jsdom throws outright — in
      // either case there's nothing to paint (the kept-object count is still exposed
      // via the data attribute for tests).
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas.getContext("2d");
      } catch {
        return;
      }
      if (!ctx) return;
      const cssW = wrap.clientWidth || 1;
      const cssH = wrap.clientHeight || 1;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      const scale = Math.min(cssW / box.w, cssH / box.h);
      const offX = (cssW - box.w * scale) / 2;
      const offY = (cssH - box.h * scale) / 2;
      const px = (x: number) => offX + (x - box.minX) * scale;
      const py = (y: number) => offY + (y - box.minY) * scale;
      // Flat artwork: each object's rings as ONE even-odd path (holes cut),
      // in project order so later pieces (the ink) sit on top exactly as the
      // studio will layer them. Running-type pieces stroke their centerline.
      for (const o of objects) {
        const c = colorById.get(o.colorId);
        const fillStyle = c ? `rgb(${c.rgb.join(",")})` : "#333";
        if (o.type === "running") {
          ctx.strokeStyle = fillStyle;
          ctx.lineWidth = Math.max(1, scale * 0.5);
          ctx.lineJoin = "round";
          ctx.lineCap = "round";
          for (const ring of o.paths) {
            if (ring.length < 2) continue;
            ctx.beginPath();
            ctx.moveTo(px(ring[0].x), py(ring[0].y));
            for (let i = 1; i < ring.length; i++) ctx.lineTo(px(ring[i].x), py(ring[i].y));
            ctx.stroke();
          }
          continue;
        }
        if (o.type === "satin" && o.paths.length >= 2) {
          // A satin column's paths are its two OPEN rails; even-odd closing
          // each rail separately renders an invisible sliver (an SVG logo's
          // stroked pole vanished from the preview). Paint the band between
          // the rails instead — one rail forward, the other back.
          const [left, right] = o.paths;
          if (left.length >= 2 && right.length >= 2) {
            ctx.beginPath();
            ctx.moveTo(px(left[0].x), py(left[0].y));
            for (let i = 1; i < left.length; i++) ctx.lineTo(px(left[i].x), py(left[i].y));
            for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(px(right[i].x), py(right[i].y));
            ctx.closePath();
            ctx.fillStyle = fillStyle;
            ctx.fill();
            continue;
          }
        }
        ctx.beginPath();
        for (const ring of o.paths) {
          if (ring.length < 3) continue;
          ctx.moveTo(px(ring[0].x), py(ring[0].y));
          for (let i = 1; i < ring.length; i++) ctx.lineTo(px(ring[i].x), py(ring[i].y));
          ctx.closePath();
        }
        if (isOpenFill(o)) {
          // OPEN fills (sketch, crosshatch) sew as spaced rows with fabric
          // showing between them — paint them as hatching, or the Sketch look
          // previews pixel-identical to Solid.
          const b = pathsBounds(o.paths);
          if (!b) continue;
          ctx.save();
          ctx.clip("evenodd");
          ctx.strokeStyle = fillStyle;
          ctx.lineWidth = Math.max(0.75, scale * 0.3);
          const gap = Math.max(3, scale * PREVIEW_OPEN_ROW_MM);
          const x0 = px(b.minX), y0 = py(b.minY), x1 = px(b.maxX), y1 = py(b.maxY);
          const span = x1 - x0 + (y1 - y0);
          const dirs = o.params.fillStyle === "crosshatch" ? [1, -1] : [1];
          ctx.beginPath();
          for (const d of dirs)
            for (let t = 0; t <= span; t += gap) {
              // 45° rows across the region's box (mirrored for the cross pass)
              const ax = d > 0 ? x0 + t : x1 - t;
              ctx.moveTo(ax, y0);
              ctx.lineTo(ax - d * (y1 - y0), y1);
            }
          ctx.stroke();
          ctx.restore();
          continue;
        }
        ctx.fillStyle = fillStyle;
        ctx.fill("evenodd");
        // A LIGHT thread (white lettering on a dark patch's removed
        // background) is invisible on the white preview — a white star and
        // "NORTH" previewed as an empty box. Edge it faintly so it reads.
        if (c && isLightThread(c.rgb)) {
          ctx.strokeStyle = "rgba(23,58,122,0.45)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [objects, box, colorById]);

  return (
    <div
      ref={wrapRef}
      data-preview
      data-preview-objects={objects.length}
      data-preview-open-fills={objects.filter(isOpenFill).length}
      className="relative flex h-28 items-center justify-center overflow-hidden rounded border border-navy/10 bg-white sm:h-40"
    >
      {box ? (
        <canvas ref={canvasRef} className="h-full w-full" />
      ) : (
        !updating && <span className="text-[12px] text-navy/80">Nothing to preview</span>
      )}
      {updating && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-white/70" aria-live="polite">
          <span className="font-mono text-[11px] text-ink">Updating…</span>
          <div className="h-[3px] w-24 overflow-hidden rounded-full bg-ink/10">
            <div className="anim-indeterminate h-full w-1/3 rounded-full bg-stamp" />
          </div>
        </div>
      )}
    </div>
  );
}


/** Thumbnail of one detected text cluster, cropped from the source image via
 *  the same mm mapping the trace used. Rotated clusters show their upright
 *  bounding box — still instantly recognizable. */
/** Recognition below this tesseract confidence (0–100) is not trusted enough
 *  to pre-fill a box — the user types it instead (wrong text sewn crisply is
 *  worse than rough text). */
const OCR_MIN_CONFIDENCE = 60;
/** Glyph height (px) the levelled crop is scaled to — tesseract reads best with
 *  capitals roughly 30–50px tall. */
const OCR_LINE_HEIGHT_PX = 56;

/** Crop one detected text area out of the source image, rotated level and
 *  scaled to a recognizer-friendly height, then normalized to black-on-white
 *  (see prepareLineForOcr). Null when the area is degenerate or canvas fails. */
function cropClusterForOcr(
  src: HTMLCanvasElement,
  map: { mmPerPx: number; offsetX: number; offsetY: number },
  cl: DetectedTextCluster,
): HTMLCanvasElement | null {
  const padMm = Math.max(0.6, cl.heightMm * 0.35);
  const srcH = (cl.heightMm + 2 * padMm) / map.mmPerPx;
  const srcW = (cl.lengthMm + 2 * padMm) / map.mmPerPx;
  if (!(srcH > 2 && srcW > 2)) return null;
  if (cl.arc) {
    // ARCHED text: unroll the band into a level strip first — the recognizer
    // reads straight lines only.
    try {
      const sg = src.getContext("2d");
      if (!sg) return null;
      const strip = unrollArcBand(
        sg.getImageData(0, 0, src.width, src.height),
        map,
        { heightMm: cl.heightMm, lengthMm: Math.min(cl.lengthMm, 2400 / (OCR_LINE_HEIGHT_PX / cl.heightMm)), arc: cl.arc },
        OCR_LINE_HEIGHT_PX / cl.heightMm,
        padMm,
      );
      return preparedCanvas(prepareLineForOcr(strip));
    } catch {
      return null;
    }
  }
  const scale = OCR_LINE_HEIGHT_PX / (cl.heightMm / map.mmPerPx);
  const W = Math.min(2400, Math.round(srcW * scale));
  const H = Math.round(srcH * scale);
  try {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d");
    if (!g) return null;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, W, H);
    g.imageSmoothingQuality = "high";
    g.translate(W / 2, H / 2);
    g.scale(scale, scale);
    g.rotate((-cl.angleDeg * Math.PI) / 180);
    g.translate(-(cl.cx - map.offsetX) / map.mmPerPx, -(cl.cy - map.offsetY) / map.mmPerPx);
    g.drawImage(src, 0, 0);
    return preparedCanvas(prepareLineForOcr(g.getImageData(0, 0, W, H)));
  } catch {
    return null;
  }
}

/** A prepared OCR line as a canvas, or null when it holds too little or too
 *  much ink to be a line of text. */
function preparedCanvas(prepped: ReturnType<typeof prepareLineForOcr>): HTMLCanvasElement | null {
  if (prepped.inkFraction < 0.02 || prepped.inkFraction > 0.7) return null;
  const out = document.createElement("canvas");
  out.width = prepped.image.width;
  out.height = prepped.image.height;
  out.getContext("2d")?.putImageData(
    new ImageData(prepped.image.data as Uint8ClampedArray<ArrayBuffer>, prepped.image.width, prepped.image.height),
    0,
    0,
  );
  return out;
}

function ClusterThumb({
  cluster,
  src,
  map,
}: {
  cluster: DetectedTextCluster;
  src: HTMLCanvasElement | null;
  map: { mmPerPx: number; offsetX: number; offsetY: number } | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !src || !map) return;
    const xs = cluster.quad.map((p) => p.x);
    const ys = cluster.quad.map((p) => p.y);
    const padMm = 0.8;
    const sx = (Math.min(...xs) - padMm - map.offsetX) / map.mmPerPx;
    const sy = (Math.min(...ys) - padMm - map.offsetY) / map.mmPerPx;
    const sw = (Math.max(...xs) - Math.min(...xs) + 2 * padMm) / map.mmPerPx;
    const sh = (Math.max(...ys) - Math.min(...ys) + 2 * padMm) / map.mmPerPx;
    if (sw <= 0 || sh <= 0) return;
    const H = 26;
    const W = Math.max(30, Math.min(110, Math.round((sw / sh) * H)));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      return;
    }
    if (!ctx) return;
    ctx.imageSmoothingQuality = "high";
    if (cluster.arc) {
      // ARCHED text: show the band unrolled into a straight line — the same
      // strip the reader sees — so the spelling check isn't against a curve
      // with half the badge's circle in the corner.
      try {
        const sg = src.getContext("2d");
        if (sg) {
          const pxPerMm = (H * dpr) / (cluster.heightMm * 1.4);
          const strip = unrollArcBand(
            sg.getImageData(0, 0, src.width, src.height),
            map,
            { heightMm: cluster.heightMm, lengthMm: cluster.lengthMm, arc: cluster.arc },
            pxPerMm,
            cluster.heightMm * 0.2,
          );
          const sw2 = Math.min(110, Math.round(strip.width / dpr));
          canvas.width = Math.round(sw2 * dpr);
          canvas.style.width = `${sw2}px`;
          const tmp = document.createElement("canvas");
          tmp.width = strip.width;
          tmp.height = strip.height;
          tmp.getContext("2d")?.putImageData(new ImageData(strip.data as Uint8ClampedArray<ArrayBuffer>, strip.width, strip.height), 0, 0);
          ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
          return;
        }
      } catch {
        // fall through to the plain crop
      }
    }
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, W * dpr, H * dpr);
  }, [cluster, src, map]);
  if (!src || !map) return null;
  return (
    <canvas
      ref={ref}
      aria-hidden
      className="shrink-0 rounded-[2px] border border-ink/20 bg-white"
    />
  );
}
