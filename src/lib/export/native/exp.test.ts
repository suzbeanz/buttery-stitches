import { describe, it, expect } from "vitest";
import { encodeExp, decodeExp, EXP_MAX_DELTA } from "./exp";
import { encodePes, splitBlocksAtStops } from "./pes";
import { encodeDst } from "./dst";
import { decodeTernaryPlan } from "./ternary-decode";
import { splitPlanForFormat, type StitchPlan, type PlanCmd } from "../index";

const sq = (cx: number, cy: number, r: number): PlanCmd[] => [
  ["s", cx - r, cy - r], ["s", cx + r, cy - r], ["s", cx + r, cy + r], ["s", cx - r, cy + r], ["s", cx - r, cy - r],
];

const stitchesOf = (cmds: PlanCmd[]) => cmds.filter((c) => c[0] === "s").map((c) => `${c[1]},${c[2]}`);

describe("native EXP writer", () => {
  it("round-trips every stitch penetration exactly", () => {
    const plan: StitchPlan = { blocks: [{ rgb: 0xff0000, cmds: [...sq(0, 0, 50), ["j", 300, 300], ...sq(300, 300, 40)] }] };
    const back = decodeExp(encodeExp(plan));
    expect(stitchesOf(back)).toEqual(stitchesOf(plan.blocks[0].cmds));
  });

  it("splits long moves so no record exceeds ±127 (0x80 is reserved)", () => {
    const plan = splitPlanForFormat({ blocks: [{ rgb: 0, cmds: [["s", 0, 0], ["s", 1000, -700], ["j", -900, 400], ["s", -800, 400]] }] }, "exp");
    const bytes = encodeExp(plan);
    const back = decodeExp(bytes);
    let px = 0, py = 0;
    for (const c of back) {
      if (c[0] !== "s" && c[0] !== "j") continue;
      expect(Math.abs(c[1] - px)).toBeLessThanOrEqual(EXP_MAX_DELTA);
      expect(Math.abs(c[2] - py)).toBeLessThanOrEqual(EXP_MAX_DELTA);
      px = c[1];
      py = c[2];
    }
    expect(back.at(-1)).toEqual(["s", -800, 400]);
  });

  it("writes trim + colour change between threads, and a bare pause for an appliqué STOP", () => {
    const plan: StitchPlan = {
      blocks: [
        { rgb: 0xff0000, cmds: [...sq(0, 0, 30), ["stop"], ...sq(0, 0, 30)] },
        { rgb: 0x0000ff, cmds: sq(200, 0, 30) },
      ],
    };
    const ops = decodeExp(encodeExp(plan)).filter((c) => c[0] === "t" || c[0] === "stop").map((c) => c[0]);
    // STOP keeps the thread attached (no trim); the thread change cuts first.
    expect(ops).toEqual(["stop", "t", "stop"]);
  });
});

describe("appliqué STOPs on the native DST / PES paths", () => {
  const plan: StitchPlan = {
    blocks: [
      { rgb: 0xcc2020, cmds: [...sq(0, 0, 100), ["stop"], ...sq(0, 0, 100), ["t"], ["stop"]] },
      { rgb: 0x2050c0, cmds: sq(400, 0, 100) },
    ],
  };

  it("PES splits each STOP into a same-thread colour change", () => {
    const split = splitBlocksAtStops(plan);
    expect(split.blocks.map((b) => b.rgb)).toEqual([0xcc2020, 0xcc2020, 0xcc2020, 0x2050c0]);
    expect(split.blocks.flatMap((b) => b.cmds).some((c) => c[0] === "stop")).toBe(false);
    expect(() => encodePes(splitPlanForFormat(plan, "pes"))).not.toThrow();
  });

  it("DST encodes STOPs as colour-change records and keeps every stitch", () => {
    const bytes = encodeDst(splitPlanForFormat(plan, "dst"));
    const header = new TextDecoder().decode(bytes.slice(0, 512));
    expect(header).toMatch(/CO:\s*3\r/); // 2 stops + 1 thread change
    // Each pause reads back as a block boundary and every stitch survives. The
    // second STOP sits right before the thread change, so the (empty) segment
    // between them is dropped on import: 3 sewn blocks.
    const decoded = decodeTernaryPlan(bytes);
    expect(decoded.blocks.length).toBe(3);
    const sewn = decoded.blocks.flatMap((b) => b.runs).reduce((n, r) => n + r.length, 0);
    expect(sewn).toBeGreaterThanOrEqual(plan.blocks.flatMap((b) => b.cmds).filter((c) => c[0] === "s").length);
  });
});
