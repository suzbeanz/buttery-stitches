import { getPyodide, type LoadStage, type PyodideInterface } from "../pyodide/loader";
import { workerAvailable, exportViaWorker, importViaWorker } from "../pyodide/workerClient";
import { encodeDst, encodeT01 } from "./native/dst";
import { decodeTernaryPlan } from "./native/ternary-decode";
import { encodePes, splitBlocksAtStops } from "./native/pes";
import { fixPecSlots, snapPlanToJef } from "../thread/machineCharts";
import { encodeExp } from "./native/exp";
import embroideryPy from "./embroidery.py?raw";
import type { Project, ThreadColor } from "../../types/project";
import { mmToTenths } from "../units";
import { designFor, MIN_PENETRATION_SPACING, type EngineStitch } from "../engine";
import { zipStore } from "../zip";

/**
 * Export pipeline: turn the engine's design into embroidery file bytes via
 * pyembroidery in Pyodide, then download. The plan is the only boundary to
 * Python and is built from the same `generateDesign` output that drives the
 * on-canvas simulator, so preview and file always agree.
 */

export const EMB_FORMATS = ["pes", "dst", "jef", "exp", "vp3", "tbf", "t01", "xxx", "u01"] as const;
export type EmbFormat = (typeof EMB_FORMATS)[number];

/** Most compatible PES first; #PES0060 carries richer color data. */
export const PES_VERSIONS = [1, 6] as const;
export type PesVersion = (typeof PES_VERSIONS)[number];

/** One command in 1/10 mm units: stitch, jump, trim, or machine stop. */
export type PlanCmd =
  | ["s", number, number]
  | ["j", number, number]
  | ["t"]
  | ["stop"];

/** One thread color and its command stream. Optional thread metadata rides
 *  along so formats that store thread records (VP3; DST/PES headers indirectly)
 *  can write real names/brands/codes instead of blanks. */
export interface PlanBlock {
  rgb: number;
  cmds: PlanCmd[];
  /** Thread display name (e.g. "Kelly Green"). */
  threadName?: string;
  /** Thread brand line (e.g. "Madeira Polyneon"). */
  threadBrand?: string;
  /** Thread catalog number (e.g. "1651"). */
  threadCode?: string;
}

export interface StitchPlan {
  blocks: PlanBlock[];
  /** Design name — written into format headers that carry one (DST `LA:`,
   *  PES/PEC `LA:`, pyembroidery metadata for the Python-path writers). */
  name?: string;
}

/** Pack a ThreadColor's rgb triple into a single 0xRRGGBB integer. */
export function packRgb(color: ThreadColor): number {
  const [r, g, b] = color.rgb;
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

/**
 * Convert an engine design into a color-blocked plan in 1/10 mm units.
 * Consecutive same-color stitches share a block; a color change starts a new
 * block (the exporter trims + color-changes between blocks).
 */
export function planFromDesign(
  design: EngineStitch[],
  colors: ThreadColor[],
): StitchPlan {
  const colorById = new Map(colors.map((c) => [c.id, c]));
  const blocks: PlanBlock[] = [];
  let current: PlanBlock | null = null;
  let currentColor: string | null = null;

  design.forEach((s) => {
    // Belt-and-suspenders: never let a non-finite coordinate reach the file
    // (it would become int(NaN) in pyembroidery and fail the export opaquely).
    // The engine shouldn't produce these, but a malformed import might.
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) return;
    const startsBlock = s.colorId !== currentColor;
    if (startsBlock) {
      const color = colorById.get(s.colorId);
      current = { rgb: color ? packRgb(color) : 0, cmds: [] };
      // Thread metadata (when the palette carries it) so thread-record formats
      // (VP3) export real names/brands/codes, not blanks.
      if (color?.name) current.threadName = color.name;
      if (color?.brand) current.threadBrand = color.brand;
      if (color?.code) current.threadCode = color.code;
      blocks.push(current);
      currentColor = s.colorId;
    }
    // A machine STOP (appliqué pause) rides after the point already stitched —
    // emit the STOP command, not another penetration.
    if (s.stop) {
      current!.cmds.push(["stop"]);
      return;
    }
    // A within-color trim (the color-change trim is implied by the block
    // boundary, so skip it on the first event of a block).
    if (s.trim && !startsBlock) current!.cmds.push(["t"]);
    const x = mmToTenths(s.x);
    const y = mmToTenths(s.y);
    current!.cmds.push(s.jump ? ["j", x, y] : ["s", x, y]);
  });

  // Anchor the design at the origin (bounding-box MIN → 0,0) so the stitch stream
  // occupies [0..w]×[0..h], all-positive. This matches what professional PES files
  // do (verified against reference frog/hotdog files, whose stitch bounds start at
  // (0,0)); the machine then positions/centers it the same way it does those. This
  // is NOT origin-CENTERING (which subtracts the centre and yields negative coords
  // the machine clamps to the hoop edge) — it subtracts the MIN, so min is exactly 0.
  // Then re-enforce the jam-safety floor in the ROUNDED domain: the engine's
  // enforceMinSpacing ran in mm, but each endpoint just rounded independently by
  // up to ±0.05 mm, so a pair sitting right at the 0.3 mm floor can land 0.2 mm
  // apart in the file. This is the last gate before bytes.
  return { blocks: enforceMinSpacingTenths(anchorBlocks(blocks)) };
}

