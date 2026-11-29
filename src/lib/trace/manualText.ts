/**
 * USER-DRIVEN text replacement — the professional move that OCR can't do.
 *
 * Auto-OCR fails exactly where a crest needs help: small, stylized, rotated, or
 * low-resolution text. So instead of guessing the string, we let the user TYPE
 * it (one line per text element, in reading order). We then find the traced
 * glyph CLUSTER each line refers to, read its position, size and ANGLE straight
 * from the geometry, and drop in authored font lettering that sews perfectly —
 * the same crisp satin the app's lettering tool produces, because nothing is
 * traced. This is the single biggest quality unlock for logos and crests.
 *
 * Pure and headless-testable: given the user's lines, the traced objects and a
 * font, it returns the lettering objects to add and the rough traced ids to drop.
 */
import type { Font } from "opentype.js";
import type { EmbObject, Path, Point } from "../../types/project";
import { layoutText } from "../text/layout";
import { applyMatrix, pathsBounds, pointInRing } from "../geometry";
import { polygonArea } from "./classify";
import { splitFillRegions } from "../engine/fill";
import { guidedLetterObjects, type GuidedLetter } from "./guidedText";
import { makeObjectFromPaths } from "../objects";

/** A text-like cluster the UI can highlight and ask the user to name. Stable id,
 *  an oriented preview quad (mm, for the overlay), and the geometry placement
 *  needs. */
export interface DetectedTextCluster {
  id: string;
  angleDeg: number;
  heightMm: number;
  lengthMm: number;
  cx: number;
  cy: number;
  colorId: string;
  /** four corners (mm) of the oriented box, for drawing the highlight. */
  quad: Point[];
  /** traced object ids this cluster's glyphs belong to (dropped when replaced). */
  removeIds: string[];
  /** how many glyph-sized shapes the cluster grouped (≈ letters). Optional so
   *  hand-built clusters (tests, callers) stay valid. */
  glyphCount?: number;
}

export interface ManualTextOptions {
  /** What the user typed for each detected cluster, keyed by cluster id. Empty or
   *  missing → that cluster is left as the plain trace. */
  assignments: Record<string, string>;
  clusters: DetectedTextCluster[];
  objects: EmbObject[];
  font: Font;
  fontId?: string;
}

export interface ManualTextResult {
  textObjects: EmbObject[];
  removeIds: string[];
  /** Number of clusters the user named and were placed. */
  placed: number;
  /** The clusters actually replaced — lets applyManualText remove only the
   *  glyph regions inside them (not whole objects) and close the letter-shaped
   *  holes they leave in the fills beneath. */
  replaced?: DetectedTextCluster[];
  /** true when the new lettering's shapes differ from the traced glyphs (a
   *  font re-set), so the holes under the old glyphs must be closed. */
  closeHoles?: boolean;
}

/** One glyph-scale piece: a connected region of a traced fill, tagged with the
 *  object it came from (so the whole object can be dropped when replaced). */
interface GlyphPiece {
  objectId: string;
  colorId: string;
  cx: number;
  cy: number;
  dim: number;
  area: number;
  /** every vertex of the region (mm), so the cluster frame can measure the true
   *  extent perpendicular to the run axis instead of an axis-aligned square (a
   *  square projected onto a 45° cross-axis inflates cap height by √2). */
  pts: Point[];
}

/** A detected cluster of small glyph-like shapes: its member object ids, oriented
 *  frame (centre, axis angle, extents along/across the run), and dominant ink. */
interface Cluster {
  ids: string[];
  cx: number;
  cy: number;
  angleRad: number; // direction the text RUNS (baseline), from PCA
  lengthMm: number; // extent along the run
  heightMm: number; // extent across the run (cap height)
  colorId: string;
  /** centre projected onto the cross-axis, for reading-order sorting. */
  order: number;
}

