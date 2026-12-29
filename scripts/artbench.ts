/**
 * Digitize every design in bench/art end to end and print one line each:
 * colours, objects, stitches, trims, and how many REAL lines of lettering the
 * Text step found (plus false ones). Compare runs with `diff`.
 *
 *   npm run bench:art                  print, and rewrite bench/art-baseline.txt
 *   npm run bench:art -- owl shield    only designs whose name contains these
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";
import { DESIGNS } from "../bench/art/designs";
import { imageDataToObjects, livePaintObjects, detectLineArt, suggestColorCount } from "../src/lib/trace";
import { detectTextClusters, smallTextLines } from "../src/lib/trace/manualText";
import { fixStitches } from "../src/lib/fix";
import { designFor, countStitches } from "../src/lib/engine";
import { createEmptyProject } from "../src/lib/project";

const SIZE = 800;
const MM_PER_PX = (100 / SIZE) * 0.92;
const OFFSET = (100 - SIZE * MM_PER_PX) / 2;
/** Fonts the designs name → the app's own bundled files. */
const FONTS: Record<string, string> = {
  Poppins: "Poppins-SemiBold", Oswald: "Oswald-Medium", RobotoSlab: "RobotoSlab-Bold", PlayfairDisplay: "PlayfairDisplay-Bold",
  Bebas: "BebasNeue-Regular", Montserrat: "Montserrat-SemiBold", Pacifico: "Pacifico-Regular",
};
interface Line { text: string; x: number; y: number; w: number; h: number; len: number; deg: number; arc: boolean }

async function render(dir: string, designs: typeof DESIGNS) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
  const css = Object.entries(FONTS)
    .map(([n, f]) => `@font-face{font-family:${n};src:url(data:font/ttf;base64,${fs.readFileSync(`src/lib/text/fonts/${f}.ttf`, "base64")})}`)
    .join("");
  await page.setContent(`<style>${css}body{margin:0}svg{display:block}</style><div id="d"></div>`);
  await page.evaluate((names) => Promise.all(names.map((n) => document.fonts.load(`40px ${n}`))), Object.keys(FONTS));
  for (const d of designs) {
    const lines = await page.evaluate(
      ({ body, bg, size }) => {
        document.getElementById("d")!.innerHTML =
          `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" fill="${bg}"/>${body}</svg>`;
        return [...document.querySelectorAll("text")].map((el) => {
          const r = el.getBoundingClientRect();
          const m = (el as SVGTextElement).getCTM()!;
          return { deg: (Math.atan2(m.b, m.a) * 180) / Math.PI, arc: !!el.querySelector("textPath"), text: el.textContent ?? "", x: r.x, y: r.y, w: r.width, h: r.height, len: el.getComputedTextLength() };
        });
      },
      { body: d.body, bg: d.bg ?? "#ffffff", size: SIZE },
    );
    const png = (await page.screenshot(d.jpeg ? { type: "jpeg", quality: Math.round(d.jpeg * 100) } : { type: "png" })).toString("base64");
    const px = await page.evaluate(
      async ({ src, size }) => {
        const im = new Image();
        im.src = src;
        await im.decode();
        const cv = document.createElement("canvas");
        cv.width = cv.height = size;
        const x = cv.getContext("2d")!;
        x.drawImage(im, 0, 0);
        const a = x.getImageData(0, 0, size, size).data;
        let s = "";
        for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode(...a.subarray(i, i + 32768));
        return btoa(s);
      },
      { src: `data:image/${d.jpeg ? "jpeg" : "png"};base64,${png}`, size: SIZE },
    );
    fs.writeFileSync(path.join(dir, `${d.name}.rgba`), Buffer.from(px, "base64"));
    fs.writeFileSync(path.join(dir, `${d.name}.json`), JSON.stringify(lines));
  }
  await browser.close();
}

