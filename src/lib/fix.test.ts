import { describe, it, expect } from "vitest";
import { fixStitches, fixObjectStitches, fixStitchesWithReport, buriedPairs } from "./fix";
import { makeObject, makeObjectFromPaths } from "./objects";
import { createEmptyProject } from "./project";
import type { Path } from "../types/project";

const strokeFill: Path = [
  { x: 0, y: 0 },
  { x: 2, y: 0 },
  { x: 2, y: 30 },
  { x: 0, y: 30 },
];
const broadFill: Path = [
  { x: 0, y: 0 },
  { x: 40, y: 0 },
  { x: 40, y: 40 },
  { x: 0, y: 40 },
];

describe("fixObjectStitches", () => {
  it("makes a narrow fill satin and leaves a broad fill to the engine auto", () => {
    expect(fixObjectStitches(makeObjectFromPaths("fill", [strokeFill], "c1")).params.fillStyle).toBe("satin");
    expect(fixObjectStitches(makeObjectFromPaths("fill", [broadFill], "c1")).params.fillStyle).toBeUndefined();
  });

  it("fills a thin (non-round) frame band as contour but leaves a blob-with-a-hole unset", () => {
    const sq = (h: number): Path => [
      { x: 50 - h, y: 50 - h },
      { x: 50 + h, y: 50 - h },
      { x: 50 + h, y: 50 + h },
      { x: 50 - h, y: 50 + h },
    ];
    // Wide-walled square frame: 100mm outer, 80mm hole → 10mm wall. Too wide to be
    // a satin column (so the classifier calls it tatami), but still thin relative
    // to its 113mm diameter (<30%) → CONTOUR rows follow the band. A square isn't a
    // recognized circle/ellipse, so this exercises the band test, not shape-recognition.
    const frame = fixObjectStitches(makeObjectFromPaths("fill", [sq(50), sq(40)], "c1"));
    expect(frame.params.fillStyle).toBe("contour");
    // Big square with only a small hole punched in it (a bun with the sausage
    // showing through): the wall is wide → flat tatami, not concentric rings.
    const blob = fixObjectStitches(makeObjectFromPaths("fill", [sq(50), sq(8)], "c1"));
    expect(blob.params.fillStyle).toBeUndefined();
  });

  it("leaves a MULTI-region object (a word of letters) unset, not ringy contour", () => {
    // Two separate frame bands in one object — stand-ins for two letters with
    // counters. Each alone would contour, but echoed per region a word comes out
    // ringy/boxy, so a multi-shape object fills solid tatami instead.
    const sq = (cx: number, h: number): Path => [
      { x: cx - h, y: 50 - h },
      { x: cx + h, y: 50 - h },
      { x: cx + h, y: 50 + h },
      { x: cx - h, y: 50 + h },
    ];
    const word = fixObjectStitches(
      makeObjectFromPaths("fill", [sq(30, 16), sq(30, 11), sq(80, 16), sq(80, 11)], "c1"),
    );
    expect(word.params.fillStyle).toBeUndefined();
    // A single band of the same proportions still contours (a lone badge ring).
    const one = fixObjectStitches(makeObjectFromPaths("fill", [sq(50, 16), sq(50, 11)], "c1"));
    expect(one.params.fillStyle).toBe("contour");
  });

  it("a band with a LETTER sitting in its opening is multi-shape — not contour", () => {
    // A shield band (100mm frame) with an "O" (ring + counter) inside its
    // opening, in the same thread. The O is nested in the band's outer ring
    // AND its hole — depth 2, a separate shape — but was counted as part of the
    // band, so the whole object went contour and the letter sewed as a spiral.
    const sq = (cx: number, cy: number, h: number): Path => [
      { x: cx - h, y: cy - h },
      { x: cx + h, y: cy - h },
      { x: cx + h, y: cy + h },
      { x: cx - h, y: cy + h },
    ];
    const logo = fixObjectStitches(
      makeObjectFromPaths("fill", [sq(50, 50, 50), sq(50, 50, 40), sq(50, 60, 6), sq(50, 60, 3)], "c1"),
    );
    expect(logo.params.fillStyle).toBeUndefined();
  });

  it("leaves a jagged organic band unset, not contour (no topographic scribble)", () => {
    // A traced photo/fur region: a wildly jagged outline (very low circularity)
    // that wraps a hole. The thin-wall test alone would call it a band → contour,
    // turning fur into topographic-map loops. The circularity gate keeps it tatami.
    const star = (rOuter: number, rInner: number, n = 18): Path =>
      Array.from({ length: 2 * n }, (_, i) => {
        const a = (Math.PI * i) / n;
        const r = i % 2 === 0 ? rOuter : rInner;
        return { x: 50 + r * Math.cos(a), y: 50 + r * Math.sin(a) };
      });
    const organic = fixObjectStitches(makeObjectFromPaths("fill", [star(40, 16), star(10, 4)], "c1"));
    expect(organic.params.fillStyle).toBeUndefined();
  });

  it("keeps text as satin", () => {
    const o = makeObjectFromPaths("fill", [broadFill], "c1");
    o.text = { content: "Hi", fontId: "x", heightMm: 15, letterSpacingMm: 0 };
    expect(fixObjectStitches(o).params.fillStyle).toBe("satin");
  });

  it("preserves a deliberate decorative fill style (gradient / blend / motif)", () => {
    for (const fillStyle of ["gradient", "blend", "motif"] as const) {
      const o = makeObjectFromPaths("fill", [broadFill], "c1");
      o.params = { ...o.params, fillStyle, blendColorId: "c2" };
      expect(fixObjectStitches(o).params.fillStyle, fillStyle).toBe(fillStyle);
    }
  });

  it("clamps a too-high fill density and turns on underlay", () => {
    const o = makeObjectFromPaths("fill", [broadFill], "c1");
    o.params = { density: 0.1 };
    const fixed = fixObjectStitches(o);
    // Clamped up to the dense floor (0.30 mm) — never finer (needle/thread safety).
    expect(fixed.params.density).toBeGreaterThanOrEqual(0.3);
    expect(fixed.params.density).toBeLessThanOrEqual(0.5);
    expect(fixed.params.underlay).toBe(true);
  });

  it("defaults a broad fill dense (0.32) but a line-art outline lighter (0.40)", () => {
    const broad = fixObjectStitches(makeObjectFromPaths("fill", [broadFill], "c1"));
    expect(broad.params.density).toBe(0.32);
    const outline = makeObjectFromPaths("fill", [strokeFill], "c1");
    outline.params = { fillStyle: "satin", lineArt: true, underlay: false };
    expect(fixObjectStitches(outline).params.density).toBe(0.4);
  });

  it("suppresses underlay on a small element but keeps it on a broad one", () => {
    const tiny: Path = [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 2, y: 2 },
      { x: 0, y: 2 },
    ];
    expect(fixObjectStitches(makeObjectFromPaths("fill", [tiny], "c1")).params.underlay).toBe(false);
    expect(fixObjectStitches(makeObjectFromPaths("fill", [broadFill], "c1")).params.underlay).toBe(true);
    // An explicit user choice is still respected, small or not.
    const forced = makeObjectFromPaths("fill", [tiny], "c1");
    forced.params = { underlay: true };
    expect(fixObjectStitches(forced).params.underlay).toBe(true);
  });

  it("clamps running stitch length into a safe range", () => {
    const o = makeObject("running", [{ x: 0, y: 0 }, { x: 50, y: 0 }], "c1");
    o.params = { stitchLength: 20 };
    expect(fixObjectStitches(o).params.stitchLength).toBeLessThanOrEqual(4);
  });
});