const DEFAULT_MIN_HEIGHT_MM = 3;
/** A glyph shape is small and compact — a letter, not a logo mark. */
const GLYPH_MAX_DIM_MM = 16;
const GLYPH_MIN_AREA_MM2 = 0.4;
/** Two glyph shapes join a cluster when their gap is under this multiple of the
 *  local glyph size (letter spacing is a fraction of cap height). */
const CLUSTER_GAP_FACTOR = 2.2;
/** …and only when they're the SAME size family — a big word and a small word
 *  can sit adjacent in one colour (a crest's CITY above ST LOUIS), and merging
 *  them would letter the small word at the big word's height. */
const CLUSTER_SIZE_RATIO = 1.9;
/** Word-shape gates (see wordLike in detectTextClusters): text taller than
 *  this isn't small stylized lettering needing a retype... */
const WORD_MAX_HEIGHT_MM = 15;
/** …a word is wider than tall… */
const WORD_MIN_ELONGATION = 1.6;
/** …its letters' centres sit on a line (RMS cross-axis residual as a fraction
 *  of the mean glyph size)… */
const WORD_MAX_CROSS_RESIDUAL = 0.35;
/** …and at roughly even pitch (coefficient of variation of successive gaps). */
const WORD_MAX_GAP_CV = 0.6;

/** Glyph-scale candidate PIECES: each connected region of a fill object judged
 *  on its own (a word's letters are separate rings inside one traced object, so
 *  the whole-object bbox spans the word — we must split into regions first). */
function glyphCandidates(objects: EmbObject[]): GlyphPiece[] {
  const out: GlyphPiece[] = [];
  for (const o of objects) {
    if (o.type !== "fill") continue;
    for (const region of splitFillRegions(o.paths).flatMap(separateGlyphs)) {
      const b = pathsBounds(region);
      if (!b) continue;
      const w = b.maxX - b.minX;
      const h = b.maxY - b.minY;
      const dim = Math.max(w, h);
      if (dim > GLYPH_MAX_DIM_MM || dim <= 0) continue;
      const area = region.reduce((s, r) => s + Math.abs(polygonArea(r)), 0);
      if (area < GLYPH_MIN_AREA_MM2) continue;
      out.push({ objectId: o.id, colorId: o.colorId, cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, dim, area, pts: region.flat() });
    }
  }
  return out;
}

/**
 * One candidate per SOLID outline. splitFillRegions joins outers whose bounding
 * boxes merely overlap (right for fills: touching blobs sew as one), but kerned
 * or compression-blurred letters overlap that way without touching — a JPEG
 * badge's "E","S","T" arrived as one 12mm blob, failed the glyph-size test,
 * and the word lost its first letters. Outlines that genuinely cross were
 * already welded into one solid by splitFillRegions, so splitting per solid
 * only separates letters that are really separate. Counters go with the solid
 * that contains them.
 */
function separateGlyphs(region: Path[]): Path[][] {
  const signed = (r: Path) => {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j].x - r[i].x) * (r[j].y + r[i].y);
    return a / 2;
  };
  const solids = region.filter((r) => signed(r) > 0);
  if (solids.length <= 1) return [region];
  const holes = region.filter((r) => signed(r) <= 0);
  const glyphs = solids.map((r) => [r]);
  for (const h of holes) {
    const k = solids.findIndex((r) => pointInRing(h[0], r));
    (glyphs[k] ?? glyphs[0]).push(h);
  }
  return glyphs;
}

/** Group glyph candidates into runs by spatial proximity (single-link). */
function clusterGlyphs(cands: ReturnType<typeof glyphCandidates>): number[][] {
  const n = cands.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // Letters of one word share a thread color; linking across colors chained
      // a cartoon's unrelated same-size blobs into phantom "words".
      if (cands[i].colorId !== cands[j].colorId) continue;
      const gap = Math.hypot(cands[i].cx - cands[j].cx, cands[i].cy - cands[j].cy);
      const size = (cands[i].dim + cands[j].dim) / 2;
      const ratio = Math.max(cands[i].dim, cands[j].dim) / Math.max(1e-6, Math.min(cands[i].dim, cands[j].dim));
      if (gap <= size * CLUSTER_GAP_FACTOR && ratio <= CLUSTER_SIZE_RATIO) union(i, j);
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(i);
  }
  // A word is ≥3 glyphs: two similar blobs near each other (a cartoon's two
  // fists, a pair of eyes) are far too common to offer as "text".
  return [...groups.values()].filter((g) => g.length >= 3);
}

