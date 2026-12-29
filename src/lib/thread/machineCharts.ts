/**
 * The fixed thread charts some machines understand. PES (Brother) and JEF
 * (Janome) store a chart SLOT per colour rather than its RGB, so the slot is all
 * the machine's screen — and any software opening the file — has to name and
 * draw the thread by. Picking a slot is therefore a colour decision, not an
 * encoding detail.
 */
import type { StitchPlan } from "../export";
import { rgbToLab, type RGB } from "./match";

export type SlotChart = readonly (RGB | null)[];

/** Brother PEC chart, slots 1–63. Slot 0 is unused; slot 64 is "Applique" (an
 *  operation, not a thread) and is deliberately absent, or pale pink takes it. */
export const PEC_PALETTE: SlotChart = [
  null,
  [14, 31, 124], [10, 85, 163], [0, 135, 119], [75, 107, 175], [237, 23, 31],
  [209, 92, 0], [145, 54, 151], [228, 154, 203], [145, 95, 172], [158, 214, 125],
  [232, 169, 0], [254, 186, 53], [255, 255, 0], [112, 188, 31], [186, 152, 0],
  [168, 168, 168], [125, 111, 0], [255, 255, 179], [79, 85, 86], [0, 0, 0],
  [11, 61, 145], [119, 1, 118], [41, 49, 51], [42, 19, 1], [246, 74, 138],
  [178, 118, 36], [252, 187, 197], [254, 55, 15], [240, 240, 240], [106, 28, 138],
  [168, 221, 196], [37, 132, 187], [254, 179, 67], [255, 243, 107], [208, 166, 96],
  [209, 84, 0], [102, 186, 73], [19, 74, 70], [135, 135, 135], [216, 204, 198],
  [67, 86, 7], [253, 217, 222], [249, 147, 188], [0, 56, 34], [178, 175, 212],
  [104, 106, 176], [239, 227, 185], [247, 56, 102], [181, 75, 100], [19, 43, 26],
  [199, 1, 86], [254, 158, 50], [168, 222, 235], [0, 103, 62], [78, 41, 144],
  [47, 126, 32], [255, 204, 204], [255, 217, 17], [9, 91, 166], [240, 249, 112],
  [227, 243, 91], [255, 153, 0], [255, 240, 141],
];

/** Janome JEF chart, slots 1–78. Slot 0 is the machine's stop marker. */
export const JEF_PALETTE: SlotChart = [
  null,
  [0, 0, 0], [255, 255, 255], [255, 255, 23], [255, 102, 0], [47, 89, 51],
  [35, 115, 54], [101, 194, 200], [171, 90, 150], [246, 105, 160], [255, 0, 0],
  [177, 112, 78], [11, 47, 132], [228, 195, 93], [72, 26, 5], [172, 156, 199],
  [252, 242, 148], [249, 153, 183], [250, 179, 129], [201, 164, 128], [151, 5, 51],
  [160, 184, 204], [127, 194, 28], [229, 229, 229], [136, 155, 155], [152, 214, 189],
  [178, 225, 227], [54, 139, 160], [79, 131, 171], [56, 106, 145], [7, 22, 80],
  [249, 153, 162], [249, 103, 107], [227, 49, 31], [226, 161, 136], [181, 148, 116],
  [228, 207, 153], [255, 203, 0], [225, 173, 212], [195, 0, 126], [128, 0, 75],
  [84, 5, 113], [177, 5, 37], [202, 224, 192], [137, 152, 86], [92, 148, 26],
  [0, 49, 20], [93, 174, 148], [76, 191, 143], [0, 119, 114], [89, 91, 97],
  [255, 255, 242], [177, 88, 24], [203, 138, 7], [152, 108, 128], [152, 105, 45],
  [77, 52, 25], [76, 51, 11], [51, 32, 10], [82, 58, 151], [13, 33, 126],
  [30, 119, 172], [178, 221, 83], [243, 54, 137], [222, 100, 158], [152, 65, 97],
  [76, 86, 18], [76, 136, 31], [228, 222, 121], [203, 138, 26], [203, 162, 28],
  [255, 152, 5], [252, 178, 87], [255, 229, 5], [240, 51, 31], [26, 132, 45],
  [56, 108, 174], [227, 196, 180], [227, 172, 129],
];

/**
 * CIEDE2000 with lightness at half weight — the 2:1 ratio the textile trade
 * uses, since a thread a shade too dark still reads as the right colour but one
 * of the wrong hue does not. On charts this coarse the simpler formulas pick by
 * lightness: pyembroidery's RGB formula files our Black under Olive Green and
 * Navy under Dark Gray.
 */
