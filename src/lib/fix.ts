import type { EmbObject, Path, Project } from "../types/project";
import { classifyRegion, isBroadlyThick, isSmallRoundFill } from "./engine/classify";

import { splitFillRegions } from "./engine/fill";
import { contourFill } from "./engine/contour";
import { sparseShare } from "./engine/sparse";
import { knockdown, seamTrap } from "./boolean";
import { STACK_MAX_FEATURE_MM2 } from "./trace/stack";
import { polygonArea, polygonPerimeter } from "./trace/classify";
import { pathsBounds, pointInRing } from "./geometry";

/**
 * "Fix stitches": a smart auto-cleanup pass over a design. It walks an explicit
 * rule tree per object and corrects the settings most likely to cause a bad sew,
 * then groups objects by color to cut thread changes. Pure — returns a new
 * project; the engine's own safeguards (lock stitches, min-stitch filtering,
 * jumps between regions) handle the rest at generation time.
 *
 * Rules:
 *  - running: stitch length clamped to a safe 1–4 mm.
 *  - satin:   density clamped to 0.3–0.5 mm, pull comp 0–0.6 mm, underlay on.
 *  - fill:    density clamped to 0.35–0.5 mm, underlay on, and a SMART stitch
 *             type — text and narrow strokes become satin columns (smooth +
 *             shiny lettering), broad areas stay tatami.
 *  - project: objects grouped by color (stable) so the machine trims less, and
 *             within a color, fills sew first with satin/running details layered
 *             on top (background → foreground), like a hand-digitized design.
 */
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Above this object count the design isn't clean art — it's a photo/noisy
 *  trace. The O(n²) knockdown seam pass is skipped so it stays responsive.
 *  Real designs are well under this; only pathological input reaches it. */
const KNOCKDOWN_MAX_OBJECTS = 250;

/** Layer order within a color: broad fills go down first, then satin columns,
 *  then running lines/outlines on top — so details aren't buried by a fill. */
const LAYER_RANK: Record<EmbObject["type"], number> = { fill: 0, satin: 1, running: 2 };

/** Width (mm) below which a fill reads as a stroke and should be satin. */
export const SATIN_WIDTH_THRESHOLD = 3.5;

/** A small detail needs no underlay — the foundation just adds bulk under a
 *  feature too small to benefit. Suppress it when the shape's smaller bbox
 *  dimension or its bbox area falls below these (pros skip underlay on tiny bits). */
const UNDERLAY_MIN_DIM_MM = 2.5;
const UNDERLAY_MIN_AREA_MM2 = 12;

/** A genuine sub-millimetre speck: a fill tiny in BOTH min-dimension AND area —
 *  trace noise, not a feature. Dropped so it doesn't sew as a lump (the area-only
 *  despeckle in trace can miss a thin sliver). Thresholds are deliberately tight so
 *  a real small mark (e.g. a 3.4 mm-long, 0.5 mm-tall detail) survives. */
const SPECK_MIN_DIM_MM = 0.5;
const SPECK_MIN_AREA_MM2 = 1.2;

/** True when an object is small enough that underlay is just needless bulk. */
function isSmallElement(paths: EmbObject["paths"]): boolean {
  const b = pathsBounds(paths);
  if (!b) return true;
  const w = b.maxX - b.minX;
  const h = b.maxY - b.minY;
  return Math.min(w, h) < UNDERLAY_MIN_DIM_MM || w * h < UNDERLAY_MIN_AREA_MM2;
}

/** Even-odd point-in-ring (local helper for the hole test). */
function pointInRingFix(p: { x: number; y: number }, ring: Path): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** True when a fill is a genuine sub-mm speck that should be dropped. */
function isSpeck(o: EmbObject): boolean {
  if (o.type !== "fill" || o.paths.length === 0) return false;
  const b = pathsBounds(o.paths);
  if (!b) return true;
  const minDim = Math.min(b.maxX - b.minX, b.maxY - b.minY);
  const outer = o.paths.reduce((a, r) => (Math.abs(polygonArea(r)) > Math.abs(polygonArea(a)) ? r : a));
  return minDim < SPECK_MIN_DIM_MM && Math.abs(polygonArea(outer)) < SPECK_MIN_AREA_MM2;
}

