import type { ThreadColor } from "../../types/project";
import { rgbToLab } from "./match";

/** A re-traced colour inherits an earlier colour's edits when their ORIGINAL
 *  traced shades are within this CIELAB ΔE76. */
const CARRY_EDIT_DELTA_E = 12;

/**
 * Carry recolour / rename / skip edits from the previous trace onto a fresh
 * one (see tracedRef). Pure: returns the new colours with edits applied and the
 * ids that should start skipped.
 */
export function carryColorEdits(
  next: ThreadColor[],
  prev: ThreadColor[],
  prevTraced: Map<string, { rgb: [number, number, number]; name?: string }>,
  prevKept: Set<string>,
): { colors: ThreadColor[]; skipped: Set<string> } {
  const skipped = new Set<string>();
  if (prev.length === 0) return { colors: next, skipped };
  const edits = prev
    .map((c) => ({ c, orig: prevTraced.get(c.id) }))
    .filter((e): e is { c: ThreadColor; orig: { rgb: [number, number, number]; name?: string } } => !!e.orig)
    .map(({ c, orig }) => ({
      lab: rgbToLab(orig.rgb),
      rgb: c.rgb.some((v, i) => v !== orig.rgb[i]) ? c.rgb : null,
      name: c.name !== orig.name ? c.name : null,
      skip: !prevKept.has(c.id),
    }))
    .filter((e) => e.rgb || e.name || e.skip);
  if (edits.length === 0) return { colors: next, skipped };
  const colors = next.map((c) => {
    const lab = rgbToLab(c.rgb);
    let best: (typeof edits)[number] | null = null;
    let bd = CARRY_EDIT_DELTA_E;
    for (const e of edits) {
      const d = Math.hypot(lab[0] - e.lab[0], lab[1] - e.lab[1], lab[2] - e.lab[2]);
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    if (!best) return c;
    if (best.skip) skipped.add(c.id);
    return { ...c, ...(best.rgb ? { rgb: best.rgb } : {}), ...(best.name ? { name: best.name } : {}) };
  });
  return { colors, skipped };
}