/** Jam-safety floor in file units (1/10 mm) — same floor as the engine's
 *  final mm-domain gate. */
const MIN_SPACING_TENTHS = mmToTenths(MIN_PENETRATION_SPACING);

/**
 * Tenths-domain re-run of the engine's `enforceMinSpacing`, with identical
 * semantics: within a contiguous stitch run (no jump/trim/stop between), drop an
 * INTERIOR penetration that lands closer than the floor to the previous kept
 * one. The first point of a run and the last point before any boundary are
 * always kept — coverage and endpoints are preserved; only rounding-created
 * pile-ups (double punches → thread nest → needle break) are thinned.
 */
export function enforceMinSpacingTenths(blocks: PlanBlock[]): PlanBlock[] {
  return blocks.map((b) => {
    const cmds: PlanCmd[] = [];
    for (let i = 0; i < b.cmds.length; i++) {
      const c = b.cmds[i];
      if (c[0] !== "s") {
        cmds.push(c); // jumps/trims/stops are boundaries and always kept
        continue;
      }
      const prev = cmds[cmds.length - 1];
      const next = b.cmds[i + 1];
      const interior =
        prev !== undefined &&
        prev[0] === "s" && // previous kept event is a real penetration
        next !== undefined &&
        next[0] === "s" && // never drop the last real point before a boundary
        Math.hypot(c[1] - prev[1], c[2] - prev[2]) < MIN_SPACING_TENTHS;
      if (interior) continue;
      cmds.push(c);
    }
    return { ...b, cmds };
  });
}

/** Translate every coordinate-bearing command so the design's bounding-box MIN is
 *  at (0,0) — the all-positive, origin-anchored layout professional PES files use.
 *  Trims/stops carry no coordinate and pass through. */
export function anchorBlocks(blocks: PlanBlock[]): PlanBlock[] {
  let minX = Infinity, minY = Infinity;
  for (const b of blocks) {
    for (const c of b.cmds) {
      if (c[0] !== "s" && c[0] !== "j") continue;
      if (c[1] < minX) minX = c[1];
      if (c[2] < minY) minY = c[2];
    }
  }
  if (!Number.isFinite(minX) || (minX === 0 && minY === 0)) return blocks;
  return blocks.map((b) => ({
    ...b,
    cmds: b.cmds.map((c) => (c[0] === "s" || c[0] === "j" ? [c[0], c[1] - minX, c[2] - minY] : c)),
  }));
}

/** Translate a plan so its bounding-box CENTRE is at (0,0). DST, EXP and
 *  T01 store moves relative to the needle's start, and commercial files start
 *  at the design centre — an operator centres the needle in the hoop and
 *  presses start. Corner-anchored, every design landed 35–40mm off centre on
 *  a Tajima-style machine. (PES stays corner-anchored: Brother machines
 *  centre a PES themselves, and pro PES files are laid out all-positive.) */