describe("fixStitches", () => {
  it("groups objects by color to cut thread changes", () => {
    const p = createEmptyProject();
    const a = makeObject("running", [{ x: 0, y: 0 }, { x: 5, y: 0 }], "red");
    const b = makeObject("running", [{ x: 0, y: 0 }, { x: 5, y: 0 }], "blue");
    const c = makeObject("running", [{ x: 0, y: 0 }, { x: 5, y: 0 }], "red");
    p.objects = [a, b, c];
    const colors = fixStitches(p).objects.map((o) => o.colorId);
    expect(colors).toEqual(["red", "red", "blue"]);
  });

  it("layers fills first, details on top within a color (background → foreground)", () => {
    const p = createEmptyProject();
    const outline = makeObject("running", [{ x: 0, y: 0 }, { x: 5, y: 0 }], "c1");
    const fill = makeObjectFromPaths("fill", [broadFill], "c1");
    p.objects = [outline, fill]; // drawn outline-first
    const types = fixStitches({ ...p, objects: [outline, fill] }).objects.map((o) => o.type);
    expect(types).toEqual(["fill", "running"]); // fill sews before the outline
  });

  it("traps abutting different-color fills (underneath grows under the top one)", () => {
    const maxX = (rings: Path[]) => Math.max(...rings.flat().map((p) => p.x));
    const left: Path = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 40 }, { x: 0, y: 40 }];
    const right: Path = [{ x: 20, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 20, y: 40 }];
    const p = createEmptyProject();
    // "red" is seen first → sews underneath; it abuts "blue" along x=20.
    p.objects = [
      makeObjectFromPaths("fill", [left], "red"),
      makeObjectFromPaths("fill", [right], "blue"),
    ];
    const out = fixStitches(p).objects;
    const red = out.find((o) => o.colorId === "red")!;
    const blue = out.find((o) => o.colorId === "blue")!;
    // The underneath fill now reaches a trap sliver past the seam into the top fill.
    expect(maxX(red.paths)).toBeGreaterThan(20);
    expect(maxX(red.paths)).toBeLessThan(21);
    // The on-top fill is untouched (nothing sits above it).
    expect(maxX(blue.paths)).toBeCloseTo(40, 5);
  });

  it("keeps a fur shade's baked overlap (fur never causes knockdown)", () => {
    // Two broad overlapping fills: the LOWER one deliberately extends 1mm under
    // the upper (the fur trace bakes this). With the upper marked "fur", Clean
    // up must NOT trim the tuck back to the 0.35mm trap; without the mark, the
    // standard knockdown applies (guards the non-fur behavior).
    const lower: Path = [{ x: 0, y: 0 }, { x: 21, y: 0 }, { x: 21, y: 40 }, { x: 0, y: 40 }];
    const upper: Path = [{ x: 20, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 20, y: 40 }];
    // Probe at MID-HEIGHT: knockdown legitimately leaves corner slivers where
    // the two fills share an outer edge (the eroded top mask shrinks there
    // too), so a global max-x would pass even when the seam was trimmed.
    const probe = { x: 20.8, y: 20 };
    const covers = (rings: Path[], p: { x: number; y: number }) => {
      let odd = false;
      for (const ring of rings)
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[i];
          const b = ring[j];
          if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x)
            odd = !odd;
        }
      return odd;
    };

    const furProject = createEmptyProject();
    const lowFur = makeObjectFromPaths("fill", [lower], "dark");
    lowFur.params = { fillStyle: "fur" };
    const upFur = makeObjectFromPaths("fill", [upper], "light");
    upFur.params = { fillStyle: "fur" };
    furProject.objects = [lowFur, upFur];
    const furOut = fixStitches(furProject).objects;
    expect(covers(furOut.find((o) => o.colorId === "dark")!.paths, probe)).toBe(true);

    const plainProject = createEmptyProject();
    plainProject.objects = [
      makeObjectFromPaths("fill", [lower], "dark"),
      makeObjectFromPaths("fill", [upper], "light"),
    ];
    const plainOut = fixStitches(plainProject).objects;
    // Standard knockdown clamps the tuck to the ~0.35mm trap at the seam.
    expect(covers(plainOut.find((o) => o.colorId === "dark")!.paths, probe)).toBe(false);
  });

  it("reports what the clean-up changed", () => {
    const p = createEmptyProject();
    // Two same-color fills drawn out of color-group order with a too-tight density
    // and no fill style — clean-up should set styles, fix density, and report it.
    const a = makeObjectFromPaths("fill", [broadFill], "red");
    a.params = { density: 0.05 };
    const b = makeObjectFromPaths("fill", [broadFill], "blue");
    // A NARROW fill gets its style assigned (→ satin); broad fills stay unset
    // for the engine's auto fill, so they no longer count as a style change.
    // It sits BESIDE the blue fill (not on it) so grouping the reds together is
    // legal — a detail ON the blue fill would rightly be pinned after it now.
    const c = makeObjectFromPaths(
      "fill",
      [[{ x: 50, y: 0 }, { x: 52, y: 0 }, { x: 52, y: 30 }, { x: 50, y: 30 }]],
      "red",
    );
    p.objects = [a, b, c];
    const { report } = fixStitchesWithReport(p);
    expect(report.reordered).toBe(true); // the two reds get grouped together
    expect(report.fillStylesSet).toBeGreaterThan(0);
    expect(report.densityFixed).toBeGreaterThan(0);
  });

  it("reports nothing to change for an already-clean design", () => {
    const p = createEmptyProject();
    const clean = fixStitches({ ...p, objects: [makeObjectFromPaths("fill", [broadFill], "c1")] });
    const { report } = fixStitchesWithReport(clean);
    expect(report).toEqual({
      fillStylesSet: 0,
      densityFixed: 0,
      underlayEnabled: 0,
      reordered: false,
      seamsTrapped: 0,
      piecesRemoved: 0,
    });
  });

  it("drops a genuine sub-mm speck fill but keeps a real small mark", () => {
    const p = createEmptyProject();
    const speck: Path = [
      { x: 0, y: 0 },
      { x: 3, y: 0 },
      { x: 3, y: 0.3 },
      { x: 0, y: 0.3 },
    ]; // 0.3 mm tall, ~0.9 mm² → noise
    const realMark: Path = [
      { x: 0, y: 10 },
      { x: 4, y: 10 },
      { x: 4, y: 10.8 },
      { x: 0, y: 10.8 },
    ]; // 0.8 mm tall → a thin but genuine detail, survives
    p.objects = [
      makeObjectFromPaths("fill", [broadFill], "c1"),
      makeObjectFromPaths("fill", [speck], "c1"),
      makeObjectFromPaths("fill", [realMark], "c1"),
    ];
    const out = fixStitches(p).objects;
    expect(out.length).toBe(2); // the speck is gone, the broad fill + real mark remain
    // …and Clean up SAYS it removed something (it used to be silent).
    expect(fixStitchesWithReport({ ...p, objects: [makeObjectFromPaths("fill", [broadFill], "c1"), makeObjectFromPaths("fill", [speck], "c1")] }).report.piecesRemoved).toBeGreaterThan(0);
  });

  it("leaves an isolated fill untrapped", () => {
    const p = createEmptyProject();
    p.objects = [makeObjectFromPaths("fill", [broadFill], "c1")];
    const out = fixStitches(p).objects;
    // Geometry unchanged: a lone fill has no neighbour to trap against.
    expect(out[0].paths[0]).toBe(broadFill);
    expect(Math.max(...out[0].paths.flat().map((p) => p.x))).toBeCloseTo(40, 5);
  });
});