/** Mean stroke width (mm) of the region a ring encloses: 2·area / perimeter.
 *  A long thin crescent of any length has a tiny value; a real shape doesn't. */
function ringMeanWidthMm(r: Path): number {
  const p = polygonPerimeter(r);
  return p > 0 ? (2 * Math.abs(polygonArea(r))) / p : 0;
}

/** Below this mean width a ring is thinner than the THREAD — it can never sew as
 *  coverage, only as a ridge of pile-ups. Trace fringe (an anti-alias crescent, a
 *  0.3 mm worm along a colour boundary) lands here; no drawable satin column or
 *  fill is this thin, so nothing legitimate is lost. */
const SLIVER_MEAN_W_MM = 0.5;

/** A ring whose bounding box is at most 3:1 — compact, not a sliver. */
function isCompactRing(r: Path): boolean {
  const b = pathsBounds([r]);
  if (!b) return false;
  const w = b.maxX - b.minX, h = b.maxY - b.minY;
  return Math.min(w, h) > 0 && Math.max(w, h) <= 3 * Math.min(w, h);
}

/** Strip sub-thread sliver rings out of a fill. Returns null when nothing real
 *  remains (the whole object was trace fringe). Speck-drop handles tiny blobs;
 *  this handles LONG-but-thin junk the area test can't see. */
function dropSliverRings(o: EmbObject): EmbObject | null {
  // Line-art networks legitimately carry sub-0.5mm rings: a detached hairline
  // stroke (an eyebrow, a shoe crease) has ring mean width = its stroke width,
  // and the engine's medial renderer bean-retraces exactly those by design —
  // stripping them here would delete drawn detail from a live-paint trace.
  if (o.params.lineArt) return o;
  // Lettering is authored geometry, never trace fringe: at 3mm a typed word's
  // strokes measure 0.35–0.5mm, and this filter deleted whole letters (a re-set
  // "BAKEHOUSE" sewed as "BA…O", "PORTLAND" as "POST AND") while Check still
  // reported ready. The lettering engine floors thin strokes itself.
  if (o.text || (o.satinCenterlines && o.satinCenterlines.length > 0)) return o;
  if (o.type !== "fill" || o.paths.length === 0) return o;
  // Only ELONGATED rings can be slivers: a compact one (an owl's 1.4mm ear
  // dot, traced as a small square, measured 0.4999mm mean width) is a drawn
  // detail — tiny blobs are isSpeck's call, not this filter's.
  const real = o.paths.filter((r) => ringMeanWidthMm(r) >= SLIVER_MEAN_W_MM || isCompactRing(r));
  if (real.length === o.paths.length) return o;
  if (real.length === 0) return null;
  return { ...o, paths: real };
}

/** Fraction of `b`'s INK that a later-sewn fill `f` would stitch over, by
 *  sampling `b`'s even-odd region on a grid. It must be the BODY that counts,
 *  not the outline: a field whose edge tucks 0.5 mm under a border ring, or a
 *  stripe whose rim underlaps its knockout hole, has ~all of its outline
 *  vertices inside `f` while its ink is barely covered — outline sampling
 *  flagged exactly that correct underlap architecture as "buried". Points in
 *  `f`'s holes count as outside (a detail in a ring's window is not covered).
 *  Degenerate `b` (thinner than the grid — a hairline detail) falls back to
 *  outline vertices, where burial genuinely is an outline question. */
export function coveredFraction(b: EmbObject, f: EmbObject): number {
  if (f.type !== "fill" || f.paths.length === 0) return 0;
  const bb = pathsBounds(b.paths);
  if (!bb) return 0;
  const stepX = Math.max(1.0, (bb.maxX - bb.minX) / 24);
  const stepY = Math.max(1.0, (bb.maxY - bb.minY) / 24);
  let inside = 0;
  let total = 0;
  for (let y = bb.minY + stepY / 2; y < bb.maxY; y += stepY) {
    for (let x = bb.minX + stepX / 2; x < bb.maxX; x += stepX) {
      const p = { x, y };
      let pb = 0;
      for (const r of b.paths) if (pointInRing(p, r)) pb++;
      if (pb % 2 === 0) continue; // not b's ink
      total++;
      let pf = 0;
      for (const fr of f.paths) if (pointInRing(p, fr)) pf++;
      if (pf % 2 === 1) inside++;
    }
  }
  if (total >= 8) return inside / total;
  // Too thin for the grid: judge by the outline itself.
  let vin = 0;
  let vtotal = 0;
  for (const ring of b.paths) {
    for (const p of ring) {
      vtotal++;
      let parity = 0;
      for (const fr of f.paths) if (pointInRing(p, fr)) parity++;
      if (parity % 2 === 1) vin++;
    }
  }
  return vtotal > 0 ? vin / vtotal : 0;
}