/** Oriented frame of a glyph group via PCA on the member centres. */
function frameOf(members: number[], cands: ReturnType<typeof glyphCandidates>): Cluster {
  let cx = 0, cy = 0;
  for (const i of members) {
    cx += cands[i].cx;
    cy += cands[i].cy;
  }
  cx /= members.length;
  cy /= members.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const i of members) {
    const dx = cands[i].cx - cx;
    const dy = cands[i].cy - cy;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  // Principal axis = the direction the letters march along.
  let angleRad = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // A single-glyph-wide column (all centres nearly coincident) has no reliable
  // axis — fall back to the members' own tallest extent orientation.
  if (Math.abs(sxx - syy) < 1e-6 && Math.abs(sxy) < 1e-6) angleRad = 0;
  // Project every member's ACTUAL ink vertices onto the along/cross axes for the
  // run's extents. Using the real polygon (not an axis-aligned square footprint)
  // makes the cross extent — the cap height — exact at any run angle; the old
  // square-corner projection inflated it by √2 (≈+41%) at 45°, so diagonal crest
  // text was re-typed ~40% too tall.
  const ux = Math.cos(angleRad), uy = Math.sin(angleRad);
  let loA = Infinity, hiA = -Infinity, loC = Infinity, hiC = -Infinity;
  const colorArea = new Map<string, number>();
  const objIds = new Set<string>();
  for (const i of members) {
    for (const p of cands[i].pts) {
      const a = (p.x - cx) * ux + (p.y - cy) * uy;
      const cc = -(p.x - cx) * uy + (p.y - cy) * ux;
      loA = Math.min(loA, a); hiA = Math.max(hiA, a);
      loC = Math.min(loC, cc); hiC = Math.max(hiC, cc);
    }
    colorArea.set(cands[i].colorId, (colorArea.get(cands[i].colorId) ?? 0) + cands[i].area);
    objIds.add(cands[i].objectId);
  }
  let colorId = cands[members[0]].colorId, best = -1;
  for (const [cid, a] of colorArea) {
    if (a > best) {
      best = a;
      colorId = cid;
    }
  }
  return {
    ids: [...objIds],
    cx, cy, angleRad,
    lengthMm: hiA - loA,
    heightMm: hiC - loC,
    colorId,
    order: 0,
  };
}

let clusterSeq = 0;

/** Detect text-like clusters in a traced result: rows of similar-sized compact
 *  glyph shapes. Each is returned with a stable id and an oriented preview quad
 *  so the dialog can highlight it and ask the user what it says. Deterministic
 *  order (top-to-bottom, left-to-right) so ids are stable across a redraw. */