describe("burial: a detail must never sew before the fill that covers it", () => {
  // Distilled from a real user file: the trace put a white background object
  // FIRST, so colour grouping dragged the white LETTERING to the front too —
  // and the red field then stitched right over it. Thread has no z-order:
  // whatever sews last wins, so the letters vanished from the sew-out.
  const sq = (x: number, y: number, s: number): Path => [
    { x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s },
  ];

  it("splits the colour block so covered lettering sews AFTER its field", () => {
    const p = createEmptyProject();
    const whiteBg = makeObjectFromPaths("fill", [sq(80, 80, 6)], "white"); // white seen first
    const letters = [sq(15, 20, 4), sq(21, 20, 4), sq(27, 20, 4)].map((r) =>
      makeObjectFromPaths("fill", [r], "white"),
    );
    const field = makeObjectFromPaths("fill", [sq(10, 10, 30)], "red"); // covers the letters
    p.objects = [whiteBg, ...letters, field];
    const out = fixStitches(p).objects;
    const fieldAt = out.findIndex((o) => o.id === field.id);
    for (const l of letters) {
      expect(out.findIndex((o) => o.id === l.id)).toBeGreaterThan(fieldAt);
    }
    // The unrelated white object may stay early — only covered details move.
    expect(out.some((o) => o.id === whiteBg.id)).toBe(true);
  });

  it("does NOT treat a detail inside a fill's HOLE as buried (even-odd)", () => {
    const annulus = makeObjectFromPaths("fill", [sq(0, 0, 40), sq(10, 10, 20)], "red");
    const inWindow = makeObjectFromPaths("fill", [sq(18, 18, 4)], "white");
    expect(buriedPairs([inWindow, annulus])).toEqual([]);
  });

  it("flags a detail the fill covers, in sew order only", () => {
    const field = makeObjectFromPaths("fill", [sq(0, 0, 30)], "red");
    const dot = makeObjectFromPaths("fill", [sq(10, 10, 4)], "white");
    expect(buriedPairs([dot, field])).toEqual([{ buried: 0, cover: 1 }]); // dot first → buried
    expect(buriedPairs([field, dot])).toEqual([]); // dot already on top → fine
  });
});