function score(dir: string, name: string): string {
  const data = new Uint8ClampedArray(fs.readFileSync(path.join(dir, `${name}.rgba`)));
  const img = { width: SIZE, height: SIZE, data } as unknown as ImageData;
  const truth: Line[] = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  const lineArt = detectLineArt(img).isLineArt;
  const opts = { mmPerPx: MM_PER_PX, offsetX: OFFSET, offsetY: OFFSET, removeBackground: true, detail: "balanced" } as const;
  const res = lineArt ? livePaintObjects(img, suggestColorCount(img, 2, 12), opts) : imageDataToObjects(img, suggestColorCount(img, 2, 12), opts);
  const areas = detectTextClusters(res.objects);
  // An area FINDS a line when it sits on it and spans the same run of letters.
  const free = new Set(areas);
  const missed: string[] = [];
  for (const l of truth) {
    const hit = [...free].find((a) => {
      const x = (a.cx - OFFSET) / MM_PER_PX, y = (a.cy - OFFSET) / MM_PER_PX, len = a.lengthMm / MM_PER_PX;
      // centred on the line (arcs: anywhere on it), as long as it, no false tilt
      const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
      const off = l.arc ? 0 : Math.hypot(x - cx, 0.5 * (y - cy));
      const tilt = l.arc ? 0 : Math.abs((((a.angleDeg - l.deg) % 180) + 270) % 180 - 90);
      // (arc length depends on the radius it is measured at)
      const slack = l.arc ? 0.25 : 0.12;
      return x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h && off < 0.04 * l.len + 6 && tilt < 1.5 && len > (1 - slack) * l.len && len < (1 + slack) * l.len;
    });
    if (hit) free.delete(hit);
    else missed.push(l.text);
  }
  const project = fixStitches({ ...createEmptyProject(), colors: res.colors, objects: res.objects.filter((o) => !o.suspectedBackground) });
  const design = designFor(project);
  return [
    name.padEnd(19),
    `${lineArt ? "line" : "std "} colors ${String(project.colors.length).padStart(2)} objects ${String(project.objects.length).padStart(2)}`,
    `stitches ${String(countStitches(design)).padStart(6)} trims ${String(design.filter((s) => s.trim).length).padStart(3)}`,
    `text ${truth.length - missed.length}/${truth.length}${free.size ? ` FALSE ${free.size}` : ""}`,
    smallTextLines(res.objects).length ? `small ${smallTextLines(res.objects).map((h) => h.toFixed(1)).join(",")}` : "",
    missed.length ? `missed: ${missed.join(" | ")}` : "",
  ].filter(Boolean).join("  ");
}

const only = process.argv.slice(2);
const chosen = DESIGNS.filter((d) => only.length === 0 || only.some((q) => d.name.includes(q)));
if (process.env.ART_DIR) {
  // worker: score every nth design
  const [i, n] = process.env.ART_SHARD!.split("/").map(Number);
  chosen.forEach((d, k) => k % n === i && console.log(score(process.env.ART_DIR!, d.name)));
} else {
  const dir = process.env.ART_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), "artbench-"));
  fs.mkdirSync(dir, { recursive: true });
  await render(dir, chosen);
  const n = Math.min(4, os.cpus().length, chosen.length);
  const parts = await Promise.all(
    Array.from({ length: n }, (_, i) =>
      new Promise<string>((done, fail) => {
        const kid = spawn("npx", ["vite-node", "scripts/artbench.ts", ...only], { env: { ...process.env, ART_DIR: dir, ART_SHARD: `${i}/${n}` }, stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        kid.stdout.on("data", (b) => (out += b));
        kid.on("exit", (code) => (code ? fail(new Error(`worker ${i} exited ${code}`)) : done(out)));
      }),
    ),
  );
  const by = new Map(parts.join("").split("\n").filter(Boolean).map((l) => [l.split(" ")[0], l]));
  const lines = chosen.map((d) => by.get(d.name) ?? `${d.name} MISSING`);
  const sum = (re: RegExp) => lines.reduce((s, l) => s + Number(l.match(re)?.[1] ?? 0), 0);
  lines.push(`TOTAL  text lines found ${sum(/text (\d+)\//)}/${sum(/text \d+\/(\d+)/)}, false ${sum(/FALSE (\d+)/)}`);
  console.log(lines.join("\n"));
  if (only.length === 0) fs.writeFileSync("bench/art-baseline.txt", lines.join("\n") + "\n");
  if (!process.env.ART_OUT) fs.rmSync(dir, { recursive: true });
}
