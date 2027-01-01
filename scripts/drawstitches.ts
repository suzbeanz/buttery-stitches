/**
 * Digitize pictures the way the wizard does and draw the stitches, so a fault
 * can be SEEN: the source, the raw trace sewn, and the same after Clean up.
 *
 *   npm run draw -- out.png bench/testers/pro-knock.svg [more pictures…]
 *   MODE=line | std   force a tracing mode (default: what the wizard detects)
 *   SRC=/other/checkout   draw another version's engine, to compare
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import type { EmbObject, ThreadColor } from "../src/types/project";

const root = path.resolve(process.env.SRC ?? ".");
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const trace: typeof import("../src/lib/trace") = await load("src/lib/trace/index.ts");
const { fixStitchesWithReport }: typeof import("../src/lib/fix") = await load("src/lib/fix.ts");
const { designFor, countStitches }: typeof import("../src/lib/engine") = await load("src/lib/engine/index.ts");
const { createEmptyProject }: typeof import("../src/lib/project") = await load("src/lib/project.ts");

const [out, ...files] = process.argv.slice(2).filter((a) => a !== "--");
if (!out || files.length === 0) throw new Error("usage: npm run draw -- out.png picture.svg [picture.jpg …]");

const MIME: Record<string, string> = { ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
const HOOP = 100;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const page = await browser.newPage();
const rows: { name: string; src: string; panels: { label: string; path: (number | string)[][] }[] }[] = [];

for (const file of files) {
  const src = `data:${MIME[path.extname(file).toLowerCase()]};base64,${fs.readFileSync(file, "base64")}`;
  // (1000 px on the long side, as the wizard loads a picture)
  const px = await page.evaluate(async (url) => {
    const im = new Image();
    im.src = url;
    await im.decode();
    const k = 1000 / Math.max(im.width, im.height);
    const cv = document.createElement("canvas");
    cv.width = Math.round(im.width * k);
    cv.height = Math.round(im.height * k);
    const x = cv.getContext("2d")!;
    x.drawImage(im, 0, 0, cv.width, cv.height);
    const a = x.getImageData(0, 0, cv.width, cv.height).data;
    let s = "";
    for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode(...a.subarray(i, i + 32768));
    return { w: cv.width, h: cv.height, data: btoa(s) };
  }, src);
  const img = { width: px.w, height: px.h, data: new Uint8ClampedArray(Buffer.from(px.data, "base64")) } as unknown as ImageData;
  const mmPerPx = (HOOP / Math.max(px.w, px.h)) * 0.92;
  const opts = { mmPerPx, offsetX: (HOOP - px.w * mmPerPx) / 2, offsetY: (HOOP - px.h * mmPerPx) / 2, removeBackground: true, detail: "balanced" } as const;
  const found = trace.detectLineArt(img);
  const line = process.env.MODE ? process.env.MODE === "line" : found.isLineArt;
  // (the wizard takes its colour count from the line-art detection when that fires)
  const n = line && found.isLineArt ? found.suggestedColors : trace.suggestColorCount(img, 2, 12);
  const res: { colors: ThreadColor[]; objects: EmbObject[] } = line ? trace.livePaintObjects(img, n, opts) : trace.imageDataToObjects(img, n, opts);
  const raw = { ...createEmptyProject(), colors: res.colors, objects: res.objects.filter((o) => !o.suspectedBackground) };
  const cleaned = fixStitchesWithReport(raw);
  const name = path.basename(file);
  console.log(`${name}: ${line ? "line art" : "standard"}, clean up: ${JSON.stringify(cleaned.report)}`);
  const panels = ([["raw", raw], ["clean up", cleaned.project]] as const).map(([label, project]) => {
    const design = designFor(project);
    const rgb = new Map(project.colors.map((c) => [c.id, `rgb(${c.rgb.join(",")})`]));
    console.log(`  ${label}: ${project.colors.length} colours, ${countStitches(design)} stitches, ${design.filter((s) => s.trim).length} trims`);
    for (const o of project.objects) {
      console.log(`    ${o.type} ${rgb.get(o.colorId)} style ${o.params.fillStyle ?? "auto"} rings ${o.paths.length}${o.params.lineArt ? " LINE" : ""}`);
    }
    return { label: `${name} — ${label}`, path: design.map((s) => [s.x, s.y, s.jump || s.trim ? 1 : 0, rgb.get(s.colorId) ?? "#000"]) };
  });
  rows.push({ name, src, panels });
}

const S = 640;
await page.setViewportSize({ width: 3 * S, height: rows.length * S });
await page.setContent(`<style>body{margin:0}canvas{display:block}</style><canvas width="${3 * S}" height="${rows.length * S}"></canvas>`);
await page.evaluate(
  async ({ rows, S, HOOP }) => {
    const g = document.querySelector("canvas")!.getContext("2d")!;
    g.fillStyle = "#cdbeaa"; // fabric: no thread is this colour, so gaps show
    g.fillRect(0, 0, g.canvas.width, g.canvas.height);
    g.lineCap = "round";
    const k = S / HOOP;
    for (const [r, row] of rows.entries()) {
      const im = new Image();
      im.src = row.src;
      await im.decode();
      const f = S / Math.max(im.width, im.height);
      g.drawImage(im, (S - im.width * f) / 2, r * S + (S - im.height * f) / 2, im.width * f, im.height * f);
      for (const [i, panel] of row.panels.entries()) {
        g.setTransform(k, 0, 0, k, (i + 1) * S, r * S);
        for (let j = 1; j < panel.path.length; j++) {
          const [x, y, hop, c] = panel.path[j] as [number, number, number, string];
          const [px, py] = panel.path[j - 1] as [number, number];
          if (hop) continue;
          for (const [w, shade] of [[0.42, 0.25], [0.28, 0]]) {
            g.lineWidth = w;
            g.strokeStyle = c;
            g.beginPath(); g.moveTo(px, py); g.lineTo(x, y); g.stroke();
            if (shade) { g.strokeStyle = `rgba(0,0,0,${shade})`; g.stroke(); }
          }
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.fillStyle = "#b00";
        g.font = "16px sans-serif";
        g.fillText(panel.label, (i + 1) * S + 8, r * S + 20);
      }
    }
  },
  { rows, S, HOOP },
);
await page.screenshot({ path: out });
await browser.close();
console.log(`wrote ${out}`);
