import type { PlanCmd, StitchPlan } from "../index";

/**
 * Native Melco EXP writer — pure TypeScript, no Pyodide/Python runtime.
 *
 * EXP is a headerless stream of 2-byte records. A plain stitch is one signed
 * byte each for dx, dy in 1/10 mm (Y points UP, so dy is negated). A record
 * whose first byte is 0x80 is a control code, followed by two argument bytes:
 *
 *   80 04 dx dy   jump (needle-up move)
 *   80 80 07 00   trim
 *   80 01 00 00   colour change — also the machine STOP / appliqué pause,
 *                 since EXP has no separate stop opcode
 *
 * Because 0x80 (= −128) introduces a control code, every delta stays within
 * ±127; longer moves are split into equal pieces (all jumps, or jumps then a
 * final stitch). EXP carries no colour table — threads are the operator's
 * choice at the machine.
 *
 * Validated sew-equivalent to pyembroidery 1.5.1's write_exp (same stitch
 * penetrations, trims and colour changes on read-back) — see exp.test.ts and
 * scripts/oracle-exp.py.
 */

/** Largest delta one record can carry (0x80 is reserved for control codes). */
export const EXP_MAX_DELTA = 127;

export function encodeExp(plan: StitchPlan): Uint8Array {
  const out: number[] = [];
  let cx = 0;
  let cy = 0;
  let trimmed = true; // nothing to cut before the first stitch

  const rec = (dx: number, dy: number) => out.push(dx & 0xff, -dy & 0xff);
  const trim = () => {
    if (trimmed) return;
    out.push(0x80, 0x80, 0x07, 0x00);
    trimmed = true;
  };
  const colorChange = (cut: boolean) => {
    // A thread change cuts first; an appliqué STOP keeps the thread attached
    // so the tackdown continues from the same point (as the reference does).
    if (cut) trim();
    out.push(0x80, 0x01, 0x00, 0x00);
  };
  const moveTo = (tx: number, ty: number, stitch: boolean) => {
    const dx = Math.round(tx) - cx;
    const dy = Math.round(ty) - cy;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / EXP_MAX_DELTA));
    const x0 = cx;
    const y0 = cy;
    for (let i = 1; i <= n; i++) {
      const sx = x0 + Math.round((dx * i) / n);
      const sy = y0 + Math.round((dy * i) / n);
      const isStitch = stitch && i === n;
      if (!isStitch) out.push(0x80, 0x04);
      rec(sx - cx, sy - cy);
      cx = sx;
      cy = sy;
    }
    if (stitch) trimmed = false;
  };

  plan.blocks.forEach((block, bi) => {
    if (bi > 0) colorChange(true);
    for (const cmd of block.cmds as PlanCmd[]) {
      switch (cmd[0]) {
        case "t":
          trim();
          break;
        case "stop":
          colorChange(false);
          break;
        case "s":
          moveTo(cmd[1], cmd[2], true);
          break;
        case "j":
          moveTo(cmd[1], cmd[2], false);
          break;
      }
    }
  });
  return Uint8Array.from(out);
}

/** Decode EXP bytes back to absolute commands (1/10 mm, Y down) — used by the
 *  tests to prove the writer round-trips. */
export function decodeExp(bytes: Uint8Array): PlanCmd[] {
  const cmds: PlanCmd[] = [];
  let x = 0;
  let y = 0;
  const s8 = (b: number) => (b > 127 ? b - 256 : b);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    if (bytes[i] === 0x80) {
      const op = bytes[i + 1];
      const a = bytes[i + 2] ?? 0;
      const b = bytes[i + 3] ?? 0;
      i += 2;
      if (op === 0x04) {
        x += s8(a);
        y -= s8(b);
        cmds.push(["j", x, y]);
      } else if (op === 0x80) cmds.push(["t"]);
      else if (op === 0x01) cmds.push(["stop"]);
      continue;
    }
    x += s8(bytes[i]);
    y -= s8(bytes[i + 1]);
    cmds.push(["s", x, y]);
  }
  return cmds;
}