export function centerPlan(plan: StitchPlan): StitchPlan {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of plan.blocks)
    for (const c of b.cmds) {
      if (c[0] !== "s" && c[0] !== "j") continue;
      if (c[1] < minX) minX = c[1];
      if (c[1] > maxX) maxX = c[1];
      if (c[2] < minY) minY = c[2];
      if (c[2] > maxY) maxY = c[2];
    }
  if (!Number.isFinite(minX)) return plan;
  const dx = Math.round((minX + maxX) / 2), dy = Math.round((minY + maxY) / 2);
  if (dx === 0 && dy === 0) return plan;
  return {
    ...plan,
    blocks: plan.blocks.map((b) => ({
      ...b,
      cmds: b.cmds.map((c) => (c[0] === "s" || c[0] === "j" ? [c[0], c[1] - dx, c[2] - dy] : c)),
    })),
  };
}

/**
 * Largest single stitch/jump delta a format tolerates, in 1/10 mm. DST and EXP
 * use Tajima ternary encoding capped at 12.1 mm (121 units); the binary-coded
 * formats tolerate ~12.7 mm. Anything longer is silently reinterpreted by the
 * machine as a jump/trim ("invisible embroidery"), so we split it ourselves.
 */
export const MAX_STITCH_TENTHS: Record<EmbFormat, number> = {
  dst: 121,
  exp: 121,
  pes: 127,
  jef: 127,
  vp3: 127,
  // T01 is the DST record encoding (ternary, ±121) without the text header.
  t01: 121,
  // Barudan TBF records are signed bytes: ±127.
  tbf: 127,
  // Singer XXX and Barudan U01 store signed-byte deltas: ±127.
  xxx: 127,
  u01: 127,
};

/**
 * Subdivide any stitch or jump longer than the format's maximum into equal
 * sub-moves (deterministic; ≤ max each). Trims carry no coordinate, so they pass
 * through untouched. Splitting is per block — a color change resets the cursor,
 * and the exporter handles the inter-block connector itself.
 */
export function splitPlanForFormat(plan: StitchPlan, format: EmbFormat): StitchPlan {
  const max = MAX_STITCH_TENTHS[format];
  const blocks = plan.blocks.map((b) => {
    const cmds: PlanCmd[] = [];
    let px = 0;
    let py = 0;
    let have = false;
    for (const cmd of b.cmds) {
      if (cmd[0] === "t" || cmd[0] === "stop") {
        cmds.push(cmd); // no coordinate to split
        continue;
      }
      const [kind, x, y] = cmd;
      if (have) {
        const dx = x - px;
        const dy = y - py;
        const dist = Math.hypot(dx, dy);
        if (dist > max) {
          const n = Math.ceil(dist / max);
          for (let i = 1; i < n; i++) {
            cmds.push([kind, Math.round(px + (dx * i) / n), Math.round(py + (dy * i) / n)]);
          }
        }
      }
      cmds.push([kind, x, y]);
      px = x;
      py = y;
      have = true;
    }
    return { ...b, cmds };
  });
  return { ...plan, blocks };
}

/** Build a plan directly from a project (runs the stitch engine). */
export function planFromProject(project: Project): StitchPlan {
  return planFromDesign(designFor(project), project.colors);
}

/** Total penetrations (excludes jumps) in a plan — handy for UI/feedback. */
export function planStitchCount(plan: StitchPlan): number {
  return plan.blocks.reduce(
    (n, b) => n + b.cmds.filter((c) => c[0] === "s").length,
    0,
  );
}

let pythonLoaded = false;
async function ensurePython(pyodide: PyodideInterface): Promise<void> {
  if (pythonLoaded) return;
  await pyodide.runPythonAsync(embroideryPy);
  pythonLoaded = true;
}

export interface ExportOptions {
  format: EmbFormat;
  pesVersion?: PesVersion;
  /** Design name for format headers (DST/PEC `LA:` etc.). Overrides
   *  `plan.name`; falls back to it, then to the writers' "Untitled". */
  label?: string;
  onStage?: (stage: LoadStage) => void;
}

/** Build the embroidery file bytes for a plan. Loads Pyodide on first use. */
// Exports share Pyodide globals (__plan_json/__fmt), so two overlapping calls
// would clobber each other's plan. Serialize them through a single chain.
let exportChain: Promise<unknown> = Promise.resolve();

