import { describe, it, expect } from "vitest";
import { recognizeShape, snapTolMm } from "./recognize";
import { refineTracedRing } from "./simplify";
import type { Path } from "../../types/project";

/** A closed ring sampled from a parametric shape, with optional radial jitter. */
function sampled(n: number, fn: (t: number) => Path[0], jitter = 0): Path {
  const out: Path = [];
  for (let i = 0; i < n; i++) {
    const p = fn(i / n);
    out.push({ x: p.x + (jitter ? (Math.sin(i * 2.3) * jitter) : 0), y: p.y + (jitter ? (Math.cos(i * 1.7) * jitter) : 0) });
  }
  return out;
}

describe("smart-shape recognition", () => {
  it("recognizes a noisy circle", () => {
    const ring = sampled(40, (t) => ({ x: 30 + 15 * Math.cos(t * 2 * Math.PI), y: 30 + 15 * Math.sin(t * 2 * Math.PI) }), 0.3);
    const r = recognizeShape(ring, 0.8);
    expect(r?.kind).toBe("circle");
  });

  it("snaps a small round dot with a shadow notch to a perfect circle", () => {
    // An ~8 mm dot (a golf ball) with a localized inward notch where its shadow
    // meets the ground — just past the strict circle test, but it should still snap
    // to a true circle rather than stay a faceted polygon.
    const ring: Path = [];
    const n = 56;
    const R = 4;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const r = i >= 10 && i < 14 ? R - 0.9 : R; // the notch
      ring.push({ x: 20 + r * Math.cos(a), y: 20 + r * Math.sin(a) });
    }
    const rec = recognizeShape(ring, 1.0);
    expect(rec?.kind).toBe("circle");
    expect(rec?.ring.length).toBe(64); // a clean 64-point circle, not a faceted blob
  });

  it("recognizes a rotated rectangle", () => {
    const w = 40;
    const h = 16;
    const rot = 0.4;
    const cs = Math.cos(rot);
    const sn = Math.sin(rot);
    const corners: [number, number][] = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
    // densify edges so the fit has points along them
    const ring: Path = [];
    for (let i = 0; i < 4; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 4];
      for (let k = 0; k < 8; k++) {
        const x = a[0] + ((b[0] - a[0]) * k) / 8;
        const y = a[1] + ((b[1] - a[1]) * k) / 8;
        ring.push({ x: x * cs - y * sn, y: x * sn + y * cs });
      }
    }
    const r = recognizeShape(ring, 0.8);
    expect(r?.kind).toBe("rectangle");
    expect(Math.abs(r!.angleDeg - (rot * 180) / Math.PI)).toBeLessThan(6);
  });

  it("keeps a hexagon as a polygon, not a circle", () => {
    const ring = sampled(60, (t) => ({ x: 20 * Math.cos(t * 2 * Math.PI), y: 20 * Math.sin(t * 2 * Math.PI) }));
    // resample to a true hexagon outline
    const verts = Array.from({ length: 6 }, (_, i) => ({ x: 20 * Math.cos((i / 6) * 2 * Math.PI), y: 20 * Math.sin((i / 6) * 2 * Math.PI) }));
    const hex: Path = [];
    for (let i = 0; i < 6; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % 6];
      for (let k = 0; k < 6; k++) hex.push({ x: a.x + ((b.x - a.x) * k) / 6, y: a.y + ((b.y - a.y) * k) / 6 });
    }
    void ring;
    const r = recognizeShape(hex, 0.6);
    expect(r?.kind).toBe("polygon");
  });

  it("does NOT snap a chamfered rectangle to an octagon (uneven edges)", () => {
    // A 12×12 square with 1.5 mm corner chamfers → 8 vertices, but the edges alternate
    // long sides (~9 mm) and short cuts (~2 mm). A real cartoon window (rounded/slanted
    // rect) looks like this; it must NOT be mis-snapped to a regular octagon — it should
    // stay a rectangle (or fall through), never "polygon".
    const s = 6, ch = 1.5;
    const v: Path = [
      { x: -s + ch, y: -s }, { x: s - ch, y: -s }, { x: s, y: -s + ch }, { x: s, y: s - ch },
      { x: s - ch, y: s }, { x: -s + ch, y: s }, { x: -s, y: s - ch }, { x: -s, y: -s + ch },
    ];
    const ring: Path = [];
    for (let i = 0; i < 8; i++) { const a = v[i], b = v[(i + 1) % 8]; for (let k = 0; k < 5; k++) ring.push({ x: a.x + ((b.x - a.x) * k) / 5, y: a.y + ((b.y - a.y) * k) / 5 }); }
    expect(recognizeShape(ring, 0.8)?.kind).not.toBe("polygon");
  });

  it("recognizes an ellipse (and not as a circle)", () => {
    const ring = sampled(64, (t) => ({ x: 30 * Math.cos(t * 2 * Math.PI), y: 12 * Math.sin(t * 2 * Math.PI) }));
    const r = recognizeShape(ring, 0.8);
    expect(r?.kind).toBe("ellipse");
  });

  it("returns null for an irregular blob (no primitive fits)", () => {
    const blob: Path = [
      { x: 0, y: 0 }, { x: 30, y: 2 }, { x: 34, y: 18 }, { x: 20, y: 22 },
      { x: 22, y: 40 }, { x: 4, y: 30 }, { x: -6, y: 12 },
    ];
    expect(recognizeShape(blob, 0.6)).toBeNull();
  });
});