/** An object this covered by a LATER fill is effectively sewn over — buried. */
const BURY_COVERAGE = 0.6;

/**
 * Details the machine would BURY: each pair is an object at index `buried` that
 * sews BEFORE the broad fill at index `cover` even though that fill stitches
 * right over it (≥ {@link BURY_COVERAGE} of its outline inside the fill). The
 * canvas z-order hides this — thread doesn't: whatever sews last wins. Only a
 * clearly SMALLER object counts (under half the fill's area), which both matches
 * "detail on a field" and keeps the relation acyclic. Shared by the validator
 * (to warn) and the cleanup (to reorder).
 */
export function buriedPairs(objects: EmbObject[]): { buried: number; cover: number }[] {
  if (objects.length > KNOCKDOWN_MAX_OBJECTS) return [];
  const gross = objects.map((o) => o.paths.reduce((s, r) => s + Math.abs(polygonArea(r)), 0));
  const out: { buried: number; cover: number }[] = [];
  for (let j = 0; j < objects.length; j++) {
    const f = objects[j];
    if (f.type !== "fill" || f.visible === false) continue;
    for (let i = 0; i < j; i++) {
      const b = objects[i];
      if (b.visible === false || b.paths.length === 0) continue;
      if (gross[i] >= gross[j] * 0.5) continue; // only a detail under a broader fill
      if (coveredFraction(b, f) >= BURY_COVERAGE) out.push({ buried: i, cover: j });
    }
  }
  return out;
}

/**
 * Pieces the colour grouping would slide UNDER something they were drawn on top
 * of. {@link buriedPairs} judges an object by its total area, so a gear's six
 * small bolt holes vanished under the gear when they shared an object with one
 * big uncovered piece. Here every separate piece counts.
 */
function newlyCoveredPieces(objects: EmbObject[], drawn: EmbObject[]): { buried: number; cover: number }[] {
  if (objects.length > KNOCKDOWN_MAX_OBJECTS) return [];
  const drawnAt = new Map(drawn.map((o, i) => [o.id, i]));
  const out: { buried: number; cover: number }[] = [];
  objects.forEach((f, cover) => {
    if (f.type !== "fill" || f.visible === false) return;
    for (let buried = 0; buried < cover; buried++) {
      const b = objects[buried];
      if (b.visible === false || drawnAt.get(b.id)! < drawnAt.get(f.id)!) continue;
      const pieces = b.type === "fill" ? splitFillRegions(b.paths) : b.paths.map((r) => [r]);
      if (pieces.some((paths) => coveredFraction({ ...b, paths }, f) >= BURY_COVERAGE)) out.push({ buried, cover });
    }
  });
  return out;
}

/**
 * Re-schedule so no detail sews before a fill that covers it. Colour grouping
 * alone can create burial: an early background object of some colour drags that
 * colour's LETTERING to the front too, and the field the letters sit on then
 * stitches straight over them. Correctness beats one fewer thread change — hold
 * each covered detail back until every fill covering it has sewn (splitting the
 * colour block when needed), keeping the incoming order otherwise.
 */