export async function exportToBytes(
  plan: StitchPlan,
  { format, pesVersion = 1, label, onStage }: ExportOptions,
): Promise<Uint8Array> {
  // The design name every writer stamps into its header (when the format has
  // one). Explicit option wins; the plan can carry its own; writers default
  // to "Untitled" and sanitize/truncate per format.
  const name = label ?? plan.name;
  // Native, runtime-free path for DST (universal format). No Pyodide download —
  // works on memory-constrained mobile browsers where the Python runtime fails.
  // Validated sew-equivalent to pyembroidery (scripts/oracle-dst.ts). Appliqué
  // STOPs encode as colour-change records, the reference DST convention.
  if (format === "dst") {
    onStage?.("ready");
    return encodeDst(splitPlanForFormat(centerPlan(plan), "dst"), { label: name });
  }

  // Native PES version 1 — the format the user's Brother machine reads. Same
  // motivation as DST: no Pyodide download on memory-constrained phones.
  // Validated functionally equivalent to pyembroidery's write_pes(...,{"version":1})
  // (scripts/oracle-pes.ts — stitches + colors gate the check). Appliqué STOPs
  // encode as a colour change to the same thread (byte-identical to the
  // reference). v6 stays on the Python path.
  if (format === "pes" && pesVersion === 1) {
    onStage?.("ready");
    return encodePes(splitPlanForFormat(plan, "pes"), { label: name });
  }

  // Native EXP (Melco) — always: a headerless 2-byte record stream, validated
  // sew-equivalent to pyembroidery's write_exp. STOPs encode as colour changes.
  if (format === "exp") {
    onStage?.("ready");
    return encodeExp(splitPlanForFormat(centerPlan(plan), "exp"));
  }

  // Native T01 — always: pyembroidery 1.5.1 has no T01 writer, and the format
  // is the DST record stream without the header (our DST records are validated
  // byte-identical to the reference implementation). STOPs encode as the
  // DST-family color-change pause.
  if (format === "t01") {
    onStage?.("ready");
    return encodeT01(splitPlanForFormat(centerPlan(plan), "t01"));
  }

  // Split any over-long stitch/jump for the target format before serializing,
  // so the machine never silently turns a long stitch into a jump/trim. The
  // plan JSON carries the design name to the Python-path writers (pyembroidery
  // metadata) — no separate channel needed through the worker protocol.
  const split = { ...splitPlanForFormat(plan, format), name };
  const safe = format === "jef" ? snapPlanToJef(split) : split;
  const finish = (bytes: Uint8Array) =>
    format === "pes" ? fixPecSlots(bytes, splitBlocksAtStops(safe).blocks.map((b) => b.rgb)) : bytes;

  // Preferred: run Pyodide in a WORKER, so the multi-second first load (CDN
  // download + WASM compile + wheel install) and the encode itself never
  // freeze the page. Falls back to the legacy main-thread path only when a
  // worker can't run at all in this embedder.
  if (workerAvailable()) {
    try {
      return finish(await exportViaWorker(JSON.stringify(safe), format, pesVersion, onStage));
    } catch (err) {
      if (!(err instanceof Error && err.message === "worker-unavailable")) throw err;
    }
  }

  const run = exportChain.then(async () => {
    const pyodide = await getPyodide(onStage);
    await ensurePython(pyodide);
    pyodide.globals.set("__plan_json", JSON.stringify(safe));
    pyodide.globals.set("__fmt", format);
    pyodide.globals.set("__pes_version", pesVersion);

    const result = (await pyodide.runPythonAsync(
      `export_bytes(__plan_json, __fmt, __pes_version)`,
    )) as { toJs: () => Uint8Array; destroy: () => void };

    // destroy() in finally so the PyProxy can't leak if toJs() throws.
    try {
      return finish(result.toJs());
    } finally {
      result.destroy();
    }
  });
  // Keep the chain alive even if this export rejects, so a failure doesn't
  // permanently wedge later exports.
  exportChain = run.catch(() => undefined);
  return run;
}

/**
 * Export the plan to several formats at once and bundle them into a single .zip
 * (STORE mode). Each file is generated through the same serialized chain as a
 * single export, so it's just as safe — handy for sending a design to a shop in
 * every machine format in one click.
 */