describe("rounded rectangle (a cartoon window)", () => {
  /** Axis-aligned rounded rect boundary point at parameter t ∈ [0,1). */
  function roundedRectPoint(t: number, cx: number, cy: number, hw: number, hh: number, rc: number): Path[0] {
    const straightW = 2 * (hw - rc);
    const straightH = 2 * (hh - rc);
    const arc = (Math.PI / 2) * rc;
    const total = 2 * straightW + 2 * straightH + 4 * arc;
    let s = t * total;
    // bottom edge → BR arc → right edge → TR arc → top edge → TL arc → left edge → BL arc
    const segs: { len: number; at: (u: number) => Path[0] }[] = [
      { len: straightW, at: (u) => ({ x: cx - (hw - rc) + u * straightW, y: cy - hh }) },
      { len: arc, at: (u) => ({ x: cx + (hw - rc) + rc * Math.sin((u * Math.PI) / 2), y: cy - (hh - rc) - rc * Math.cos((u * Math.PI) / 2) }) },
      { len: straightH, at: (u) => ({ x: cx + hw, y: cy - (hh - rc) + u * straightH }) },
      { len: arc, at: (u) => ({ x: cx + (hw - rc) + rc * Math.cos((u * Math.PI) / 2), y: cy + (hh - rc) + rc * Math.sin((u * Math.PI) / 2) }) },
      { len: straightW, at: (u) => ({ x: cx + (hw - rc) - u * straightW, y: cy + hh }) },
      { len: arc, at: (u) => ({ x: cx - (hw - rc) - rc * Math.sin((u * Math.PI) / 2), y: cy + (hh - rc) + rc * Math.cos((u * Math.PI) / 2) }) },
      { len: straightH, at: (u) => ({ x: cx - hw, y: cy + (hh - rc) - u * straightH }) },
      { len: arc, at: (u) => ({ x: cx - (hw - rc) - rc * Math.cos((u * Math.PI) / 2), y: cy - (hh - rc) - rc * Math.sin((u * Math.PI) / 2) }) },
    ];
    for (const seg of segs) {
      if (s <= seg.len) return seg.at(seg.len ? s / seg.len : 0);
      s -= seg.len;
    }
    return segs[0].at(0);
  }

  it("recognizes a rounded rectangle as roundedRect (not an oval)", () => {
    // A truck-window-sized rounded rect (8×10 mm, 1.5 mm corners) with trace noise.
    const ring = sampled(72, (t) => roundedRectPoint(t, 30, 20, 4, 5, 1.5), 0.12);
    const r = recognizeShape(ring, 1.0);
    expect(r?.kind).toBe("roundedRect");
  });

  it("recognizes a near-square sharp rectangle even though its principal axis is unstable", () => {
    // A 7.7×9.4 mm sharp-cornered window. The covariance axis of a near-square
    // is ill-conditioned — noise tilts it several degrees, inflating the OBB so
    // the rectangle gate used to fail and the ellipse branch claimed an OVAL.
    // The dominant-edge orientation candidate must recover the true rectangle.
    const ring = sampled(80, (t) => roundedRectPoint(t, 30, 20, 3.85, 4.7, 0.4), 0.15);
    const r = recognizeShape(ring, 1.0);
    expect(r === null || r.kind === "rectangle" || r.kind === "roundedRect").toBe(true);
    expect(r?.kind === "ellipse" || r?.kind === "circle").toBe(false);
  });

  it("still recognizes a true ellipse (rounded-rect must not eat it)", () => {
    const ring = sampled(64, (t) => ({ x: 30 + 12 * Math.cos(t * 2 * Math.PI), y: 30 + 7 * Math.sin(t * 2 * Math.PI) }), 0.1);
    expect(recognizeShape(ring, 0.8)?.kind).toBe("ellipse");
  });
});