describe("Clean up never slides a piece under what it was drawn on", () => {
  const disc = (x: number, y: number, r: number): Path =>
    Array.from({ length: 36 }, (_, i) => ({ x: x + r * Math.cos((i * Math.PI) / 18), y: y + r * Math.sin((i * Math.PI) / 18) }));

  it("keeps a gear's bolt holes on top although they share an object with a big uncovered piece", () => {
    const field = makeObjectFromPaths("fill", [broadFill.map((p) => ({ x: p.x * 2, y: p.y * 2 }))], "dark");
    const gear = makeObjectFromPaths("fill", [disc(40, 40, 25), disc(40, 40, 9)], "white");
    // Most of this object's area is the hub, which sits in the gear's opening.
    const holes = makeObjectFromPaths("fill", [disc(40, 40, 9), disc(40, 58, 1.5), disc(58, 40, 1.5), disc(22, 40, 1.5)], "dark");
    const out = fixStitches({ ...createEmptyProject(), objects: [field, gear, holes] }).objects.map((o) => o.id);
    expect(out.indexOf(holes.id)).toBeGreaterThan(out.indexOf(gear.id));
  });

  it("still groups colours when nothing would be covered", () => {
    const a = makeObjectFromPaths("fill", [disc(20, 20, 8)], "dark");
    const b = makeObjectFromPaths("fill", [disc(50, 20, 8)], "white");
    const c = makeObjectFromPaths("fill", [disc(80, 20, 8)], "dark");
    const out = fixStitches({ ...createEmptyProject(), objects: [a, b, c] }).objects.map((o) => o.colorId);
    expect(out).toEqual(["dark", "dark", "white"]);
  });
});