function unburyCovered(objects: EmbObject[], drawn: EmbObject[]): EmbObject[] {
  const pairs = [...buriedPairs(objects), ...newlyCoveredPieces(objects, drawn)];
  if (pairs.length === 0) return objects;
  const covers = new Map<number, Set<number>>();
  for (const p of pairs) {
    if (!covers.has(p.buried)) covers.set(p.buried, new Set());
    covers.get(p.buried)!.add(p.cover);
  }
  const emitted = new Set<number>();
  const ready = (i: number) => [...(covers.get(i) ?? [])].every((c) => emitted.has(c));
  const out: EmbObject[] = [];
  const pending: number[] = [];
  const release = () => {
    let moved = true;
    while (moved) {
      moved = false;
      for (let k = 0; k < pending.length; k++) {
        if (ready(pending[k])) {
          const idx = pending.splice(k, 1)[0];
          emitted.add(idx);
          out.push(objects[idx]);
          moved = true;
          break;
        }
      }
    }
  };
  for (let i = 0; i < objects.length; i++) {
    if (!ready(i)) {
      pending.push(i);
      continue;
    }
    emitted.add(i);
    out.push(objects[i]);
    // Release held-back details only at a COLOUR-BLOCK boundary, so a colour's
    // own objects stay together and the detail block lands right after the
    // whole field block that covers it (fewest extra thread changes).
    const next = objects[i + 1];
    if (!next || next.colorId !== objects[i].colorId) release();
  }
  release();
  for (const i of pending) out.push(objects[i]); // safety net; the area rule makes deps acyclic
  return out;
}

/** The fill style for a BROAD region (one the classifier called tatami):
 *  • a recognized round shape (circle / ellipse) → CONTOUR (concentric rows echo
 *    the curve and catch the light with none of the banding straight rows show);
 *  • a true RING / BAND — a thin annulus whose wall is narrow relative to its
 *    overall size (a frame, an "O", a washer) → CONTOUR (rows follow the band);
 *  • anything else, including a big blob that merely has a hole punched in it
 *    (a bun with the sausage showing through), → TATAMI. Concentric contour rows
 *    on a big irregular blob read as topographic striping; flat tatami at one
 *    grain reads as a clean solid, the way a pro digitizer fills it. */
function broadFillStyle(rings: EmbObject["paths"]): "contour" | undefined {
  const usable = rings.filter((r) => r.length >= 3);
  if (usable.length === 0) return undefined;
  // Concentric contour only reads well on ONE clean ring/curved band (a badge
  // border, a single 'O'). A multi-region object — a word's worth of letters, a
  // multi-blob mark — echoed per region comes out ringy and boxy (nested rectangles
  // down each stem), so a word of bold type looks far cleaner as a solid tatami
  // fill. Count the disjoint OUTER rings (not nested in another); more than one
  // means a multi-shape object → tatami.
  // OUTER = nested at EVEN depth. "Not inside any bigger ring" missed an
  // island sitting in a hole: a logo's "O" and "A" inside the shield band's
  // opening counted as part of one band, the object went CONTOUR, and the
  // letters sewed as running-stitch spirals beside their satin K and V.
  const depthOf = (r: (typeof usable)[number]) =>
    usable.filter((o) => o !== r && polygonArea(o) > polygonArea(r) && inRing(centroidOf(r), o)).length;
  const outers = usable.filter((r) => depthOf(r) % 2 === 0);
  if (outers.length >= 2) return undefined;
  // Use the LARGEST ring as the outer boundary (traced rings aren't area-sorted).
  const outer = usable.reduce((a, b) => (polygonArea(b) > polygonArea(a) ? b : a));
  // Contour rows only read as smooth concentric rings on a BIG shape. On a small
  // feature (an eye, a nose, a dot) the handful of rings spiral into the centre
  // and look like a scribbled swirl — so anything below this size fills solid.
  const outerDia = 2 * Math.sqrt(polygonArea(outer) / Math.PI); // equivalent diameter
  if (outerDia < CONTOUR_MIN_DIAMETER_MM) return undefined;
  // A true RING/BAND (frame, "O", washer) genuinely wants rows that follow the
  // band. A SOLID round shape does NOT: a physical sew-out of a contoured solid
  // ellipse came back as a topographic swirl with a centre seam and fabric
  // showing between rings, while every professional reference fills solids as
  // flat one-grain tatami. Solid shapes are left UNSET so the engine's gated
  // auto fill (tatami / turning / satin, each self-validating on coverage)
  // makes the call.
  // …and only when those rows really cover it: on a body with a belly cut out,
  // walls of changing width leave slivers bare where the rows meet.
  if (isThinBand(usable, outer) && sparseShare(usable, contourFill(usable, { density: 0.32 })) <= CONTOUR_MAX_SPARSE) return "contour"; // a frame / ring band
  return undefined;
}