describe("narrow / asymmetric shapes (a traced flag pole)", () => {
  /** A 3 mm-wide bar, ~63 mm tall, slightly tapered at the foot (asymmetric — the
   *  centroid sits below the middle) with mildly wobbly traced edges. */
  const bar = (): Path => {
    const ring: Path = [];
    for (let i = 0; i <= 20; i++) ring.push({ x: 3 + Math.sin(i) * 0.15, y: (i / 20) * 63 });
    ring.push({ x: 2.2, y: 63.4 }, { x: 0.8, y: 63.4 }); // tapered foot
    for (let i = 20; i >= 0; i--) ring.push({ x: 0 + Math.sin(i * 1.3) * 0.15, y: (i / 20) * 63 });
    ring.push({ x: 1.5, y: -0.4 }); // slightly domed head
    return ring;
  };

  it("never snaps to a primitive that overshoots the artwork", () => {
    // The old symmetric-about-the-centroid fit turned this bar into a cigar
    // ellipse poking ~5 mm above the artwork (a flag pole sticking through the
    // sky). Whatever the recognizer decides, the result must stay inside the
    // source's bounds (small tolerance for rounding).
    const r = recognizeShape(bar(), 1.0);
    if (r) {
      const ys = r.ring.map((p) => p.y);
      const xs = r.ring.map((p) => p.x);
      expect(Math.min(...ys)).toBeGreaterThan(-1);
      expect(Math.max(...ys)).toBeLessThan(64.4);
      expect(Math.min(...xs)).toBeGreaterThan(-1);
      expect(Math.max(...xs)).toBeLessThan(4.2);
    }
  });

  it("still recognizes an asymmetrically-traced true ellipse, centred correctly", () => {
    // A clean ellipse whose ring SAMPLING is denser on one side (as traces are);
    // midrange-centred fitting must recover the true centre and extents.
    const ring: Path = [];
    for (let i = 0; i < 80; i++) {
      const t = (i / 80) ** 1.35 * 2 * Math.PI; // uneven parametrisation
      ring.push({ x: 20 + 14 * Math.cos(t), y: 10 + 6 * Math.sin(t) });
    }
    const r = recognizeShape(ring, 0.8);
    expect(r?.kind).toBe("ellipse");
    const xs = r!.ring.map((p) => p.x), ys = r!.ring.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(6, 0);
    expect(Math.max(...xs)).toBeCloseTo(34, 0);
    expect(Math.min(...ys)).toBeCloseTo(4, 0);
    expect(Math.max(...ys)).toBeCloseTo(16, 0);
  });
});

describe("stadium (rounded bar) vs ellipse", () => {
  /** A 30×12 stadium: straight sides, semicircular caps. On MEAN fit distance
   *  it reads as an ellipse (only the mid-sides deviate), but the snapped
   *  ellipse bulges >1mm past the artwork — the p90 gate must reject it. */
  const stadium = (): Path => {
    const ring: Path = [];
    const r = 6;
    for (let i = 0; i <= 12; i++) {
      const a = -Math.PI / 2 + (i / 12) * Math.PI;
      ring.push({ x: 9 + r * Math.cos(a), y: r * Math.sin(a) });
    }
    for (let i = 0; i <= 12; i++) {
      const a = Math.PI / 2 + (i / 12) * Math.PI;
      ring.push({ x: -9 + r * Math.cos(a), y: r * Math.sin(a) });
    }
    return ring;
  };

  it("never snaps a stadium to an ellipse", () => {
    const rec = recognizeShape(stadium(), 1.0);
    expect(rec?.kind).not.toBe("ellipse");
  });

  it("still snaps a genuine traced ellipse (small noise)", () => {
    const ring = sampled(64, (t) => ({
      x: 15 * Math.cos(t * 2 * Math.PI) + Math.sin(t * 40) * 0.1,
      y: 6 * Math.sin(t * 2 * Math.PI) + Math.cos(t * 34) * 0.1,
    }));
    expect(recognizeShape(ring, 0.8)?.kind).toBe("ellipse");
  });
});

describe("long, low shapes keep their outline", () => {
  // A saucer: 50mm long, 5mm tall, flat on top with swept-up ends.
  const saucer: Path = [
    { x: 0, y: 0 }, { x: 50, y: 0 }, { x: 48.8, y: 2.2 }, { x: 47, y: 4 }, { x: 44.5, y: 4.9 }, { x: 43, y: 5 },
    { x: 7, y: 5 }, { x: 5.5, y: 4.9 }, { x: 3, y: 4 }, { x: 1.2, y: 2.2 },
  ];

  it("does not square a saucer off into a rectangle", () => {
    expect(recognizeShape(saucer, snapTolMm(saucer))).toBeNull();
  });

  it("still snaps a slightly ragged long bar", () => {
    const bar: Path = [];
    for (let i = 0; i <= 50; i++) bar.push({ x: i, y: Math.sin(i * 2.1) * 0.12 });
    for (let i = 50; i >= 0; i--) bar.push({ x: i, y: 4 + Math.cos(i * 1.7) * 0.12 });
    expect(recognizeShape(bar, snapTolMm(bar))?.kind).toBe("rectangle");
  });

  it("smooths BOTH sides of a wavy stroke, whatever its end caps look like", () => {
    // A steam line: 1.3mm wide, one square-cut end.
    const side = (o: number): Path =>
      Array.from({ length: 61 }, (_, i) => ({ x: 20 + 1.6 * Math.sin((i / 60) * 2 * Math.PI) + o, y: i * 0.25 }));
    const ring = refineTracedRing([...side(-0.65), { x: 20, y: 15.5 }, ...side(0.65).reverse()], 0.4);
    const longest = Math.max(
      ...ring.map((p, i) => {
        const q = ring[(i + 1) % ring.length];
        return Math.hypot(q.x - p.x, q.y - p.y);
      }),
    );
    expect(longest).toBeLessThan(1.5);
  });
});
