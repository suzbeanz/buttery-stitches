import { describe, it, expect } from "vitest";
import { chartSlots, fixPecSlots, snapPlanToJef, JEF_PALETTE, PEC_PALETTE, threadColorDistance } from "./machineCharts";
import { BUTTERY_STANDARD } from "./catalog";
import { encodePes } from "../export/native/pes";
import type { StitchPlan } from "../export";

const pack = ([r, g, b]: readonly number[]) => (r << 16) | (g << 8) | b;
const thread = (name: string) => pack(BUTTERY_STANDARD.threads.find((t) => t.name === name)!.rgb);
const pec = (...names: string[]) => chartSlots(names.map(thread), PEC_PALETTE);
const jef = (...names: string[]) => chartSlots(names.map(thread), JEF_PALETTE);
const plan = (...rgbs: number[]): StitchPlan => ({
  blocks: rgbs.map((rgb, i) => ({ rgb, cmds: [["s", 0, i * 30], ["s", 40, i * 30], ["s", 80, i * 30]] })),
});

describe("threadColorDistance", () => {
  it("weighs lightness at half, is zero for equal colours and symmetric", () => {
    // black→white differs in lightness only: 100 at 1:1, 50 at 2:1
    expect(threadColorDistance([0, 0, 0], [255, 255, 255])).toBeCloseTo(50, 1);
    expect(threadColorDistance([120, 40, 200], [120, 40, 200])).toBe(0);
    expect(threadColorDistance([200, 30, 40], [30, 90, 160])).toBeCloseTo(threadColorDistance([30, 90, 160], [200, 30, 40]), 9);
  });
});

describe("chartSlots", () => {
  it("our everyday threads get the Brother slot of their own colour", () => {
    // were: Olive Green, Dark Gray, Dark Gray, Dark Gray, Applique
    expect(pec("Black")).toEqual([20]); // Black
    expect(pec("Navy")).toEqual([21]); // Ultramarine
    expect(pec("Coffee")).toEqual([24]); // Dark Brown
    expect(pec("Pine")).toEqual([44]); // Deep Green
    expect(pec("Blush")).toEqual([57]); // Flesh Pink
  });
  it("…and the Janome one", () => {
    expect(jef("Black")).toEqual([1]);
    expect(jef("White")).toEqual([2]);
    expect(jef("Navy")).toEqual([30]); // Navy Blue
  });
  it("chart-exact colours map to themselves", () => {
    for (const chart of [PEC_PALETTE, JEF_PALETTE])
      chart.forEach((c, i) => c && expect(chartSlots([pack(c)], chart)).toEqual([i]));
  });
  it("never picks the Applique slot, even for its exact colour", () => {
    expect(chartSlots([0xffc8c8], PEC_PALETTE)).toEqual([57]);
  });
  it("sewing order does not decide who gets a colour", () => {
    const [a, b, c] = pec("Charcoal", "Black", "Coffee");
    expect(pec("Coffee", "Charcoal", "Black")).toEqual([c, a, b]);
    expect(new Set([a, b, c]).size).toBe(3);
  });
  it("neighbours can be kept apart, and a repeated thread keeps its slot", () => {
    const [black, slate, charcoal] = ["Black", "Slate Gray", "Charcoal"].map(thread);
    const order = [black, slate, charcoal, slate];
    const shared = chartSlots(order, JEF_PALETTE);
    expect(shared[1]).toBe(shared[2]);
    const apart = chartSlots(order, JEF_PALETTE, { separateNeighbours: true });
    expect(new Set(apart).size).toBe(3);
    expect(apart[1]).toBe(apart[3]);
  });
});

describe("the slots reach the files", () => {
  const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset).getUint32(o, true);
  const slotsOf = (b: Uint8Array) => {
    const at = u32(b, 8) + 48;
    return [...b.slice(at + 1, at + 2 + b[at])];
  };
  it("PES v1: header slots", () => {
    expect(slotsOf(encodePes(plan(thread("Black"), thread("Navy"))))).toEqual([20, 21]);
  });
  it("PES v6: only the slot bytes are rewritten; an unexpected count is left alone", () => {
    const wrong = encodePes(plan(pack(PEC_PALETTE[50]!), pack(PEC_PALETTE[23]!)));
    const fixed = fixPecSlots(wrong, [thread("Black"), thread("Navy")]);
    expect(slotsOf(fixed)).toEqual([20, 21]);
    expect(fixed.filter((v, i) => v !== wrong[i])).toHaveLength(2);
    expect(fixPecSlots(wrong, [thread("Black")])).toBe(wrong);
  });
  it("JEF: blocks carry exact chart colours, stitches untouched", () => {
    const p = plan(thread("Black"), thread("Navy"));
    const snapped = snapPlanToJef(p);
    expect(snapped.blocks.map((b) => b.rgb)).toEqual([0x000000, pack(JEF_PALETTE[30]!)]);
    expect(snapped.blocks.map((b) => b.cmds)).toEqual(p.blocks.map((b) => b.cmds));
  });
});
