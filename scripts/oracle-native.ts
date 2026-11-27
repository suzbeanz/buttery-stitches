/**
 * Native-writer oracle — step 1 (vite-node): encode representative plans
 * (squares, thread changes, long moves, appliqué STOPs, and a real engine
 * project with appliqué + cross-stitch) with the native EXP/PES/DST writers.
 * Step 2 (CPython, `pip install pyembroidery==1.5.1`) writes the same split
 * plans with pyembroidery and compares the read-back penetrations, trims,
 * colour changes/stops and thread counts:
 *
 *   OUT=/tmp/native.json npx vite-node scripts/oracle-native.ts && python3 scripts/oracle-native.py /tmp/native.json
 */
import { writeFileSync } from "node:fs";
import { encodeExp } from "../src/lib/export/native/exp";
import { encodePes } from "../src/lib/export/native/pes";
import { encodeDst } from "../src/lib/export/native/dst";
import { splitPlanForFormat, planFromProject } from "../src/lib/export/index";
import { createEmptyProject } from "../src/lib/project";
const sq = (cx: number, cy: number, r: number): any[] => [["s", cx - r, cy - r], ["s", cx + r, cy - r], ["s", cx + r, cy + r], ["s", cx - r, cy + r], ["s", cx - r, cy - r]];
const rect = (id: string, x: number, y: number, w: number, h: number, colorId: string, params: any) => ({ id, name: id, type: "fill", colorId, visible: true, params,
  paths: [[{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]] });
const project: any = { ...createEmptyProject(), widthMm: 100, heightMm: 100,
  colors: [{ id: "a", rgb: [200, 30, 30] }, { id: "b", rgb: [30, 60, 200] }],
  objects: [rect("ap", 10, 10, 30, 20, "a", { applique: true }), rect("f", 50, 50, 25, 15, "b", {}), rect("x", 10, 60, 20, 20, "a", { fillStyle: "cross" })] };
const plans: any[] = [
  { name: "square", plan: { blocks: [{ rgb: 0x2050c0, cmds: sq(0, 0, 200) }] } },
  { name: "two colors + trim", plan: { blocks: [{ rgb: 0xcc2020, cmds: [...sq(-300, 0, 150), ["t"]] }, { rgb: 0x2050c0, cmds: sq(300, 0, 150) }] } },
  { name: "long + jump", plan: { blocks: [{ rgb: 0x10a020, cmds: [["s", 0, 0], ["s", 1500, 0], ["j", 2500, 900], ["s", 2600, 1000], ["s", 2700, 900]] }] } },
  { name: "stop mid-block", plan: { blocks: [{ rgb: 0xcc2020, cmds: [...sq(0, 0, 100), ["t"], ["stop"], ...sq(400, 0, 100)] }] } },
  { name: "stop at block end", plan: { blocks: [{ rgb: 0xcc2020, cmds: [...sq(0, 0, 100), ["t"], ["stop"]] }, { rgb: 0x2050c0, cmds: sq(400, 0, 100) }] } },
  { name: "engine appliqué project", plan: planFromProject(project) },
];
const out = plans.map(({ name, plan }) => ({ name, split: { exp: splitPlanForFormat(plan, "exp"), pes: splitPlanForFormat(plan, "pes"), dst: splitPlanForFormat(plan, "dst") },
  exp: Array.from(encodeExp(splitPlanForFormat(plan, "exp"))),
  pes: Array.from(encodePes(splitPlanForFormat(plan, "pes"))),
  dst: Array.from(encodeDst(splitPlanForFormat(plan, "dst"))) }));
writeFileSync(process.env.OUT!, JSON.stringify(out));