export async function exportBundle(
  plan: StitchPlan,
  formats: readonly EmbFormat[],
  { pesVersion = 1, onStage, baseName = "buttery-stitches" }: {
    pesVersion?: PesVersion;
    onStage?: (stage: LoadStage) => void;
    baseName?: string;
  } = {},
): Promise<Uint8Array> {
  const entries: { name: string; data: Uint8Array }[] = [];
  for (const format of formats) {
    const data = await exportToBytes(plan, { format, pesVersion, label: baseName, onStage });
    entries.push({ name: `${baseName}.${format}`, data });
  }
  return zipStore(entries);
}

/** A design read back from an embroidery file: color blocks of contiguous stitch
 *  RUNS, in 1/10 mm units (mirrors the export plan shape). */
export interface ImportedPlan {
  blocks: { rgb: number; runs: [number, number][][] }[];
}

/** Hard ceiling on an imported file's size. Real embroidery files are well under
 *  1 MB (the largest commercial designs run a few hundred KB); a crafted
 *  multi-megabyte file could exhaust the WASM heap / crash the tab while
 *  pyembroidery expands it into stitch lists. 16 MB is generous headroom. */
export const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

/** Read an embroidery file's bytes into an {@link ImportedPlan} via pyembroidery.
 *  Serialized through the same chain as exports so they never clobber globals. */
export async function importDesignBytes(
  bytes: Uint8Array,
  format: EmbFormat,
  onStage?: (stage: LoadStage) => void,
): Promise<ImportedPlan> {
  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new Error(
      `This file is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB — embroidery files are far smaller. It may be corrupt or not an embroidery file.`,
    );
  }
  // DST and T01 decode natively (the Tajima ternary family) — instant, no
  // Pyodide download, works offline and on memory-constrained mobile.
  if (format === "dst" || format === "t01") {
    onStage?.("ready");
    return decodeTernaryPlan(bytes);
  }
  if (workerAvailable()) {
    try {
      const json = await importViaWorker(bytes, format, onStage);
      return JSON.parse(json) as ImportedPlan;
    } catch (err) {
      if (!(err instanceof Error && err.message === "worker-unavailable")) throw err;
    }
  }

  const run = exportChain.then(async () => {
    const pyodide = await getPyodide(onStage);
    await ensurePython(pyodide);
    pyodide.globals.set("__import_bytes", bytes);
    pyodide.globals.set("__import_fmt", format);
    const json = (await pyodide.runPythonAsync(
      `import_design(__import_bytes, __import_fmt)`,
    )) as string;
    return JSON.parse(json) as ImportedPlan;
  });
  exportChain = run.catch(() => undefined);
  return run;
}

/**
 * Turn a raw export failure (a Pyodide load error, a multi-line Python traceback,
 * a network blip) into one friendly sentence for the user. Pure, so it's unit
 * tested; the UI shows the result instead of a raw stack trace.
 */
export function friendlyExportError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const low = raw.toLowerCase();
  if (low.includes("failed to fetch") || low.includes("networkerror") || low.includes("micropip"))
    return "Couldn't download the export engine. Check your connection and try again.";
  if (low.includes("pyodide") || low.includes("loadpyodide") || low.includes("runtime script"))
    return "Couldn't load the export engine. Check your connection and try again.";
  if (low.includes("traceback") || low.includes("write_") || low.includes("embpattern") || low.includes("pyembroidery"))
    return "Sorry — this design couldn't be written to that format. Please report it if it keeps happening.";
  // Fallback: the last non-empty line (Python puts the real message last), capped.
  const line = raw.split("\n").map((s) => s.trim()).filter(Boolean).pop() ?? "Unknown error";
  return line.length > 160 ? line.slice(0, 157) + "…" : line;
}

/** Trigger a browser download of raw bytes. */
export function downloadBytes(
  bytes: Uint8Array,
  filename: string,
  mime = "application/octet-stream",
): void {
  const blob = new Blob([bytes.slice()], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Convenience: build + download in one call. */
export async function exportAndDownload(
  plan: StitchPlan,
  filename: string,
  options: ExportOptions,
): Promise<void> {
  // The downloaded file's base name is the design's identity — stamp it into
  // the format headers too (machine panels show LA:, not the filename).
  const base = filename.replace(/\.[a-z0-9]+$/i, "");
  const bytes = await exportToBytes(plan, { ...options, label: options.label ?? base });
  const name = filename.toLowerCase().endsWith(`.${options.format}`)
    ? filename
    : `${filename}.${options.format}`;
  downloadBytes(bytes, name);
}
