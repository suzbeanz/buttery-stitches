/**
 * Original test art for the digitizer: flat-colour logos, line art and
 * soft-shaded cartoons (the input class this app is for), written as SVG so it
 * is reviewable, reproducible and free of anyone else's artwork.
 *
 * Every <text> element is ONE line of lettering. The runner reads its real
 * position from the browser, so text detection is scored against the truth.
 * Cartoons and patterns carry no <text>: any text area found there is false.
 */
export interface ArtDesign {
  name: string;
  /** SVG body on an 800×800 canvas. */
  body: string;
  /** page colour (default white). */
  bg?: string;
  /** save as a JPEG of this quality (0–1) first, for compression noise. */
  jpeg?: number;
}

const NAVY = "#1d2b4f", RED = "#b3262e", GREEN = "#1f6b3a", GOLD = "#d9a227", BROWN = "#6b4226", TAN = "#e3c396";

/** One line of lettering, centred on x unless `anchor` says otherwise. */
const t = (s: string, y: number, size: number, font = "Poppins", fill = NAVY, extra = "", x = 400, anchor = "middle") =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" ${extra}>${s}</text>`;
const c = (cx: number, cy: number, r: number, fill: string, extra = "") => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" ${extra}/>`;
const e = (cx: number, cy: number, rx: number, ry: number, fill: string, extra = "") => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" ${extra}/>`;
const p = (d: string, fill: string, extra = "") => `<path d="${d}" fill="${fill}" ${extra}/>`;
const grid = (cols: number, rows: number, f: (i: number, j: number) => string) =>
  Array.from({ length: cols * rows }, (_, k) => f(k % cols, Math.floor(k / cols))).join("");

const mill = t("LOOM MILLS", 300, 100) + t("SINCE EIGHTY", 390, 76) + t("FINE WOOL GOODS", 465, 60);
const shield =
  p("M200 120 H600 V420 Q600 620 400 710 Q200 620 200 420 Z", NAVY) +
  p("M228 148 H572 V416 Q572 600 400 678 Q228 600 228 416 Z", "none", `stroke="${GOLD}" stroke-width="8"`) +
  t("HB", 440, 220, "PlayfairDisplay", GOLD) + t("EST 1987", 545, 52, "Oswald", GOLD);
const badge = (word: string, top: string, bottom: string) =>
  c(400, 400, 330, GREEN) + c(400, 400, 205, "#ffffff") +
  `<path id="a" d="M160 400 A240 240 0 0 1 640 400" fill="none"/><path id="b" d="M112 400 A288 288 0 0 0 688 400" fill="none"/>` +
  `<text font-family="Oswald" font-size="72" fill="#ffffff" text-anchor="middle" letter-spacing="5"><textPath href="#a" startOffset="50%">${top}</textPath></text>` +
  `<text font-family="Oswald" font-size="72" fill="#ffffff" text-anchor="middle" letter-spacing="5"><textPath href="#b" startOffset="50%">${bottom}</textPath></text>` +
  t(word, 440, 110, "Bebas", GREEN);
const owl =
  e(400, 440, 220, 260, "#8a5a30") + p("M205 260 L240 120 L330 220 Z M595 260 L560 120 L470 220 Z", "#8a5a30") + e(400, 520, 135, 165, TAN) +
  c(320, 330, 72, "#ffffff") + c(480, 330, 72, "#ffffff") + c(332, 336, 30, "#141414") + c(468, 336, 30, "#141414") +
  p("M378 392 H422 L400 440 Z", GOLD) +
  [[340, 480], [430, 480], [300, 540], [380, 540], [460, 540], [340, 600], [430, 600]].map(([x, y]) => p(`M${x} ${y} q20 24 40 0 z`, "#b07c45")).join("");

