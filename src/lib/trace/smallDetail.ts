import type { Bounds } from "../geometry";

/** The lettering size to recommend. Measured by sewing out 3–6mm words: at 4mm
 *  capitals crowd and lowercase is unreadable, traced or re-typed; by 5mm
 *  capitals are clean. */
export const TEXT_READS_BEST_MM = 5;
/** Lines whose lettering is smaller than this get the warning. Below the
 *  recommendation, so the message can never call "5 mm" too small and ask for
 *  5 mm. */
export const SMALL_TEXT_WARN_MM = 4.5;

/** A row needs at least this many dropped pieces to read as lettering… */
const ROW_MIN_PIECES = 6;
/** …spanning at least this many times its own height (a word, not a speck
 *  cluster). */
const ROW_MIN_ASPECT = 4;
/** Pieces further apart than this many row-heights start a new row (the gap
 *  between two separate captions, not between letters or words). */
const ROW_MAX_GAP_HEIGHTS = 3;

/**
 * Find LINES OF TEXT among the pieces the tracer dropped as too small to
 * stitch: a tagline in 10px type shatters into dozens of sub-millimetre
 * fragments on one baseline. Scattered specks (noise, a stray dot) never line
 * up like that. Returns each row's bounds (mm), widest first.
 */
export function tooSmallTextRows(pieces: Bounds[]): Bounds[] {
  const rows: { b: Bounds; members: Bounds[] }[] = [];
  const sorted = [...pieces].sort((a, b) => (a.minY + a.maxY) / 2 - (b.minY + b.maxY) / 2);
  for (const p of sorted) {
    const cy = (p.minY + p.maxY) / 2;
    // Join the row whose vertical band contains this piece's centre.
    const row = rows.find((r) => cy >= r.b.minY - 0.25 && cy <= r.b.maxY + 0.25);
    if (row) {
      row.members.push(p);
      row.b = {
        minX: Math.min(row.b.minX, p.minX),
        minY: Math.min(row.b.minY, p.minY),
        maxX: Math.max(row.b.maxX, p.maxX),
        maxY: Math.max(row.b.maxY, p.maxY),
      };
    } else rows.push({ b: { ...p }, members: [p] });
  }
  const out: Bounds[] = [];
  for (const r of rows) {
    // Split the band where the horizontal gap is too wide to be one line.
    const h = Math.max(0.1, r.b.maxY - r.b.minY);
    const byX = [...r.members].sort((a, b) => a.minX - b.minX);
    let run: Bounds[] = [];
    let reach = -Infinity;
    const flush = () => {
      if (run.length >= ROW_MIN_PIECES) {
        const b = {
          minX: Math.min(...run.map((q) => q.minX)),
          minY: Math.min(...run.map((q) => q.minY)),
          maxX: Math.max(...run.map((q) => q.maxX)),
          maxY: Math.max(...run.map((q) => q.maxY)),
        };
        // A band taller than readable lettering isn't small text (it is debris
        // around bigger art), and "5 mm is too small, use 5 mm" helps nobody.
        const bandH = b.maxY - b.minY;
        if (bandH < TEXT_READS_BEST_MM && b.maxX - b.minX >= ROW_MIN_ASPECT * bandH) out.push(b);
      }
      run = [];
    };
    for (const q of byX) {
      if (run.length > 0 && q.minX - reach > ROW_MAX_GAP_HEIGHTS * h) flush();
      run.push(q);
      reach = Math.max(reach, q.maxX);
    }
    flush();
  }
  return out.sort((a, b) => b.maxX - b.minX - (a.maxX - a.minX));
}