export function threadColorDistance(p: RGB, q: RGB): number {
  const rad = Math.PI / 180;
  const [L1, a1, b1] = rgbToLab(p);
  const [L2, a2, b2] = rgbToLab(q);
  const pow7 = (c: number) => Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7));
  const g = 0.5 * (1 - pow7((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2));
  const A1 = a1 * (1 + g), A2 = a2 * (1 + g);
  const C1 = Math.hypot(A1, b1), C2 = Math.hypot(A2, b2);
  const hue = (a: number, b: number) => (Math.atan2(b, a) / rad + 360) % 360;
  const h1 = hue(A1, b1), h2 = hue(A2, b2);
  let dh = 0;
  let H = h1 + h2;
  if (C1 * C2 > 0) {
    dh = ((h2 - h1 + 540) % 360) - 180;
    H = (h1 + dh / 2 + 360) % 360;
  }
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin((dh / 2) * rad);
  const L = (L1 + L2) / 2, C = (C1 + C2) / 2;
  const T =
    1 - 0.17 * Math.cos((H - 30) * rad) + 0.24 * Math.cos(2 * H * rad) +
    0.32 * Math.cos((3 * H + 6) * rad) - 0.2 * Math.cos((4 * H - 63) * rad);
  const l = (L2 - L1) / (2 * (1 + (0.015 * (L - 50) ** 2) / Math.sqrt(20 + (L - 50) ** 2)));
  const c = (C2 - C1) / (1 + 0.045 * C);
  const h = dH / (1 + 0.015 * C * T);
  const rot = -Math.sin(60 * Math.exp(-(((H - 275) / 25) ** 2)) * rad) * 2 * pow7(C);
  return Math.sqrt(l * l + c * c + h * h + rot * c * h);
}

/** Two threads get different slots as long as neither lands more than this much
 *  further off than its best match. Past that it reads as another colour (a
 *  fourth brown pushed onto grey), and sharing the right slot is better. */
const SEPARATE_MAX_EXTRA = 3;

/** One chart slot per thread (0xRRGGBB, in sewing order). Same thread, same
 *  slot; the closest pairs choose first, whatever order they sew in.
 *  `separateNeighbours` never lets two different threads sewn one after the
 *  other share a slot, whatever the colour cost. */
export function chartSlots(
  threads: readonly number[],
  chart: SlotChart,
  { separateNeighbours = false } = {},
): number[] {
  const unique = [...new Set(threads)];
  const pairs = unique.flatMap((rgb) => {
    const own: RGB = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255];
    const all = chart.flatMap((c, slot) => (c ? [{ rgb, slot, d: threadColorDistance(own, c) }] : []));
    const best = all.reduce((a, b) => (b.d < a.d ? b : a));
    return all.map((p) => ({ ...p, best: best.slot, extra: p.d - best.d }));
  });
  pairs.sort((a, b) => a.d - b.d);
  const slotOf = new Map<number, number>();
  const taken = new Set<number>();
  for (const p of pairs) {
    if (slotOf.has(p.rgb) || taken.has(p.slot) || p.extra > SEPARATE_MAX_EXTRA) continue;
    slotOf.set(p.rgb, p.slot);
    taken.add(p.slot);
  }
  for (const p of pairs) if (!slotOf.has(p.rgb)) slotOf.set(p.rgb, p.best);
  if (separateNeighbours) {
    for (let i = 1; i < threads.length; i++) {
      const [a, b] = [threads[i - 1], threads[i]];
      const slot = slotOf.get(a)!;
      if (a === b || slotOf.get(b) !== slot) continue;
      // the better match (earlier in the sorted pairs) keeps the slot
      const moves = pairs.find((p) => p.slot === slot && (p.rgb === a || p.rgb === b))!.rgb === a ? b : a;
      const free = pairs.find((p) => p.rgb === moves && ![...slotOf.values()].includes(p.slot));
      if (free) slotOf.set(moves, free.slot);
    }
  }
  return threads.map((rgb) => slotOf.get(rgb)!);
}

/** The plan with every thread swapped for its Janome chart colour. The JEF
 *  writer (pyembroidery) looks slots up itself with the RGB formula above; an
 *  exact chart colour is the one input it cannot get wrong. */
export function snapPlanToJef(plan: StitchPlan): StitchPlan {
  const slots = chartSlots(plan.blocks.map((b) => b.rgb), JEF_PALETTE, { separateNeighbours: true });
  return {
    ...plan,
    blocks: plan.blocks.map((b, i) => {
      const [r, g, bl] = JEF_PALETTE[slots[i]]!;
      return { ...b, rgb: (r << 16) | (g << 8) | bl };
    }),
  };
}

/** Offset of the colour count in a PEC block; one slot byte per thread follows. */
const PEC_COLOR_COUNT_AT = 48;

/** Rewrite the PEC slots of a PES file written by pyembroidery (version 6),
 *  whose exact thread list machines that sew from the PEC block never read. */
export function fixPecSlots(pes: Uint8Array, threads: readonly number[]): Uint8Array {
  const at = new DataView(pes.buffer, pes.byteOffset, pes.byteLength).getUint32(8, true) + PEC_COLOR_COUNT_AT;
  if (threads.length === 0 || pes[at] !== threads.length - 1) return pes;
  const out = pes.slice();
  out.set(chartSlots(threads, PEC_PALETTE), at + 1);
  return out;
}