/** Rows round an even ring or square frame leave at most ~0.1% bare; round an
 *  uneven wall 0.3% and up, all of it in slivers along the middle where the eye
 *  finds them. */
const CONTOUR_MAX_SPARSE = 0.002;

/** Below this equivalent diameter (mm) a round shape fills solid (tatami), not
 *  contour — too few rings to read as concentric instead of a spiral scribble. */
const CONTOUR_MIN_DIAMETER_MM = 14;

/** A region is a thin BAND (→ contour) when it wraps a hole AND its wall is thin
 *  relative to its size: net (wall) area over a holes-aware mean width tells us
 *  the band width, and we call it thin when that width is under ~30% of the
 *  outer's equivalent diameter. A blob with a small hole fails this (wide wall),
 *  so it fills as flat tatami like a hand-digitized solid.
 *
 *  The wall-width test alone is fooled by an ORGANIC outline (a traced photo, fur,
 *  foliage): a wildly jagged boundary has huge perimeter, which deflates the mean
 *  width and masquerades as a thin band — then contour turns it into a topographic
 *  scribble. So a band must also be reasonably SMOOTH (a real frame/ring is); we
 *  gate on the outer's circularity (4π·area / perimeter², 1 for a circle). */
function isThinBand(rings: EmbObject["paths"], outer: EmbObject["paths"][number]): boolean {
  const holes = rings.filter((r) => r !== outer && inRing(centroidOf(r), outer));
  if (holes.length === 0) return false; // no hole → not a band
  const outerArea = polygonArea(outer);
  const outerPer = polygonPerimeter(outer);
  if (outerPer <= 0) return false;
  const circularity = (4 * Math.PI * outerArea) / (outerPer * outerPer);
  if (circularity < 0.4) return false; // jagged/organic outline → not a clean band
  const holesArea = holes.reduce((s, h) => s + polygonArea(h), 0);
  // A true band's HOLE is most of its interior (a frame, an "O", a washer). A
  // big blob with a few small features carved out (a golf green with the ball
  // and cup as holes) has a small hole fraction — but those carve-outs inflate
  // the perimeter enough to sneak the wall-width ratio under the bar, and the
  // blob sews as a topographic contour swirl. Require a genuinely open middle.
  if (holesArea / outerArea < 0.35) return false;
  const netArea = outerArea - holesArea;
  if (netArea <= 0) return false;
  const totalPer = outerPer + holes.reduce((s, h) => s + polygonPerimeter(h), 0);
  if (totalPer <= 0) return false;
  const bandWidth = (2 * netArea) / totalPer; // holes-aware mean wall width
  const outerDia = 2 * Math.sqrt(outerArea / Math.PI); // equivalent diameter
  if (!(outerDia > 0 && bandWidth / outerDia < 0.3)) return false;
  // The perimeter-based wall width is FOOLED by a big solid with many carve-outs
  // (a crest whose stripe gaps inflate the perimeter): the mean deflates while
  // the shape still has genuinely FAT interior. A true band is thin EVERYWHERE —
  // judged by inscribed thickness, which boundary chatter can't fake. (Same
  // discriminator the engine's auto-turn gate uses, for the same reason.)
  return !isBroadlyThick(rings, BAND_MAX_HALF_WIDTH_MM);
}

/** A contour band's wall may be at most this half-width (mm) anywhere. A real
 *  frame / ring / washer wall runs ~3–8mm total; anything with interior fatter
 *  than this reads as a SOLID area and wants flat tatami, not echo rings. */
const BAND_MAX_HALF_WIDTH_MM = 4;

/** Centroid of a ring (average of its vertices). */
function centroidOf(r: EmbObject["paths"][number]): { x: number; y: number } {
  let x = 0, y = 0;
  for (const p of r) {
    x += p.x;
    y += p.y;
  }
  return { x: x / r.length, y: y / r.length };
}