describe("Clean up picks contour rows only where they cover", () => {
  const ring = (r: number, dx = 0): Path =>
    Array.from({ length: 90 }, (_, i) => ({ x: 50 + dx + r * Math.cos((i * Math.PI) / 45), y: 50 + r * Math.sin((i * Math.PI) / 45) }));

  it("an even badge ring gets them, a lopsided one does not", () => {
    expect(fixObjectStitches(makeObjectFromPaths("fill", [ring(41), ring(35)], "c")).params.fillStyle).toBe("contour");
    expect(fixObjectStitches(makeObjectFromPaths("fill", [ring(41), ring(34, 3.5)], "c")).params.fillStyle).not.toBe("contour");
  });
});

describe("sliver dissolution: sub-thread rings never reach the machine", () => {
  it("drops an object that is nothing but a 0.3mm-wide crescent", () => {
    const sliver: Path = [
      { x: 10, y: 10 }, { x: 10.3, y: 10 }, { x: 10.3, y: 16 }, { x: 10, y: 16 },
    ];
    const p = createEmptyProject();
    p.objects = [makeObjectFromPaths("fill", [sliver], "red")];
    expect(fixStitches(p).objects.length).toBe(0);
  });

  it("strips a sliver ring but keeps the object's real geometry", () => {
    const real: Path = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 8 }, { x: 0, y: 8 }];
    const sliver: Path = [
      { x: 20, y: 0 }, { x: 20.3, y: 0 }, { x: 20.3, y: 6 }, { x: 20, y: 6 },
    ];
    const p = createEmptyProject();
    p.objects = [makeObjectFromPaths("fill", [real, sliver], "red")];
    const out = fixStitches(p).objects;
    expect(out.length).toBe(1);
    expect(out[0].paths.length).toBe(1); // sliver gone, real ring kept
  });

  it("keeps a legitimately thin 0.8mm stroke (satin-able, not a sliver)", () => {
    const thin: Path = [{ x: 0, y: 0 }, { x: 0.8, y: 0 }, { x: 0.8, y: 20 }, { x: 0, y: 20 }];
    const p = createEmptyProject();
    p.objects = [makeObjectFromPaths("fill", [thin], "red")];
    expect(fixStitches(p).objects.length).toBe(1);
  });
});