export function detectTextClusters(objects: EmbObject[], minHeightMm = DEFAULT_MIN_HEIGHT_MM): DetectedTextCluster[] {
  const cands = glyphCandidates(objects);
  const groups = clusterGlyphs(cands);
  // A group is only a WORD when its members actually march like letters:
  // centres on a line (small cross-axis residual), the run wider than tall,
  // cap height in lettering range, and roughly even spacing. A cartoon's
  // fists/feet/eyes pass the loose proximity link but fail these.
  const wordLike = (members: number[], c: Cluster): boolean => {
    if (c.heightMm > WORD_MAX_HEIGHT_MM) return false;
    if (c.lengthMm / Math.max(1e-6, c.heightMm) < WORD_MIN_ELONGATION) return false;
    const ux = Math.cos(c.angleRad), uy = Math.sin(c.angleRad);
    const along: number[] = [];
    let residual2 = 0;
    let meanDim = 0;
    for (const i of members) {
      const dx = cands[i].cx - c.cx;
      const dy = cands[i].cy - c.cy;
      along.push(dx * ux + dy * uy);
      const cross = -dx * uy + dy * ux;
      residual2 += cross * cross;
      meanDim += cands[i].dim;
    }
    meanDim /= members.length;
    const rms = Math.sqrt(residual2 / members.length);
    if (rms > meanDim * WORD_MAX_CROSS_RESIDUAL) return false;
    // Spacing regularity: letters sit at roughly even pitch along the run.
    along.sort((a, b) => a - b);
    const gaps: number[] = [];
    for (let i = 1; i < along.length; i++) gaps.push(along[i] - along[i - 1]);
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
    if (mean <= 1e-6) return false;
    const sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
    return sd / mean <= WORD_MAX_GAP_CV;
  };
  const raw = groups
    .map((g) => ({ g, frame: frameOf(g, cands) }))
    .filter(({ g, frame }) => frame.heightMm >= minHeightMm && wordLike(g, frame))
    .map(({ g, frame }) => ({ ...frame, glyphCount: g.length }))
    .sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  return raw.map((c, i) => {
    const ca = Math.cos(c.angleRad), sa = Math.sin(c.angleRad);
    const hl = c.lengthMm / 2, hc = c.heightMm / 2;
    // Oriented box corners: centre ± half-length along run ± half-height across.
    const quad: Point[] = ([[hl, hc], [hl, -hc], [-hl, -hc], [-hl, hc]] as const).map(
      ([a, cc]) => ({ x: c.cx + a * ca - cc * sa, y: c.cy + a * sa + cc * ca }),
    );
    return {
      id: `txt-${i}-${clusterSeq++}`,
      angleDeg: (c.angleRad * 180) / Math.PI,
      heightMm: c.heightMm,
      lengthMm: c.lengthMm,
      cx: c.cx,
      cy: c.cy,
      colorId: c.colorId,
      quad,
      removeIds: c.ids,
      glyphCount: c.glyphCount,
    };
  });
}

/** Replace each user-named cluster with authored font lettering, rotated to the
 *  cluster's run angle and sized to its cap height. Clusters the user left blank
 *  keep their plain trace. */
export function placeManualText(opts: ManualTextOptions): ManualTextResult {
  const { assignments, clusters, font, fontId } = opts;
  const textObjects: EmbObject[] = [];
  const removeIds: string[] = [];
  const replaced: DetectedTextCluster[] = [];
  let placed = 0;
  for (const cl of clusters) {
    const text = (assignments[cl.id] ?? "").trim();
    if (!text) continue;
    const { object } = layoutText({
      text,
      font,
      fontId,
      heightMm: cl.heightMm,
      colorId: cl.colorId,
      name: text,
    });
    if (object.paths.length === 0) continue;
    const rad = (cl.angleDeg * Math.PI) / 180;
    const ca = Math.cos(rad), sa = Math.sin(rad);
    const rotated = applyMatrix(object.paths, [ca, sa, -sa, ca, 0, 0]);
    const rb = pathsBounds(rotated)!;
    const dx = cl.cx - (rb.minX + rb.maxX) / 2;
    const dy = cl.cy - (rb.minY + rb.maxY) / 2;
    // A real TEXT object, not bare shapes: the engine's lettering handling
    // (overlap weld, regularized columns, one running-vs-satin decision per
    // word) keys on `text`, and the user can double-click to re-edit the words
    // later. An angled run stores its baseline as a straight path so a re-edit
    // keeps the angle (re-layout re-centres on the old centre).
    const angled = Math.abs(cl.angleDeg) > 2;
    const half = (cl.lengthMm / 2) * 1.2;
    textObjects.push({
      ...object,
      paths: rotated.map((r) => r.map((p) => ({ x: p.x + dx, y: p.y + dy }))),
      satinCenterlines: object.satinCenterlines
        ? applyMatrix(object.satinCenterlines, [ca, sa, -sa, ca, dx, dy])
        : undefined,
      text: {
        content: text,
        fontId: fontId ?? "oswald",
        heightMm: cl.heightMm,
        letterSpacingMm: 0,
        pathMm: angled
          ? [
              { x: cl.cx - half * ca, y: cl.cy - half * sa },
              { x: cl.cx + half * ca, y: cl.cy + half * sa },
            ]
          : undefined,
      },
    });
    removeIds.push(...cl.removeIds);
    replaced.push(cl);
    placed++;
  }
  return { textObjects, removeIds, placed, replaced, closeHoles: true };
}

