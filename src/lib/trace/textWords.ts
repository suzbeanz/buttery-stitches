import type { DetectedTextCluster } from "./manualText";

/** What someone (or the text reader) said a spot in the artwork reads. */
export interface PlacedWord {
  cx: number;
  cy: number;
  heightMm: number;
  text: string;
  /** typed by the user — never replaced by a fresh reading, even when empty
   *  (an emptied box means "keep the traced letters"). */
  typed: boolean;
}

/** The same lettering: areas found by two traces of one picture differ by a
 *  letter's edge, not by a letter's height. */
const same = (w: PlacedWord, c: Pick<DetectedTextCluster, "cx" | "cy" | "heightMm">) =>
  Math.hypot(w.cx - c.cx, w.cy - c.cy) < 0.6 * Math.max(w.heightMm, c.heightMm);

/** Remember the words for a text area (in place). */
export function placeWord(words: PlacedWord[], area: DetectedTextCluster, text: string, typed: boolean): void {
  const at = words.findIndex((w) => same(w, area));
  if (at >= 0 && words[at].typed && !typed) return;
  const word = { cx: area.cx, cy: area.cy, heightMm: area.heightMm, text, typed };
  if (at >= 0) words[at] = word;
  else words.push(word);
}

/** Hand remembered words to the text areas of a new trace. */
export function carryWords(
  words: PlacedWord[],
  areas: DetectedTextCluster[],
): { assign: Record<string, string>; typed: Set<string>; read: Set<string> } {
  const assign: Record<string, string> = {};
  const typed = new Set<string>();
  const read = new Set<string>();
  for (const a of areas) {
    const w = words.find((q) => same(q, a));
    if (!w) continue;
    assign[a.id] = w.text;
    (w.typed ? typed : read).add(a.id);
  }
  return { assign, typed, read };
}