/** Even-odd: is point `p` inside ring `r`? */
function inRing(p: { x: number; y: number }, r: EmbObject["paths"][number]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const a = r[i];
    const b = r[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function fixObjectStitches(object: EmbObject): EmbObject {
  const params = { ...object.params };

  if (object.type === "running") {
    params.stitchLength = clamp(params.stitchLength ?? 2.5, 1, 4);
  } else if (object.type === "satin") {
    params.density = clamp(params.density ?? 0.4, 0.3, 0.5);
    params.pullComp = clamp(params.pullComp ?? 0.2, 0, 0.6);
    // Underlay on by default, but suppressed for a small detail (just bulk there).
    params.underlay = params.underlay ?? !isSmallElement(object.paths);
  } else {
    // fill — density depends on role:
    //  • a broad solid fill defaults to a dense 0.32 mm row spacing so areas read
    //    rich and opaque like professional output, not airy with fabric showing;
    //  • a line-art outline (rendered as a thin satin network) defaults to a lighter
    //    0.40 mm — standard satin spacing that covers a thin band fully without
    //    piling stitches into a heavy ridge (the outline is often the bulk of a
    //    cartoon's stitch count). The floor stays 0.30 mm so a user can push denser.
    // Open decorative styles (sketch/crosshatch) are the professional "light
    // fill": the row texture is the look, so their spacing may run far past the
    // solid clamp (the reference animals measure ~0.4-0.8mm effective rows, and
    // a crosshatch's two passes halve the visual spacing again).
    const openStyle = params.fillStyle === "sketch" || params.fillStyle === "crosshatch";
    params.density = openStyle
      ? clamp(params.density ?? 0.8, 0.3, 1.5)
      : clamp(params.density ?? (params.lineArt ? 0.4 : 0.32), 0.3, 0.5);
    // Underlay on by default, but suppressed for a small detail (just bulk
    // there) and for open styles (it would show through the deliberate gaps).
    params.underlay = params.underlay ?? (openStyle ? false : !isSmallElement(object.paths));
    // SMART STITCH TREATMENT (geometry-driven, like a digitizer's eye):
    //  • thin strokes / rings / text → satin columns (shiny; the engine renders
    //    very-thin columns as running and falls back to tatami where satin won't
    //    cover);
    //  • broad ROUND shapes (a recognized circle/ellipse) and ring bands → CONTOUR
    //    (concentric rows echo the form and catch the light, with none of the
    //    banding straight rows get across a curve);
    //  • broad ANGULAR/irregular areas → tatami at the auto grain angle.
    // Preserve a DECORATIVE style the user deliberately chose (gradient, blend,
    // motif) — only auto-decide for the assignable defaults (tatami/satin/contour
    // /unset), so an "auto-fix" never destroys a deliberate effect.
    // Auto-decide the fill style ONLY when it's unset or the plain default. Any
    // style the object already declares — a decorative effect (gradient/blend/
    // motif), or a satin/contour the digitizer (or auto-trace) deliberately chose
    // for line-art — is respected; the engine still falls back safely (satin →
    // tatami) where the geometry won't take it.
    const explicit = !!params.fillStyle && params.fillStyle !== "tatami";
    if (!explicit) {
      const kind = classifyRegion(object.paths, { satinMaxWidthMm: SATIN_WIDTH_THRESHOLD });
      // A small round dot (a golf ball, an eye) sews smooth as a satin block, where
      // tatami leaves rough little rows — so prefer satin for it too.
      // …but NOT a dot with a hole in it: a pupil carries its highlight as a
      // hole, satin then wraps radially around that hole and its ends meet in
      // a wedge (synthetic users: deformed eyes in 7 of 8 cartoons). Flat rows
      // leave the highlight a clean hole.
      const holed = object.paths.some((r, i) =>
        r.length > 0 && object.paths.some((o, j) => j !== i && o.length >= 3 && pointInRingFix(r[0], o)),
      );
      params.fillStyle =
        object.text || kind !== "tatami" || (isSmallRoundFill(object.paths) && !holed)
          ? "satin"
          : broadFillStyle(object.paths);
    }
  }

  return { ...object, params };
}

/** What a clean-up pass changed — so the UI can tell the user what happened
 *  (the geometry often looks identical in edit view, only stitch-out differs). */
export interface CleanupReport {
  /** fills whose fill style was assigned or changed (e.g. → satin / contour) */
  fillStylesSet: number;
  /** objects whose density was clamped to a safe value */
  densityFixed: number;
  /** objects that had underlay turned on */
  underlayEnabled: number;
  /** the stitch order changed (objects regrouped by color) */
  reordered: boolean;
  /** fills whose edges were trapped against a neighbour */
  seamsTrapped: number;
  /** sub-thread specks/slivers removed (too thin or small to sew). Optional so
   *  hand-built reports stay valid. */
  piecesRemoved?: number;
}

export function fixStitches(project: Project): Project {
  return fixStitchesWithReport(project).project;
}

/** Like `fixStitches`, but also reports what changed (for user feedback). */
export function fixStitchesWithReport(project: Project): { project: Project; report: CleanupReport } {
  const original = project.objects;
  const fixed = original.map(fixObjectStitches);

  let fillStylesSet = 0;
  let densityFixed = 0;
  let underlayEnabled = 0;
  fixed.forEach((f, i) => {
    const o = original[i];
    if ((o.params.fillStyle ?? "") !== (f.params.fillStyle ?? "")) fillStylesSet++;
    if (f.params.density !== undefined && o.params.density !== f.params.density) densityFixed++;
    if (o.params.underlay !== true && f.params.underlay === true) underlayEnabled++;
  });

  // Drop genuine sub-mm specks (trace noise the area-only despeckle can miss) and
  // strip sub-thread SLIVER rings (a 0.3 mm crescent along a colour boundary sews
  // as a ridge, never as coverage). Done after the change report so its indices
  // stay aligned.
  let piecesRemoved = 0;
  const kept = fixed
    .map((o) => {
      const d = dropSliverRings(o);
      // Count what goes, so the toast can SAY so: a Clean up that silently
      // deleted a whole fine-detail object read as "nothing important changed".
      piecesRemoved += d === null ? o.paths.length : o.paths.length - d.paths.length;
      return d;
    })
    .filter((o): o is EmbObject => {
      if (o === null) return false;
      if (isSpeck(o)) {
        piecesRemoved += o.paths.length;
        return false;
      }
      return true;
    });

  // Stable group by color: preserve first-seen color order and the relative
  // order within each color, but bring same-color objects together.
  const colorOrder = new Map<string, number>();
  for (const o of kept) if (!colorOrder.has(o.colorId)) colorOrder.set(o.colorId, colorOrder.size);
  const grouped = kept
    .map((o, i) => ({ o, i }))
    .sort((a, b) => {
      const ca = colorOrder.get(a.o.colorId)!;
      const cb = colorOrder.get(b.o.colorId)!;
      if (ca !== cb) return ca - cb; // group by color (fewest thread changes)
      // Linework always ranks last within its color: an outline network sews
      // ON TOP of every same-color detail (and live paint's whole contract is
      // fills first, ink last).
      const la = a.o.params.lineArt ? 3 : LAYER_RANK[a.o.type];
      const lb = b.o.params.lineArt ? 3 : LAYER_RANK[b.o.type];
      if (la !== lb) return la - lb; // fills first, details on top
      return a.i - b.i; // otherwise keep the drawn order (stable)
    })
    .map((x) => x.o);
  // Colour grouping must never BURY a detail: if the grouping (or the drawn
  // order) put lettering before the field it sits on, the field stitches right
  // over it and it vanishes from the sew-out. Hold covered details back until
  // their covering fill has sewn — correctness beats one fewer thread change.
  const ordered = unburyCovered(grouped, kept);
  const reordered = ordered.length !== fixed.length || ordered.some((o, i) => o.id !== kept[i].id);

  const trapped = knockdownPass(ordered);
  // knockdownPass returns the SAME object reference when it leaves a fill alone,
  // so a changed reference means its edges were trapped.
  let seamsTrapped = 0;
  trapped.forEach((t, i) => {
    if (t !== ordered[i]) seamsTrapped++;
  });

  return {
    project: { ...project, objects: trapped },
    report: { fillStylesSet, densityFixed, underlayEnabled, reordered, seamsTrapped, piecesRemoved },
  };
}

/**
 * SEAM pass: in sew order, make each fill share a clean `trapMm` seam with the
 * LATER (on-top) fills around it. Two complementary raster ops do this:
 *  • seamTrap grows the fill a sliver UNDER any higher fill it merely ABUTS (the
 *    common tiled, auto-digitized case) so fabric pull can't open a gap; then
 *  • knockdown trims where higher fills OVERLAP it, clamping every seam to exactly
 *    `trapMm` inside the higher's edge — stopping colours stacking into a ridge.
 * Both are no-ops for an isolated fill, so they never hurt a clean design.
 */
export function knockdownPass(
  objects: EmbObject[],
  trapMm = 0.35,
  // Clean-up grows abutting seams too (seamTrap); the stitch-time caller
  // passes false because generateDesign's own underlapObjects already grows
  // color seams — doing both stacks density along every boundary.
  growSeams = true,
): EmbObject[] {
  // PATHOLOGICAL-INPUT GUARD: seamTrap + knockdown are O(n²) polygon-boolean ops
  // over every object pair. A clean design has tens of objects; a photo/noisy
  // scan shatters into hundreds, where this takes minutes and freezes the tab
  // (and gives nothing — you can't meaningfully knock down noise). Skip it above
  // a cap far beyond any real design so pathological input stays responsive.
  if (objects.length > KNOCKDOWN_MAX_OBJECTS) return objects;
  // Only BROAD solid fills on top knock down what's beneath — thin lettering and
  // satin details sit on top, and carving their shapes out of a background just
  // adds complex travel for no gain (and no real buildup). SMALL features (a
  // ball, a hole, an eye) also stay stacked: the trace deliberately fills the
  // parent solid beneath them (stack-don't-carve, the professional layering
  // rule), and knocking them back out would recreate the very color-boundary
  // seams the stacking removed.
  const causesKnockdown = (h: EmbObject) =>
    h.type === "fill" &&
    !h.params.applique &&
    !h.text &&
    h.params.fillStyle !== "satin" &&
    h.params.fillStyle !== "motif" &&
    // FUR layers over other fills by design: the trace bakes a ~0.9mm tuck of
    // each darker shade under the next lighter one (the commercial layered-fur
    // seam), and trimming it back to the 0.35mm trap would reopen exactly the
    // shade boundaries the overlap exists to close.
    h.params.fillStyle !== "fur" &&
    h.paths.length > 0 &&
    h.paths.reduce((s, r) => s + Math.abs(polygonArea(r)), 0) > STACK_MAX_FEATURE_MM2;
  return objects.map((o, i) => {
    if (o.type !== "fill" || o.params.applique || o.paths.length === 0) return o;
    // Only later fills whose BOUNDS actually reach this one (padded by the
    // trap width) can carve or trap it. knockdown() rasterizes a grid sized
    // to the union of every shape it's handed, so distant unrelated motifs
    // would inflate the grid for nothing — and could trip its MAX_CELLS
    // early-out on a large multi-motif layout, silently skipping a carve.
    const ob = pathsBounds(o.paths);
    if (!ob) return o;
    const nearThis = (paths: Path[]): boolean => {
      const hb = pathsBounds(paths);
      return (
        !!hb &&
        hb.minX <= ob.maxX + trapMm &&
        hb.maxX >= ob.minX - trapMm &&
        hb.minY <= ob.maxY + trapMm &&
        hb.maxY >= ob.minY - trapMm
      );
    };
    const higher = objects
      .slice(i + 1)
      .filter(causesKnockdown)
      .map((h) => h.paths)
      .filter(nearThis);
    if (higher.length === 0) return o;
    // Grow under abutting neighbours first, then trim overlaps to the trap width.
    const trapped = growSeams ? seamTrap(o.paths, higher, trapMm) : o.paths;
    const trimmed = knockdown(trapped, higher, trapMm);
    if (trimmed.length === 0) return o;
    // Re-evaluate the broad fill style on the NEW geometry: a circle carved into a
    // crescent should drop from contour to tatami (contour rings travel badly on a
    // lens), while a disc carved into an annulus keeps its clean concentric contour.
    const params =
      o.params.fillStyle === "contour" || o.params.fillStyle === "tatami"
        ? { ...o.params, fillStyle: broadFillStyle(trimmed) }
        : o.params;
    return { ...o, paths: trimmed, params };
  });
}