/** Margin around a cluster's box, as a fraction of its cap height, within which
 *  a ring counts as part of the replaced text (ascenders, punctuation, the
 *  trace's own wobble). */
const REPLACE_MARGIN = 0.35;

/** True when every point of `ring` lies inside cluster `cl`'s oriented box,
 *  grown by REPLACE_MARGIN × its height. */
function ringInCluster(ring: Path, cl: DetectedTextCluster): boolean {
  const rad = (cl.angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad), uy = Math.sin(rad);
  const m = REPLACE_MARGIN * cl.heightMm;
  const hl = cl.lengthMm / 2 + m;
  const hc = cl.heightMm / 2 + m;
  return ring.every((p) => {
    const dx = p.x - cl.cx, dy = p.y - cl.cy;
    return Math.abs(dx * ux + dy * uy) <= hl && Math.abs(-dx * uy + dy * ux) <= hc;
  });
}

/** Apply the result to a traced object list: drop rough glyphs, append clean
 *  lettering last (sewn on top).
 *
 *  Region-precise when the result names the replaced clusters: an object that
 *  owns glyphs loses only the rings INSIDE a replaced cluster (a white wrapper
 *  traced in the same object as white lettering keeps its wrapper), and when
 *  the lettering was re-set in a font, every other fill loses the rings nested
 *  inside the cluster (the letter-shaped holes and the islands in their
 *  counters) so the ground under the new type is solid instead of showing
 *  fabric wherever the new letterforms don't exactly cover the old ones. */
export function applyManualText(objects: EmbObject[], res: ManualTextResult): EmbObject[] {
  if (res.placed === 0) return objects;
  const drop = new Set(res.removeIds);
  const clusters = res.replaced;
  if (!clusters || clusters.length === 0) {
    return [...objects.filter((o) => !drop.has(o.id)), ...res.textObjects];
  }
  const inAny = (r: Path) => clusters.some((cl) => ringInCluster(r, cl));
  // The replaced glyphs' own rings: an island sitting INSIDE one of these is
  // that letter's COUNTER (the page showing through an A, R or O), traced as a
  // separate light object. Once the word is re-set in a narrower font those
  // islands no longer line up with any letter and poke out beside it.
  const removedGlyphRings: Path[] = [];
  for (const o of objects) if (drop.has(o.id)) for (const r of o.paths) if (inAny(r)) removedGlyphRings.push(r);
  const ringMid = (r: Path) => {
    let x = 0, y = 0;
    for (const p of r) {
      x += p.x;
      y += p.y;
    }
    return { x: x / r.length, y: y / r.length };
  };
  const isOldCounter = (r: Path) =>
    r.length >= 3 && inAny(r) && removedGlyphRings.some((g) => g !== r && pointInRing(ringMid(r), g));
  const kept: EmbObject[] = [];
  for (const o of objects) {
    if (drop.has(o.id)) {
      const rest = o.paths.filter((r) => !inAny(r));
      if (rest.length > 0 && rest.length < o.paths.length) kept.push({ ...o, paths: rest, nodes: undefined });
      else if (rest.length === o.paths.length) kept.push(o);
      continue;
    }
    if (res.closeHoles && o.type === "fill") {
      // Depth ≥ 1 = nested in another ring of the same object (a hole, or an
      // island inside a hole) — the cut-outs the old glyphs made.
      const nested = (i: number) =>
        o.paths.some((other, j) => j !== i && other.length >= 3 && o.paths[i].length > 0 && pointInRing(o.paths[i][0], other));
      const rest = o.paths.filter((r, i) => !(nested(i) && inAny(r)) && !isOldCounter(r));
      if (rest.length === 0) continue; // the object was only old counters
      kept.push(rest.length < o.paths.length ? { ...o, paths: rest, nodes: undefined } : o);
      continue;
    }
    kept.push(o);
  }
  return [...kept, ...res.textObjects];
}