export const DESIGNS: ArtDesign[] = [
  // — stacked lettering in one colour —
  { name: "stack-mill", body: mill },
  { name: "stack-mill-q45", body: mill, jpeg: 0.45 },
  { name: "stack-two-equal", body: t("RIVER", 380, 170, "Oswald") + t("STONE", 555, 170, "Oswald") },
  { name: "stack-three-equal", body: t("THE OLD", 280, 120, "RobotoSlab", RED) + t("COPPER", 400, 120, "RobotoSlab", RED) + t("KETTLE", 520, 120, "RobotoSlab", RED) },
  { name: "stack-lower", body: t("happy", 340, 130, "Poppins", GREEN) + t("puppy days", 480, 130, "Poppins", GREEN) },
  { name: "stack-serif", body: t("Wren", 330, 140, "PlayfairDisplay") + t("Thistle", 470, 140, "PlayfairDisplay") + t("Candle Works", 590, 90, "PlayfairDisplay") },
  { name: "stack-tight", body: t("NORTH", 300, 150, "Bebas") + t("FIELD", 425, 150, "Bebas") + t("SUPPLY", 550, 150, "Bebas") },
  { name: "stack-left", body: t("Open early", 280, 80, "Montserrat", NAVY, "", 90, "start") + t("Bread and jam", 375, 80, "Montserrat", NAVY, "", 90, "start") + t("Closed", 470, 80, "Montserrat", NAVY, "", 90, "start") },
  { name: "stack-angled", body: `<g transform="rotate(-25 400 400)">${t("SUNDAY", 380, 110, "Poppins", RED)}${t("RACERS", 500, 110, "Poppins", RED)}</g>` },
  { name: "stack-columns", body: t("EAST", 340, 90, "Poppins", NAVY, "", 220) + t("WEST", 340, 90, "Poppins", NAVY, "", 580) + t("SALT", 450, 90, "Poppins", NAVY, "", 220) + t("SAND", 450, 90, "Poppins", NAVY, "", 580) },
  { name: "stack-on-badge", body: `<rect x="90" y="200" width="620" height="400" rx="50" fill="${NAVY}"/>` + t("QUIET", 385, 140, "Poppins", "#ffffff") + t("HOLLOW", 520, 120, "Poppins", "#ffffff") },
  { name: "stack-small-card", body: c(400, 190, 90, RED) + t("Marlow Repairs", 380, 74) + t("clocks and radios", 455, 60) + t("ask for Nell", 525, 60) },
  // — other lettering —
  { name: "big-and-small", body: t("HARBOR", 390, 180, "Oswald") + t("coffee roasters", 490, 64) },
  { name: "two-colour", body: t("BRIGHT", 340, 150, "Oswald", GREEN) + t("MEADOW", 500, 150, "Oswald", "#26343a") + t("garden supply", 590, 56, "Poppins", "#807a70") },
  { name: "one-line", body: t("Juniper", 440, 170, "RobotoSlab", RED) },
  { name: "angled-line", body: `<g transform="rotate(-20 400 400)">${t("FOXGLOVE", 430, 130, "Oswald")}</g>` },
  { name: "arc-badge", body: badge("OAK", "RIDGE CAMP", "TRAIL CREW") },
  { name: "arc-badge-q60", body: badge("OAK", "RIDGE CAMP", "TRAIL CREW"), jpeg: 0.6 },
  { name: "shield", body: shield },
  { name: "shield-q60", body: shield, jpeg: 0.6 },
  { name: "bar-gap", body: t("TRAILHEAD", 330, 140, "Oswald", RED) + `<rect x="60" y="375" width="680" height="24" fill="#111111"/>` + t("OUTDOOR ROOM", 490, 88, "Oswald", "#111111") },
  { name: "script", body: t("Willow", 440, 200, "Pacifico", "#8a1f4b") },
  // — cartoons, line art and patterns: no lettering —
  { name: "owl", body: owl },
  { name: "owl-q60", body: owl, jpeg: 0.6 },
  { name: "cat-lines", body: `<g fill="none" stroke="#111111" stroke-width="12" stroke-linejoin="round" stroke-linecap="round"><path d="M210 330 L200 150 L320 230 Q400 205 480 230 L600 150 L590 330 Q640 560 400 610 Q160 560 210 330 Z"/><path d="M60 400 L190 420 M60 470 L190 460 M740 400 L610 420 M740 470 L610 460 M400 470 V500 Q360 540 330 505 M400 500 Q440 540 470 505"/></g>` + e(310, 380, 22, 32, "#111111") + e(490, 380, 22, 32, "#111111") + p("M375 445 H425 L400 472 Z", "#e58a9b") },
  { name: "bear", body: c(235, 215, 85, BROWN) + c(565, 215, 85, BROWN) + c(235, 215, 45, TAN) + c(565, 215, 45, TAN) + c(400, 400, 255, BROWN) + e(400, 490, 125, 95, TAN) + c(310, 350, 26, "#111111") + c(490, 350, 26, "#111111") + e(400, 445, 40, 28, "#111111") + p("M400 473 V515 Q360 555 325 520 M400 515 Q440 555 475 520", "none", `stroke="#111111" stroke-width="10" stroke-linecap="round"`) },
  { name: "paws", body: [[230, 260], [560, 260], [390, 560]].map(([x, y]) => e(x, y, 62, 50, BROWN) + [[-72, -48, 22], [-28, -88, 25], [28, -88, 25], [72, -48, 22]].map(([a, b, r]) => e(x + a, y + b, r, r * 1.3, BROWN)).join("")).join("") },
  { name: "fish-scales", body: e(380, 400, 270, 170, "#2f7f93") + p("M620 400 L760 270 V530 Z", "#2f7f93") + grid(5, 4, (i, j) => p(`M${230 + i * 68 + (j % 2) * 34} ${305 + j * 55} q26 44 52 0 z`, "#9fd3dd")) + c(185, 350, 24, "#ffffff") + c(180, 352, 12, "#111111") },
  { name: "bricks", body: grid(6, 6, (i, j) => `<rect x="${70 + i * 112 + (j % 2) * 40 - 20}" y="${150 + j * 82}" width="${j % 2 ? 96 : 88}" height="62" rx="6" fill="${RED}"/>`) },
  { name: "confetti", body: grid(7, 6, (i, j) => { const s = 22 + ((i * 7 + j * 5) % 4) * 7, x = 110 + i * 97 + ((j * 31) % 40), y = 140 + j * 100 + ((i * 17) % 30); return (i + j) % 3 ? c(x, y, s / 1.6, GOLD) : `<rect x="${x - s / 2}" y="${y - s / 2}" width="${s}" height="${s * 1.4}" fill="${GOLD}" transform="rotate(${(i * 40 + j * 25) % 90} ${x} ${y})"/>`; }) },
  { name: "leaves", body: p("M396 700 V130 H404 V700 Z", GREEN) + grid(2, 7, (i, j) => { const s = i ? 1 : -1, y = 200 + j * 70, w = 80 + j * 14; return p(`M${400 + s * 14} ${y} q${s * w * 0.5} ${-46} ${s * w} ${-14} q${s * -w * 0.5} ${46} ${s * -w} ${14} z`, GREEN); }) },
  { name: "bead-ring", body: c(400, 400, 190, "#d86a8a") + Array.from({ length: 26 }, (_, k) => c(400 + 270 * Math.cos((k / 26) * 2 * Math.PI), 400 + 270 * Math.sin((k / 26) * 2 * Math.PI), 22, NAVY)).join("") },
];
