# Buttery Stitches — Full Capability Audit vs Wilcom / Hatch (2026-07)

> **Progress log (2026-07-08).** Landed since this audit was written:
> - **Fixed the flagship-flow crash**: stray `process.env` debug refs in the A*
>   travel router broke every auto-digitize in the browser ("process is not
>   defined"); removed + a lint rule bans bare `process` in shipped source.
>   Verified fixed by driving the real app.
> - **Production data (§6)**: worksheet & Check panel now share one runtime
>   model (was 600 vs 700 spm), plus bobbin estimate and per-color thread
>   usage for spool ordering.
> - **Motif library (§5)**: 4 → 15 motifs in grouped picker (line/geo/nature).
> - **Editing (§4)**: boolean subtract/intersect exposed in the UI (hole
>   punching); numeric X/Y/W/H entry for the selection (also a keyboard-only
>   authoring path); fixed satin centerlines not scaling on resize.
> - **Thread content (§5)**: user-importable CSV/JSON thread charts, persisted
>   locally — real brand codes on the worksheet without shipping licensed data.
> - **Hooping (§6)**: rotate-hoop-90° button. **Sequencing**: one-click stable
>   "Sort by color" with a thread-change counter in the Stitch Order panel.
> - **Studio UX** (from a hands-on Playwright walkthrough): labeled
>   EXPORT/CLEAN UP/CHECK top-bar actions, machine-brand captions on export
>   formats, plain-language hints on Density/Angle/Pull comp/Underlay, honest
>   3D-toggle tooltip.
> - All 960 unit + 10 e2e tests green (e2e config now honors `CHROMIUM_PATH`
>   for sandboxed environments).
>
> **Progress log 2 (2026-07-09) — digitization depth.** Landed:
> - **Bézier tangent handles** (the #1 missing pro gesture): smooth nodes
>   carry explicit hIn/hOut; densifyRing honors them as Hermite tangents with
>   exact cubic-Bézier equivalence; draggable mirrored "ears" on the focused
>   node (Alt = cusp), seeded from the implied tangent so grabbing never jumps
>   the shape. Survive move/scale/rotate/resize/serialize.
> - **Editable satin columns** (missing gesture #2): drawn satins are now
>   node-backed on their CENTERLINE — move/insert/delete/curve/ears reshape
>   the spine and the rails rebuild at the set width. Engine equivalence
>   locked by test (identical stitches to the legacy path).
> - **Density heat overlay**: rasterizes the final stitch stream (1mm grid)
>   and paints caution→danger cells in stitch view ("Heat" toggle) — shows
>   *where* thread piles up (stacked objects, underlay + edge meetings), not
>   just which object's parameter is high.
> - **Tooling truth**: `npm run typecheck` was a silent no-op (tsc --noEmit on
>   a solution-style tsconfig validates nothing); now `tsc -b --force`, which
>   immediately caught a real error.
>
> **Progress log 3 (2026-07-10) — validation + infrastructure + lettering.**
> - **Third-party reference fixtures** (Tier 0.2): committed pyembroidery-
>   written .dst/.pes fixtures + generator script; tests prove our PEC decoder
>   reads a third-party file exactly, our PES encoder is functionally identical
>   to pyembroidery's, and our DST stitch section is BYTE-identical. PEC
>   decoder fuzzed (truncation at every offset + seeded garbage).
> - **Pyodide worker** (Tier 0.1): the Python path (JEF/EXP/VP3/PESv6/appliqué,
>   all imports) now runs in a module worker — no more multi-second main-thread
>   freeze; graceful fallback + friendly errors verified; protocol locked by
>   mock-Worker tests.
> - **Font import**: users can import their own TTF/OTF (IndexedDB-persisted,
>   validated, hairline-stroke warning); the biggest lettering-content gap is
>   now user-fillable.
>
> **Progress log 4 — the fan-out waves.** Landed: multi-select transformer fix
> + a shortcut for every tool; mobile bottom-strip tool rail; multi-hoop
> splitting with world-aligned registration crosses; explicit underlay-type
> override; TBF + T01 import/export with native DST/T01 import; user font
> import; **photo-stitch** (tone-following scanline rows, 1-4 shades);
> **per-glyph lettering tweaks** (nudge/rotate/scale in the glyph's local
> frame); **multi-angle fill guides** (IDW-blended phase field over the
> proven field-fill isoline machinery). All gated: 1,046 unit tests + e2e.
>
> Still open, in priority order: **sew-out calibration** (Tier 0.3 — the one
> item needing a real machine; the swatch is ready), oracle scripts in
> scheduled CI, stitch-geometry-splitting multi-hoop v2, ESA-style authored
> centerlines for imported fonts.
>
> **Progress log 5 (2026-07-14) — digitization quality, driven by a real
> crest.** A user's 22-object digitization (St. Louis City SC) became the
> test bench; four engine defects found and fixed, each with a regression
> test derived from the crest's real geometry:
> 1. **Junction-stub misfire** — a short REAL stroke (the T's 5mm crossbar)
>    read as a junction stub because the junction balloon inflates the median
>    width; only drop when BOTH ends are fat (a real stroke has a free
>    terminal that pinches to the lean-quartile half). T coverage 0.66→1.00.
> 2. **Contested-elbow chains** — in a Y, the tracer welds one arm onto the
>    tail (~30° bend passes the chaining gate) and the kinked chain's satin
>    fans while the other arm piles on top. Junction-cluster pixel noise
>    makes trace-time detection unreliable; instead a Pass 1⅛ split in
>    smoothed mm space breaks a chain that turns ≥25° exactly where another
>    branch's terminal abuts. Y coverage 0.76→0.91, three clean columns;
>    straight pass-throughs (T/K/X, crescent spines) untouched.
> 3. **Serpentine glyphs flattened to "dots"** — a 4mm S fills >50% of its
>    bbox and fooled `isSmallRoundFill`, so the whole letter sewed as ONE
>    straight block with 4mm crisscross throws (the garbled small text).
>    The dot shortcut now has to PROVE block coverage ≥ the satin gate or it
>    falls through to the (perfect) medial columns. Max throw 4.2→1.15mm.
> 4. **Junction patches sewed as scribble** — residual wedges at junction
>    cores got a few jagged tatami rows at the object grain; small patches
>    (≤5mm) now sew as one satin block down their principal (covariance)
>    axis, with a coverage check falling back to tatami.
> Plus: SVG imports now run the same 0.4mm `underlapObjects` gap-proofing as
> the raster trace (color seams can't open hairlines under thread pull).
> All gated: 1,053 unit tests + bench + e2e green.
>
> Newly known issue (visible, low risk): a junction block's edge that faces
> the V-notch raycasts a sawtooth — structured, far better than the old
> scribble, but a future junction-aware cap could smooth it.
>
> **Progress log 6 (2026-07-15) — "perfect digitally": the second crest pass.**
> Driven by the same real crest at raw-stitch zoom. Landed:
> 1. **Stitch-time color-seam underlap** — generateDesign now extends each
>    earlier fill under (and across drawn gaps up to ~1.8mm to) later
>    neighbours, same-color included, on stitch clones (drawn shapes never
>    change; import-time underlap removed — one source of truth, never
>    doubled). Every bare hairline at the crest's red/navy/white seams closed.
> 2. **Turned-vs-field fill by MEASURED coverage** — the guidance field had
>    fixed precedence and sewed the arch at 0.85 coverage (bare crown, webbed
>    patches) while turningFill scored 1.00; the better one now wins per shape.
> 3. **Anti-crossing satin fans** — where consecutive throws crossed at a
>    bend, the inside endpoint now advances a minimum step (above the
>    short-stitch floor, or the emitter dedupes the pivot into outer chords).
> 4. **Rail low-pass for long traced bands** (≥40mm) — border rings and arches
>    stop pulsing with the trace's edge noise; lettering keeps its 3-tap.
> 5. **Sliver mends** — thin residual patches (curve-apex crescents) sew as
>    quiet spine-following runs, not tatami webs against the grain; solo
>    branches also got a relaxed width cap to reach their true edges at bends.
> Remaining polish, noted honestly: loop-column corner pinwheels at the crest
> shoulders, the Y junction block texture, arch lower-tip busy-ness.

**Question asked:** can this be *as good as Wilcom / Hatch* for digitizing images into machine
embroidery files?

**Short answer:** the stitch **engine** is already genuinely competitive — in several
places it uses the same algorithms the pros do, and it's cleaner, deterministic, and
measurable in ways their code isn't. But "as good as Wilcom/Hatch" is **not primarily a
code problem**, and the biggest thing standing between this project and that claim is not
an algorithm — it's **validation**: nothing here has been calibrated against, or verified
by, a real machine sew-out, and it can't read a single real-world `.pes`/`.dst` file in an
automated test. Everything else (content, manual-editing depth, signature features) is
work, not mystery.

This audit reconciles the optimistic internal docs (`gap-audit.md`, `parity-roadmap.md`,
`tooling-comparison.md`) with a fresh, evidence-cited read of the code. It complements the
engineering audit in [`AUDIT.md`](../AUDIT.md) (CSP, Pyodide, tests, a11y) rather than
repeating it.

> A note on the target. "Wilcom/Hatch" is two tiers. **Hatch** is the hobby/mid product built
> on Wilcom's engine — *Hatch parity is a realistic goal for this project.* **Wilcom
> EmbroideryStudio e4** is the industrial flagship (chenille, multi-decoration, PhotoStitch,
> 200+ ESA fonts, team networking). Matching *that* is a multi-year surface. This audit
> aims the roadmap at **Hatch parity first**, flagging where the flagship pulls further ahead.

---

## Verdict by area (scorecard)

| Area | Where it stands vs Hatch | Confidence |
|---|---|---|
| **Core stitch engine** (fills, satin, underlay, comp, routing) | **~80–90%.** Genuine parity on the fundamentals; a few real math holes. | High — code-verified |
| **Auto-digitize (logos/line-art)** | **~70%.** Strong for clean, limited-color art; the review workflow is above entry tools. | High |
| **Auto-digitize (photos/thread-painting)** | **~0%.** Explicit non-goal today. The single largest auto-digitize gap. | High |
| **Manual digitizing depth** (the pro daily workflow) | **~50%.** Missing the two most-used pro gestures (Bézier handles, satin-rail reshape). | High |
| **Lettering / monogramming** | **~40%.** Good baselines; weak per-letter control, only 13 fonts, satin fonts unreliable. | High |
| **Thread & color content** | **~15%.** Excellent matching *math*, but 44 generic colors and zero real brand charts. | High |
| **File formats** | **~40%.** 5 formats vs 30+; non-DST/PESv1 gated behind a 10 MB WASM download. | High |
| **Hooping & production** | **~30%.** No multi-hoop, no rotation, no large-design split; thin worksheet. | High |
| **Validation against reality (sew-outs, real fixtures)** | **~5%.** The credibility gap. Math is unproven on fabric. | High |
| **Engineering / reliability** | See `AUDIT.md`. CSP currently breaks import + most exports *in production*. | High |

**One-line summary:** *the algorithms are largely there; the calibration, content, manual
finesse, and production plumbing are not.*

---

## 1. The credibility gap — this is the real blocker (Tier 0)

Everything the project claims about stitch quality is **deterministic math that has never
touched fabric.** That is simultaneously its most interesting property and its biggest
liability versus Wilcom/Hatch, whose real moat is *decades of empirical calibration tables*
distilled from millions of actual stitch-outs.

Three concrete, closeable problems make the "parity" claim unproven today:

1. **No sew-out calibration.** The internal `gap-audit.md` says it plainly: the pull-comp
   model's two constants (`PULL_STRAIN`, `BACKING`) are "physically plausible but not yet
   fit to a real sew-out," and predictive compensation is gated on calibrating them. Density
   (0.30–0.40 mm), underlay insets, pull-comp (0.2 mm default), fabric multipliers — all are
   reasonable textbook numbers, none are validated on a hoop. **Until a design is stitched
   on a real machine on real stabilizer and measured, "as good as Wilcom" is a hypothesis.**

2. **No real third-party file fixtures.** (Also `AUDIT.md` §6.1–6.3, HIGH.) The round-trip
   test only decodes bytes the app itself produced — a bug shared by the encoder and decoder
   is invisible — and there is *zero* proof the app can read a `.pes`/`.dst` produced by an
   actual machine or by Wilcom itself. For a tool whose whole job is machine-file
   interchange, this is the highest-value test to add.

3. **The deployed product is partly broken.** (`AUDIT.md` §1, HIGH.) The enforced
   Content-Security-Policy blocks the PyPI fetch that *every import* and *JEF/EXP/VP3/PES-v6/
   appliqué* export depend on. It works in dev, fails on GitHub Pages. You cannot be "as good
   as Hatch" while import is dead on the live site.

**None of this is exotic.** It's a stitch-out rig, a handful of licensed sample files, a
worker + CSP fix, and honest measurement. But it must come **first** — it's what turns the
engine's math from a claim into a fact, and it will surface real calibration errors the unit
tests can't.

---

## 2. Core engine — the genuine strength (~80–90%)

Evidence-verified. This is not a toy; it's a two-stage digitizer with hand-digitizer
heuristics most hobby tools lack.

**At or near parity (code-confirmed):**

- **Fills:** concavity-aware tatami with boustrophedon cells + geodesic connectors and
  ¼-brick stagger (`fill.ts:463`); contour/echo via distance-transform iso-contours
  (`contour.ts:125`); gradient/density-ramp + 2-color error-diffusion blend (`fill.ts:488,
  1029`); true relief carving (`fill.ts:1148`); and **three** directional-fill solvers —
  spine-march turning, per-limb flow, and a harmonic guidance field (`turning.ts`,
  `field.ts:339`) with coverage self-checks. The guidance field is *above* typical hobby tools.
- **Satin:** medial-axis auto-columns that track stroke width incl. tapers/serifs
  (`medial.ts:678`), density auto-tighten on width (AmeFird-style, `satin.ts:107`), wide-column
  split with deterministic seam-scatter, short-stitch inset on inner curves (`satin.ts:44`),
  auto width-scaled pull-comp.
- **Underlay:** center-run / edge-walk / zigzag tiered by width+weight, concavity-aware
  tatami underlay, +45° second pass on heavy (`underlay.ts:149`).
- **Routing:** nearest-neighbour + Or-opt block reordering, A* buried-travel over a coverage
  raster to hide jumps instead of trimming (`index.ts:1361`) — genuinely ahead of basic
  greedy tools; internal bench shows ~1 trim / 1000 stitches.
- **QA:** short/long-stitch, out-of-hoop, pucker-density, over-wide-satin, and a nice
  **buried-detail** warning via z-order analysis (`validate.ts:145`).

**Real engine gaps (math/behavior, not content):**

- **G1 — One angle per fill region.** Angle variation only comes from the *automatic*
  solvers; a digitizer cannot hand-partition a region into angle blocks or drop multiple
  guide lines (Wilcom's hallmark turning-fill workflow). No radial fill. (`turning.ts`,
  `field.ts`)
- **G2 — Curved-fill coverage hole.** The project's own sharpened metric shows curved
  (turning/field) fills at **~87%** coverage and contour at ~94% vs ~99% for flat — rows
  spaced along the spine spread apart on the outer radius. Curvature-aware density is the
  fix, and it's already scoped in `gap-audit.md` #4.
- **G3 — Heuristic (not calibrated) compensation.** Pull/push use fixed coefficients; no
  fabric-fitted distortion model (ties back to Tier 0).
- **G4 — Push comp on satin only,** not fills; single lock-stitch style; no user-set
  per-object entry/exit points.
- **G5 — Greedy routing,** not global — flattered by the current single-region-heavy bench
  corpus (`index.ts:207`).

---

## 3. Auto-digitizing — strong for logos, absent for photos (~70% / ~0%)

The image→stitch path is a *segment-then-vectorize* pipeline (k-means++ quantize → denoise →
imagetracerjs contours → classify → clean → objects), with genuinely nice touches:
stack-don't-carve small features (`stack.ts`), boundary underlap gap-proofing
(`underlap.ts`), idealization of repeats/congruent circles (`idealize.ts`), primitive
recognition, and an OCR + manual-retype + guided-original-letterform text path.

**The five real gaps:**

1. **No photo-stitch / thread-painting / gradient mode** — the biggest auto-digitize gap.
   Photos are *detected and warned about*, not converted. The engine already has
   `multiBlendFill`/gradient styles, but the digitizer never drives them. This is Hatch
   *PhotoStitch* / Wilcom photo-flash territory.
2. **Segmentation rides on imagetracerjs**, a general raster tracer, not a stitch-aware
   segmenter; photographic input fragments and Bézier fidelity is capped by the library.
3. **Shape classification is threshold-driven** (mean-width/elongation constants), not a
   true column/complex-fill/branch decomposition — junctions from the medial-axis satin can
   fray, and the user only gets a whole-color auto/satin/outline switch.
4. **No real thread libraries** to snap to (see §5).
5. **Almost no digitizing-parameter control** in the dialog — no per-region density, angle,
   underlay type, pull-comp, or stitch length before/after tracing.

---

## 4. Manual digitizing depth — the pro daily workflow is half-there (~50%)

For clean everyday work the toolset is broad (run/bean, satin, two-rail column, tatami,
appliqué, shapes, paint-bucket, measure, node add/delete + corner↔curve, alignment,
grouping, layer reorder). But the **two most-used professional editing gestures are missing**,
and a few routine ones are engine-only:

1. **No true Bézier tangent handles.** Node smoothness is a binary corner/smooth flag driving
   a cardinal spline (`nodes.ts:22`). A digitizer cannot drag a curve's tangent
   length/direction — the single most-used gesture in Wilcom Reshape.
2. **Satin columns aren't reshape-editable.** After creation a satin has no editable nodes
   (`objects.ts:41`); only a global width slider. You can't move a rail point, add/delete
   rung pairs, taper a stroke, or fix a twist — core satin work.
3. **Single stitch angle per region; no angle-line network** (see G1).
4. **Boolean subtract/intersect exist in code but aren't in the UI** (`boolean.ts:230` vs
   `PropertiesPanel.tsx:312`) — only same-color merge is exposed. No interactive hole-punch.
5. **Lettering lacks per-letter control** — text is one merged fill object with global
   spacing; no per-pair kerning, per-glyph reshape/rotate/baseline nudge, no envelope
   distortion; true per-stroke satin lettering is reliable only on the one authored flagship
   font (Oswald). 13 fonts vs hundreds of ESA fonts.

Secondary: no explicit underlay-*type* picker (edge-run/zigzag/lattice), pull-comp exposed
only on satin, no numeric angle/position/size entry, no user-set entry/exit points.

---

## 5. Content — excellent math, empty shelves (~15% thread, ~40% formats)

The *algorithms* around content are strong; the *content itself* is nearly absent. This is
pure work (some of it licensing), not insight.

- **Thread catalogs: one generic 44-color chart.** Matching is solid CIELAB ΔE and
  deliberately brand-agnostic so real charts drop straight in (`match.ts:42`), but the code
  explicitly declines to ship Madeira/Isacord/Sulky/Robison-Anton data. Result: the worksheet
  renders brand/code as "—" and can't tell a user which spools to buy — a *core* deliverable
  of pro digitizing. **This is the highest-value content gap.**
- **Formats: 5 write / 5 read** (PES, DST, JEF, EXP, VP3) vs 30–40. Only DST + PES-v1 are
  native TS; everything else — plus *any appliqué* (STOP) — needs a ~10 MB Pyodide download
  the code itself notes fails on memory-constrained mobile. No HUS/VIP/XXX/SEW/PCS/TAP.
- **Import doesn't re-digitize** — every stitch run becomes a raw running object with
  `Imported N` colors (`embImport.ts:33`); no "convert stitches to objects."
- **Motif/pattern library is a 4-shape stub** (wave/chevron/diamond/cross, `motifs.ts:31`)
  shared across motif-fill/motif-run/carve. No pattern editor, no pattern-within-satin.
- **Fonts:** 13 faces, no user font import, no ESA/BX embroidery-font support.

---

## 6. Hooping & production — thin (~30%)

- **No hoop rotation, no multi-hooping, no large-design splitting** — oversized designs are
  only *flagged* (`info.ts:65`), never split or tiled. Multi-hooping and alignment stitches
  are standard pro features, entirely absent.
- **8 generic hoop presets**, no brand/machine-specific hoop libraries.
- **Worksheet** is decent for the home tier (color sequence, swatches, per-stop counts) but
  lacks bobbin estimate, per-color thread usage (for spool ordering), needle assignments, and
  stabilizer/setup notes. Two runtime estimates disagree (600 vs 700 spm across
  `worksheet.ts` and `info.ts`).

---

> **Progress log 13 (2026-11) — formats & stitch types.** Native EXP writer;
> appliqué STOPs now export natively in DST (colour-change pause) and PES
> (same-thread colour change, byte-identical to pyembroidery 1.5.1); Singer XXX
> and Barudan U01 added (Python path, import + export). All native writers
> re-verified against pyembroidery with `scripts/oracle-native.{ts,py}`.
> Cross-stitch fill, laydown foundation, and emboss satin landed.

## 7. Missing stitch types

- **Cross-stitch** — ✅ landed 2026-11: `fillStyle: "cross"`, one X per grid cell (1.5–4 mm), two-pass row method, no jumps inside a span.
- **Chenille** — absent. An entire Wilcom product tier (out of scope per internal roadmap,
  reasonable to defer).
- **Pattern-within-satin** (relief points inside a satin column) — ✅ landed 2026-11: satin "Emboss pattern" pins the throws along any motif (min 0.8 mm pieces).

---

## Prioritized roadmap

Ordered by *what actually blocks the "as good as Hatch" claim*, not by ease.

### Tier 0 — Prove the engine on reality (do first; unblocks every quality claim)
- **0.1** Fix the CSP so import + all exports work on the deployed site; move Pyodide to a
  Web Worker with abort/timeout (`AUDIT.md` §1, §2). *Without this the live product is
  partly broken.*
- **0.2** Commit real third-party `.pes`/`.dst` fixtures (with redistribution rights) + a
  Pyodide-backed import round-trip test; fuzz malformed bytes (`AUDIT.md` §6.1–6.3).
- **0.3** **Sew-out calibration loop.** Stitch a calibration design on a real machine,
  measure pull-in/registration, fit `PULL_STRAIN`/`BACKING` + density + underlay insets to
  the result. This is the one thing that converts "math parity" into *actual* parity.

### Tier 1 — Content parity (highest value/effort ratio; mostly work, not insight)
- **1.1** Ship real thread brand catalogs (Madeira/Isacord/RA/Sulky) — the matching engine
  already accepts them; this is a licensing/data-entry task with huge perceived value.
- **1.2** Expand the motif/pattern library (4 → dozens) + a simple pattern editor;
  pattern-within-satin.
- **1.3** More native formats (HUS/VIP/XXX/SEW) and native STOP so appliqué + JEF/EXP/VP3
  don't force the Pyodide path.
- **1.4** Lettering depth: per-pair kerning, per-glyph reshape/baseline nudge, reliable
  per-stroke satin for all fonts, more fonts, monogram frames.

### Tier 2 — Manual digitizing finesse (the pro daily gestures)
- **2.1** Bézier tangent handles on nodes (§4.1) — highest-impact editing change.
- **2.2** Editable satin rails: move rail points, add/delete rungs, taper (§4.2).
- **2.3** Multi-angle-line networks per fill region + radial fill (G1).
- **2.4** Expose boolean subtract/intersect + a hole-punch tool (§4.4).
- **2.5** Numeric entry (angle/position/size) and per-object entry/exit points.

### Tier 3 — Signature capability & the coverage math
- **3.1** Curvature-aware density to close the ~87% curved-fill coverage hole (G2) — already
  scoped internally, now measurable.
- **3.2** **Photo-stitch / thread-painting mode** — the flagship differentiator; drive the
  existing blend/gradient fills from a photographic segmenter.
- **3.3** Multi-hooping + hoop rotation + large-design splitting.
- **3.4** Density heatmap overlay; richer worksheet (bobbin, per-color usage, needle/setup);
  reconcile the runtime constants.

### Tier 4 — Reach / defer
- Cross-stitch (if targeting that market); chenille (large, likely out of scope);
  global-optimal routing; a true fabric-simulation-in-the-loop optimizer.

---

## Bottom line

Buttery Stitches is a **remarkably strong engineering achievement** — the engine is
algorithmically credible, deterministic, and (uniquely) measurable, and for clean logo/text
digitizing on a well-calibrated setup it can already produce good files. The internal claim
of "math parity with the commercial leaders on the fundamentals" is **largely defensible from
the code.**

But "as good as Wilcom/Hatch" is decided by four things the code alone can't deliver:
**(1) proof on real fabric** (calibration + real fixtures — Tier 0), **(2) content** (threads,
fonts, motifs, formats — Tier 1), **(3) manual finesse** (Bézier + satin-rail editing —
Tier 2), and **(4) signature features** (photo-stitch, multi-hooping — Tier 3). The good news:
almost none of it is a research problem. It's a stitch-out rig, a data-entry effort, a
handful of editing tools, and one genuinely new feature. Do Tier 0 first — everything else is
built on believing the stitches.

### Progress log 8 — perfection sweep 2: the stress corpus (2026-08-08)

The sweep harness moved into the repo (`src/lib/bench/sweep.ts`) with three
committed stress designs (`src/lib/bench/corpus/`): lettering at 4/6/10mm +
a 120° arch, ring bands at 1.5/2.5/4mm + a rounded-square, and shape samplers
(star/heart/triangle, two sizes). `corpusSweep.test.ts` gates every object:
coverage ≥0.97 (≥0.93 for hairline-stroke regions, deliberately — see below),
bare ≤3mm², ZERO mid-air crossings, zero density danger cells.

Defect classes found and fixed:
- **Small-text collapse**: a text object is one region with a component per
  glyph; processed as one blob the grid starves small glyphs (4mm lettering
  measured 0.77 coverage, dots skipped entirely). `acceptableSatin` now splits
  components and pipelines each at its own scale; `meanStrokeWidthMm` is
  containment-depth-aware (was: "ring 0 is the outer", read 0 on text).
- **Hairline strokes bean, not satin**: strokes under 0.75mm sew as a
  de-looped triple-run down the centerline — the professional treatment for
  4mm lettering; satin at that width bleeds past the letterform and welds
  neighbouring glyphs. Their coverage gate is 0.93 because a run credits less
  halo than a ladder — a documented allowance, not a loophole.
- **Tip piles cross**: at any sharp taper (triangle apex, heart point, arch
  tip) rows shorter than a stitch piled into crossing scribbles. Every fill
  pass is now de-looped, INCLUDING after the short-stitch drop (merging
  sub-minimum penetrations fuses clean throws into crossing chords — two
  emission paths had this).
- **Plain tatami had no residual mend pass** (satin and turned did): a
  heart's point measured 3.8mm² bare after de-looping. It mends now, measured
  against the geometry that actually sews.
- **Crescent patches sprayed**: `smallPatchSatinBlock` gained a straightness
  gate (patch must fill ≥55% of its principal-axis box) so curved crescents
  take quiet tatami rows instead of a straight block across the counter.

### Progress log 9 — "Re-set as text" in-app (2026-08-08)

The crest rescue is now a feature, not a hand-run script: select traced
lettering (one object or several), Properties → **Re-set as text…**, type the
words, pick a font — the selection is replaced by authored type fitted to its
exact union footprint (vertical strips auto-detected and rotated, the run
stretched to match extended faces, small text emboldened past the satin
threshold via ring offset). One undo restores the traced originals. Backed by
`lib/text/retype.ts` (pure, unit-tested), `replaceObjects` (atomic store
action), a live stitch preview in the dialog, and a DOM test of the full
replace-and-undo path.

### Progress log 10 — deliberate hand authoring (2026-08-09)

Two layers landed. (1) AUTO-authoring: every font — bundled or user-imported —
now derives per-glyph stroke centerlines from a skeleton of the clean glyph
(cached per font, transformed with the glyph through stretch/arch/retype),
competing against the auto skeleton on measured coverage. Hard faces improved
measurably (Dancing Script 8mm bare 2.6→0.8mm²; Playfair 5mm cov
0.955→0.973). (2) HAND-authoring: the stroke editor (Properties → Edit satin
strokes…) shows any fill object's stroke centerlines — auto-derived as the
starting point — with drag-to-adjust points, draw-new-stroke, per-stroke
delete, reset-to-auto and a live stitch preview; saves onto the object
(one undo) and the engine's authored path snaps them to the true outline.
This is the per-stroke control a hand digitizer has — the "ESA font" answer,
per object today; per-font glyph libraries remain the natural extension.

### Progress log 11 — font stroke library + studio essentials (2026-08-09)

- **Font-level stroke library**: hand-authored glyph strokes save per
  (font, letter) to the browser (IndexedDB + sync mirror), keyed in the same
  normalized frame as the built-in authored alphabet. Layout priority is now
  user library → hand-authored alphabet → auto-derived, so one correction
  applies to every future use of that letter — including custom fonts. The
  stroke editor gains "Also save per-letter to this font".
- **Copy/Paste stitch style**: one object's full stitch recipe (density, fill
  style, underlay, angle — not geometry/color) applies to any selection in one
  undo step.
- **Starter templates**: three quality-gated one-click designs (name patch,
  monogram badge, team arc) on the blank-slate panel, generated live by the
  current engine and gated by the same sweep as the corpus.
- Help quick-start now teaches the lettering rescue tools.

### Progress log 12 — studio Canva-ization (2026-08-12)

Wave 1: visible TEXT/IMAGE/SHAPES captions in the top bar; template text
carries its full TextSpec (was baked geometry — uneditable); loading a
template auto-selects its text; a floating SELECTION QUICK BAR gives every
selection its verbs (Edit text pre-filled, Duplicate, Delete); quick sizes
named for their real use (Name 0.5" … Hero 3"). Wave 2: on-canvas text
resizing (A−/A+ stepping a standard-size ladder via relayoutTextObject —
re-lays from the stored spec, preserves the center). Mobile text wizard
shows a crop of each detected text area beside its input.