/**
 * GUIDED mode: keep each cluster's ORIGINAL traced letterforms, but lay clean
 * font-topology satin down them (the professional "keep the client's type" move).
 * For a cluster whose traced letter regions line up 1:1 with the typed
 * characters (ignoring spaces), each region is guided by its character's font
 * skeleton. When the counts don't match — kerned serifs, split marks, an 'i'
 * dot — we DON'T guess a mapping; the cluster's objects are left as the plain
 * trace (still the original shape, just the engine's own skeleton). Honest
 * degradation over a wrong guess.
 */
export function placeGuidedText(opts: ManualTextOptions): ManualTextResult {
  const { assignments, clusters, objects, font, fontId } = opts;
  const byId = new Map(objects.map((o) => [o.id, o]));
  const textObjects: EmbObject[] = [];
  const removeIds: string[] = [];
  const replaced: DetectedTextCluster[] = [];
  let placed = 0;
  for (const cl of clusters) {
    const text = (assignments[cl.id] ?? "").replace(/\s+/g, "");
    if (!text) continue;
    const chars = [...text];
    // Traced letter regions in this cluster, ordered along the run axis.
    const rad = (cl.angleDeg * Math.PI) / 180;
    const ux = Math.cos(rad), uy = Math.sin(rad);
    const letters: { region: Path[]; along: number; box: { cx: number; cy: number } }[] = [];
    for (const id of cl.removeIds) {
      const obj = byId.get(id);
      if (!obj || obj.type !== "fill") continue;
      for (const region of splitFillRegions(obj.paths)) {
        const b = pathsBounds(region);
        if (!b) continue;
        const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
        letters.push({ region, along: (cx - cl.cx) * ux + (cy - cl.cy) * uy, box: { cx, cy } });
      }
    }
    letters.sort((a, b) => a.along - b.along);
    // Only guide when the letter count matches the typed characters — no guessing.
    if (letters.length !== chars.length) continue;
    const halfHeight = cl.heightMm / 2;
    // Each letter's along-run half-extent ≈ half the gap to its neighbours.
    const guided: GuidedLetter[] = letters.map((L, i) => {
      const prev = letters[i - 1]?.along ?? L.along - halfHeight;
      const next = letters[i + 1]?.along ?? L.along + halfHeight;
      const halfLen = Math.max(1, Math.min(L.along - prev, next - L.along));
      return {
        char: chars[i],
        rings: L.region,
        cx: L.box.cx,
        cy: L.box.cy,
        halfLen,
        halfHeight,
        angleRad: rad,
        colorId: cl.colorId,
      };
    });
    const objs = guidedLetterObjects(guided, font, fontId ?? "", (rings, colorId, name) =>
      makeObjectFromPaths("fill", rings, colorId, name),
    );
    if (objs.length === 0) continue;
    textObjects.push(...objs);
    removeIds.push(...cl.removeIds);
    replaced.push(cl);
    placed++;
  }
  // Guided lettering follows the traced shapes exactly, so the holes under
  // them still match — only the glyph regions themselves are swapped.
  return { textObjects, removeIds, placed, replaced, closeHoles: false };
}

export { frameOf as _frameOf, glyphCandidates as _glyphCandidates, clusterGlyphs as _clusterGlyphs };
