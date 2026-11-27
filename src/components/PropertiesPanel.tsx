import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  SlidersHorizontal,
  AlignStartVertical,
  AlignCenterVertical,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignCenterHorizontal,
  AlignEndHorizontal,
  AlignHorizontalDistributeCenter,
  AlignVerticalDistributeCenter,
  SendToBack,
  BringToFront,
  ChevronUp,
  ChevronDown,
  Group,
  Ungroup,
  Combine,
  Split,
  Spline,
  Magnet,
  SquaresIntersect,
  Minus,
  Plus,
  Trash2,
  Check,
  Type as TypeIcon,
  X,
  PenLine as PenLineIcon,
  Copy as CopyIcon,
  ClipboardPaste as ClipboardPasteIcon,
} from "lucide-react";
import { alignObjects, distributeObjects, type AlignEdge } from "../lib/arrange";
import { designBounds, scaleAllPaths, translateAllPaths } from "../lib/layout";
import { useProjectStore } from "../store/projectStore";
import { useEditorStore, type PropertiesTab } from "../store/editorStore";
import ColorSelect from "./ColorSelect";
import { DEFAULT_PARAMS } from "../types/project";
import type {
  EmbObject,
  EmbObjectParams,
  Path,
  ThreadColor,
  UnderlayType,
} from "../types/project";
import { newId } from "../lib/id";
import { convertObjectType, satinWidthOf, setSatinWidth } from "../lib/objects";
import { splitRegionComponents } from "../lib/regions";

// Lazy: pulls in opentype.js + fonts only when re-setting traced text.
const RetypeTextDialog = lazy(() => import("./RetypeTextDialog"));
// Lazy: the hand-authoring stroke editor.
const StrokeEditorDialog = lazy(() => import("./StrokeEditorDialog"));
import { toast } from "../store/toastStore";
import { motifsByGroup } from "../lib/engine/motifs";
import { buildOutline, DEFAULT_OUTLINE_WIDTH } from "../lib/outline";
import { generateObjectStitches } from "../lib/engine";
import DesignPanel from "./DesignPanel";

/**
 * Right panel: parameters for the current selection plus thread-color
 * management. Live stitch counts and validation warnings arrive with the
 * stitch engine (Phase 3).
 */
const TABS: { id: PropertiesTab; label: string }[] = [
  { id: "object", label: "Object" },
  { id: "arrange", label: "Arrange" },
  { id: "design", label: "Design" },
  { id: "threads", label: "Threads" },
];

export default function PropertiesPanel() {
  const objects = useProjectStore((s) => s.project.objects);
  const selectedIds = useProjectStore((s) => s.selectedIds);
  const updateObject = useProjectStore((s) => s.updateObject);
  const updateObjectParams = useProjectStore((s) => s.updateObjectParams);
  const smoothObjects = useProjectStore((s) => s.smoothObjects);
  const tab = useEditorStore((s) => s.propertiesTab);
  const setTab = useEditorStore((s) => s.setPropertiesTab);
  const setPropertiesOpen = useEditorStore((s) => s.setPropertiesOpen);

  const selected = useMemo(
    () => objects.filter((o) => selectedIds.includes(o.id)),
    [objects, selectedIds],
  );
  const [showRetype, setShowRetype] = useState(false);
  const [strokeEditId, setStrokeEditId] = useState<string | null>(null);
  const copiedStyle = useEditorStore((s) => s.copiedStyle);
  const setCopiedStyle = useEditorStore((s) => s.setCopiedStyle);
  const applyParamsTo = useProjectStore((s) => s.applyParamsTo);

  // Selecting an object from nothing jumps to its properties — the tab is
  // otherwise sticky, so picking an object while parked on Design/Threads
  // showed the wrong pane. Only the empty→selected transition switches (and
  // Arrange is left alone), so it never fights the user mid-workflow.
  const prevSelCount = useRef(selectedIds.length);
  useEffect(() => {
    if (selectedIds.length > 0 && prevSelCount.current === 0 && tab !== "arrange") {
      setTab("object");
    }
    prevSelCount.current = selectedIds.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIds]);

  return (
    <aside
      aria-label="Properties and threads"
      className="flex h-full w-64 shrink-0 flex-col border-l border-navy/25 bg-butter-100 pb-[env(safe-area-inset-bottom)]"
    >
      <div className="flex items-center gap-1.5 border-b border-ink/20 px-3 py-2.5 font-label text-xs font-semibold uppercase tracking-[0.18em] text-ink-deep">
        <SlidersHorizontal size={14} className="text-ink-deep" aria-hidden /> Properties
        {/* In-panel close for the slide-over drawer (below xl): the top-bar
            toggle that opened it is a thumb-stretch away on a phone. Inline
            panels at xl+ keep only the top-bar toggle. */}
        <button
          onClick={() => setPropertiesOpen(false)}
          aria-label="Close properties"
          className="tap-target -my-1.5 ml-auto grid h-8 w-8 place-items-center rounded text-navy/60 hover:bg-butter-200 hover:text-ink xl:hidden"
        >
          <X size={15} />
        </button>
      </div>

      {/* Tabs keep each area focused so the panel is never one long scroll. */}
      <div role="tablist" aria-label="Properties sections" className="flex border-b border-ink/20 bg-butter-100">
        {TABS.map((t) => {
          const on = tab === t.id;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={on}
              onClick={() => setTab(t.id)}
              className={`flex-1 border-b-2 px-1 py-1.5 font-label text-[10px] font-semibold uppercase tracking-wide transition-colors ${
                on
                  ? "border-ink text-ink"
                  : "border-transparent text-navy/80 hover:bg-butter-200/60 hover:text-navy"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto" role="tabpanel">
        {tab === "design" && <DesignPanel />}

        {tab === "arrange" &&
          (selected.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
              <SlidersHorizontal size={22} className="text-ink/25" aria-hidden />
              <p className="font-body text-sm text-navy/80">
                Select one or more objects to align, order, group, merge, or split them.
              </p>
            </div>
          ) : (
            <ArrangeSection />
          ))}

        {tab === "threads" && <ThreadColors />}

        {tab === "object" &&
          (selected.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
              <SlidersHorizontal size={22} className="text-ink/25" aria-hidden />
              <p className="font-body text-sm text-navy/80">
                Select an object to fine-tune its stitches.
              </p>
            </div>
          ) : selected.length > 1 ? (
            <div className="flex flex-col gap-3 px-3 py-4 text-center font-body text-sm text-navy/80">
              <div>
                {selected.length} objects selected. Use the <b>Arrange</b> tab to align,
                group, or merge them.
              </div>
              <RetypeButton onOpen={() => setShowRetype(true)} />
              <StyleClipboardButtons
                canCopy={false}
                onCopy={() => {}}
                canPaste={!!copiedStyle}
                onPaste={() => copiedStyle && applyParamsTo(selected.map((o) => o.id), copiedStyle)}
              />
            </div>
          ) : (
            <>
              <ObjectProperties
                object={selected[0]}
                onName={(name) => updateObject(selected[0].id, { name })}
                // Converting type also rebuilds geometry to satisfy the new
                // type's invariant (satin = rail pair, running/fill = one
                // polyline).
                onType={(type) =>
                  updateObject(
                    selected[0].id,
                    convertObjectType(selected[0], type),
                  )
                }
                onColor={(colorId) => updateObject(selected[0].id, { colorId })}
                onPaths={(paths) => updateObject(selected[0].id, { paths })}
                onParam={(patch) => updateObjectParams(selected[0].id, patch)}
              />
              {selected[0].type === "fill" && (
                <OutlineControl fill={selected[0]} />
              )}
              <div className="border-b border-navy/25 p-3">
                <button
                  onClick={() => smoothObjects([selected[0].id])}
                  disabled={selected[0].type === "satin"}
                  data-tip="Round corners into flowing curves"
                  className="tap-target flex w-full items-center justify-center gap-1.5 rounded-sm border border-ink/25 bg-cream py-1.5 text-sm text-ink-deep hover:bg-butter-200 disabled:opacity-40 disabled:hover:bg-cream"
                >
                  <Spline size={15} /> Smooth lines &amp; curves
                </button>
              </div>
              {selected[0].type === "fill" && (
                <div className="flex flex-col gap-2 border-b border-navy/25 p-3">
                  <StyleClipboardButtons
                    canCopy
                    onCopy={() => setCopiedStyle({ ...selected[0].params })}
                    canPaste={!!copiedStyle}
                    onPaste={() => copiedStyle && applyParamsTo([selected[0].id], copiedStyle)}
                  />
                  {!selected[0].text && <RetypeButton onOpen={() => setShowRetype(true)} />}
                  <button
                    onClick={() => setStrokeEditId(selected[0].id)}
                    data-tip="Hand-author the satin strokes — full control of where every column runs"
                    className="tap-target flex w-full items-center justify-center gap-1.5 rounded-sm border border-ink/25 bg-cream py-1.5 text-sm text-ink-deep hover:bg-butter-200"
                  >
                    <PenLineIcon size={15} /> Edit satin strokes…
                  </button>
                </div>
              )}
            </>
          ))}
      </div>
      {showRetype && (
        <Suspense fallback={null}>
          <RetypeTextDialog onClose={() => setShowRetype(false)} />
        </Suspense>
      )}
      {strokeEditId && (
        <Suspense fallback={null}>
          <StrokeEditorDialog objectId={strokeEditId} onClose={() => setStrokeEditId(null)} />
        </Suspense>
      )}
    </aside>
  );
}

/** Stitch-style clipboard: copy one object's full stitch recipe (density,
 *  fill style, underlay, angle, pull comp — not its geometry or color) and
 *  apply it to any other objects. The fastest way to make a design coherent. */
function StyleClipboardButtons({
  canCopy,
  onCopy,
  canPaste,
  onPaste,
}: {
  canCopy: boolean;
  onCopy: () => void;
  canPaste: boolean;
  onPaste: () => void;
}) {
  return (
    <div className="flex gap-2">
      {canCopy && (
        <button
          onClick={onCopy}
          data-tip="Copy this object's stitch settings (not its shape or color)"
          className="tap-target flex flex-1 items-center justify-center gap-1.5 rounded-sm border border-ink/25 bg-cream py-1.5 text-sm text-ink-deep hover:bg-butter-200"
        >
          <CopyIcon size={14} /> Copy style
        </button>
      )}
      <button
        onClick={onPaste}
        disabled={!canPaste}
        data-tip="Apply the copied stitch settings to the selection"
        className="tap-target flex flex-1 items-center justify-center gap-1.5 rounded-sm border border-ink/25 bg-cream py-1.5 text-sm text-ink-deep hover:bg-butter-200 disabled:opacity-40"
      >
        <ClipboardPasteIcon size={14} /> Paste style
      </button>
    </div>
  );
}

/** "Re-set as text" entry: the traced-lettering rescue. Traced letters sew
 *  ragged; setting the words in a real font fitted to the same footprint is
 *  the professional fix (see lib/text/retype). */
function RetypeButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      data-tip="Replace traced lettering with clean type in the same spot"
      className="tap-target flex w-full items-center justify-center gap-1.5 rounded-sm border border-ink/25 bg-cream py-1.5 text-sm text-ink-deep hover:bg-butter-200"
    >
      <TypeIcon size={15} /> Re-set as text…
    </button>
  );
}

// ---------------------------------------------------------------------------

/** A compact icon button used by the Arrange controls. */
function ArrangeBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      data-tip={label}
      aria-label={label}
      className="tap-target grid h-8 flex-1 place-items-center rounded-sm border border-ink/25 bg-cream text-ink-deep hover:bg-butter-200 disabled:opacity-40 disabled:hover:bg-cream"
    >
      {children}
    </button>
  );
}

/**
 * Align, distribute, and re-order the current selection. Align uses the
 * selection's combined box (2+) or the hoop (a lone object); distribute needs 3+;
 * order moves objects in the stitch sequence (later = sits on top).
 */
function ArrangeSection() {
  const objects = useProjectStore((s) => s.project.objects);
  const selectedIds = useProjectStore((s) => s.selectedIds);
  const hoop = useProjectStore((s) => s.project.hoop);
  const updateProject = useProjectStore((s) => s.updateProject);
  const moveOrder = useProjectStore((s) => s.moveOrder);
  const groupObjects = useProjectStore((s) => s.groupObjects);
  const ungroupObjects = useProjectStore((s) => s.ungroupObjects);
  const mergeObjects = useProjectStore((s) => s.mergeObjects);
  const booleanObjects = useProjectStore((s) => s.booleanObjects);
  const splitRegion = useProjectStore((s) => s.splitRegion);
  const weldObject = useProjectStore((s) => s.weldObject);
  const n = selectedIds.length;
  const selectedSet = new Set(selectedIds);
  const anyGrouped = objects.some((o) => selectedSet.has(o.id) && o.groupId);
  const selectedObjs = useMemo(
    () => objects.filter((o) => selectedSet.has(o.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [objects, selectedIds],
  );
  // Merge needs 2+ fills of one color; split needs a lone fill with 2+ pieces.
  const canMerge =
    selectedObjs.length >= 2 &&
    selectedObjs.every(
      (o) => o.type === "fill" && o.colorId === selectedObjs[0].colorId,
    );
  const splitTarget =
    selectedObjs.length === 1 && selectedObjs[0].type === "fill"
      ? selectedObjs[0]
      : null;
  const canSplit = useMemo(
    () => !!splitTarget && splitRegionComponents(splitTarget.paths).length > 1,
    [splitTarget],
  );
  // Weld needs a lone fill plus at least one other fill to butt against.
  const canWeld =
    !!splitTarget && objects.some((o) => o.id !== splitTarget.id && o.type === "fill");
  // Subtract/intersect need 2+ fills selected (any color — unlike merge).
  const canBoolean =
    selectedObjs.length >= 2 && selectedObjs.every((o) => o.type === "fill");
  if (n === 0) return null;

  const align = (edge: AlignEdge) =>
    updateProject({ objects: alignObjects(objects, selectedIds, edge, hoop) });
  const distribute = (axis: "h" | "v") =>
    updateProject({ objects: distributeObjects(objects, selectedIds, axis) });

  // Exact numeric position/size of the selection's bounding box (top-left corner
  // + width/height, mm). Also a keyboard-only authoring path: a user who can't
  // drag on the canvas can still place and size objects precisely here.
  const bounds = designBounds(selectedObjs);
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const applyRect = (patch: { xMm?: number; yMm?: number; wMm?: number; hMm?: number }) => {
    if (!bounds) return;
    const curW = bounds.maxX - bounds.minX;
    const curH = bounds.maxY - bounds.minY;
    const sx = patch.wMm != null && patch.wMm > 0 && curW > 0 ? patch.wMm / curW : 1;
    const sy = patch.hMm != null && patch.hMm > 0 && curH > 0 ? patch.hMm / curH : 1;
    let next = selectedObjs;
    if (sx !== 1 || sy !== 1)
      next = scaleAllPaths(next, sx, sy, { x: bounds.minX, y: bounds.minY });
    const dx = (patch.xMm ?? bounds.minX) - bounds.minX;
    const dy = (patch.yMm ?? bounds.minY) - bounds.minY;
    if (dx !== 0 || dy !== 0) next = translateAllPaths(next, dx, dy);
    const map = new Map(next.map((o) => [o.id, o]));
    updateProject({ objects: objects.map((o) => map.get(o.id) ?? o) });
  };

  return (
    <div className="flex flex-col gap-2 border-b border-navy/25 p-3 text-sm">
      <span className="font-label text-xs font-semibold uppercase tracking-[0.1em] text-ink-deep">
        Arrange
      </span>

      {bounds && (
        <>
          <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
            Position &amp; size (mm)
          </span>
          <div className="grid grid-cols-2 gap-1.5">
            <NumberField label="X" value={round1(bounds.minX)} step={1} onChange={(v) => applyRect({ xMm: v })} />
            <NumberField label="Y" value={round1(bounds.minY)} step={1} onChange={(v) => applyRect({ yMm: v })} />
            <NumberField label="W" value={round1(bounds.maxX - bounds.minX)} step={1} min={0.5} onChange={(v) => applyRect({ wMm: v })} />
            <NumberField label="H" value={round1(bounds.maxY - bounds.minY)} step={1} min={0.5} onChange={(v) => applyRect({ hMm: v })} />
          </div>
        </>
      )}

      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
        {n >= 2 ? "Align selection" : "Align in hoop"}
      </span>
      <div className="flex gap-1">
        <ArrangeBtn label="Align left" onClick={() => align("left")}><AlignStartVertical size={15} /></ArrangeBtn>
        <ArrangeBtn label="Align centers (horizontal)" onClick={() => align("hcenter")}><AlignCenterVertical size={15} /></ArrangeBtn>
        <ArrangeBtn label="Align right" onClick={() => align("right")}><AlignEndVertical size={15} /></ArrangeBtn>
        <ArrangeBtn label="Align top" onClick={() => align("top")}><AlignStartHorizontal size={15} /></ArrangeBtn>
        <ArrangeBtn label="Align middles (vertical)" onClick={() => align("vcenter")}><AlignCenterHorizontal size={15} /></ArrangeBtn>
        <ArrangeBtn label="Align bottom" onClick={() => align("bottom")}><AlignEndHorizontal size={15} /></ArrangeBtn>
      </div>

      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
        Distribute {n < 3 && <span className="normal-case tracking-normal text-ink/40">(needs 3+)</span>}
      </span>
      <div className="flex gap-1">
        <ArrangeBtn label="Distribute horizontally" disabled={n < 3} onClick={() => distribute("h")}>
          <AlignHorizontalDistributeCenter size={15} />
        </ArrangeBtn>
        <ArrangeBtn label="Distribute vertically" disabled={n < 3} onClick={() => distribute("v")}>
          <AlignVerticalDistributeCenter size={15} />
        </ArrangeBtn>
      </div>

      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
        Order
      </span>
      <div className="flex gap-1">
        <ArrangeBtn label="Send to back (stitch first)" onClick={() => moveOrder(selectedIds, "first")}><SendToBack size={15} /></ArrangeBtn>
        <ArrangeBtn label="Backward (stitch earlier)" onClick={() => moveOrder(selectedIds, "earlier")}><ChevronUp size={15} /></ArrangeBtn>
        <ArrangeBtn label="Forward (stitch later)" onClick={() => moveOrder(selectedIds, "later")}><ChevronDown size={15} /></ArrangeBtn>
        <ArrangeBtn label="Bring to front (stitch last)" onClick={() => moveOrder(selectedIds, "last")}><BringToFront size={15} /></ArrangeBtn>
      </div>

      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
        Group
      </span>
      <div className="flex gap-1">
        <ArrangeBtn label="Group" disabled={n < 2} onClick={() => groupObjects(selectedIds)}>
          <Group size={15} />
        </ArrangeBtn>
        <ArrangeBtn label="Ungroup" disabled={!anyGrouped} onClick={() => ungroupObjects(selectedIds)}>
          <Ungroup size={15} />
        </ArrangeBtn>
      </div>

      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">
        Regions
      </span>
      <div className="flex gap-1">
        <ArrangeBtn
          label="Merge regions (same-color fills)"
          disabled={!canMerge}
          onClick={() => {
            mergeObjects(selectedIds);
            toast(`Merged ${selectedObjs.length} regions`, "success");
          }}
        >
          <Combine size={15} />
        </ArrangeBtn>
        <ArrangeBtn
          label="Split into separate pieces"
          disabled={!canSplit}
          onClick={() => {
            if (!splitTarget) return;
            const count = splitRegionComponents(splitTarget.paths).length;
            splitRegion(splitTarget.id);
            toast(`Split into ${count} regions`, "success");
          }}
        >
          <Split size={15} />
        </ArrangeBtn>
        <ArrangeBtn
          label="Weld edge to neighbors (seamless seam)"
          disabled={!canWeld}
          onClick={() => {
            if (!splitTarget) return;
            weldObject(splitTarget.id);
            toast("Welded edge to neighbors", "success");
          }}
        >
          <Magnet size={15} />
        </ArrangeBtn>
        <ArrangeBtn
          label="Subtract top shape(s) from bottom (punch a hole)"
          disabled={!canBoolean}
          onClick={() => {
            booleanObjects(selectedIds, "subtract");
            toast("Subtracted overlap", "success");
          }}
        >
          <Minus size={15} />
        </ArrangeBtn>
        <ArrangeBtn
          label="Intersect — keep only the overlap"
          disabled={!canBoolean}
          onClick={() => {
            booleanObjects(selectedIds, "intersect");
            toast("Kept overlap", "success");
          }}
        >
          <SquaresIntersect size={15} />
        </ArrangeBtn>
      </div>
    </div>
  );
}

function ObjectProperties({
  object,
  onName,
  onType,
  onColor,
  onPaths,
  onParam,
}: {
  object: EmbObject;
  onName: (name: string) => void;
  onType: (type: EmbObject["type"]) => void;
  onColor: (colorId: string) => void;
  onPaths: (paths: Path[]) => void;
  onParam: (patch: Partial<EmbObjectParams>) => void;
}) {
  const colors = useProjectStore((s) => s.project.colors);
  const p = object.params;

  // Live stitch count for the selected object (recomputed only when it changes).
  // null = the engine THREW for this object — show that honestly instead of a
  // plausible-looking 0 that masks a real failure.
  const stitchCount = useMemo(() => {
    try {
      const { underlay, main } = generateObjectStitches(object);
      return underlay.length + main.length;
    } catch (err) {
      console.error("Stitch generation failed for object", object.id, err);
      return null;
    }
  }, [object]);

  return (
    <div className="flex flex-col gap-3 border-b border-navy/25 p-3 text-sm">
      <Field label="Name">
        <CommitInput value={object.name} onCommit={onName} />
      </Field>

      <Field label="Stitch type">
        <select
          value={object.type}
          onChange={(e) => onType(e.target.value as EmbObject["type"])}
          className="select"
        >
          <option value="running">Running</option>
          <option value="satin">Satin</option>
          <option value="fill">Fill</option>
        </select>
      </Field>

      <Field label="Thread color">
        <ColorSelect value={object.colorId} colors={colors} onChange={onColor} label="Thread color" />
      </Field>

      {object.type === "running" && (
        <>
          <NumberField
            label="Stitch length (mm)"
            value={p.stitchLength ?? DEFAULT_PARAMS.stitchLength}
            step={0.1}
            min={0.5}
            onChange={(v) => onParam({ stitchLength: v })}
          />
          <Field label="Line weight">
            <select
              value={p.beanRepeats ?? DEFAULT_PARAMS.beanRepeats}
              onChange={(e) => onParam({ beanRepeats: Number(e.target.value) })}
              className="select"
            >
              <option value={0}>Single</option>
              <option value={3}>Bold — triple (3×)</option>
              <option value={5}>Bolder — bean (5×)</option>
              <option value={7}>Boldest — bean (7×)</option>
            </select>
          </Field>
          <Field label="Motif run">
            <select
              value={p.motifRun ?? "none"}
              onChange={(e) => onParam({ motifRun: e.target.value })}
              className="select"
            >
              <option value="none">None (plain line)</option>
              <MotifOptions />
            </select>
          </Field>
          {p.motifRun && p.motifRun !== "none" && (
            <NumberField
              label="Motif size (mm)"
              value={p.motifSizeMm ?? DEFAULT_PARAMS.motifSizeMm}
              step={0.5}
              min={1}
              onChange={(v) => onParam({ motifSizeMm: v })}
            />
          )}
        </>
      )}

      {(object.type === "fill" || object.type === "satin") && (
        <NumberField
          label="Density (mm/row)"
          hint="Gap between rows — smaller packs stitches tighter (heavier, stiffer); larger is lighter."
          value={p.density ?? DEFAULT_PARAMS.density}
          step={0.05}
          min={0.1}
          onChange={(v) => onParam({ density: v })}
        />
      )}

      {object.type === "fill" && (
        <NumberField
          label="Stitch length (mm)"
          value={p.fillStitchLength ?? DEFAULT_PARAMS.fillStitchLength}
          step={0.5}
          min={1}
          onChange={(v) => onParam({ fillStitchLength: v })}
        />
      )}

      {object.type === "fill" && !p.applique && (
        <Field label="Stitch style">
          <select
            value={p.fillStyle ?? DEFAULT_PARAMS.fillStyle}
            onChange={(e) => {
              const fillStyle = e.target.value as
                | "tatami"
                | "satin"
                | "contour"
                | "gradient"
                | "motif"
                | "blend"
                | "sketch"
                | "crosshatch"
                | "fur"
                | "cross";
              // Default the second color so a blend renders the moment it's picked.
              const blendColorId =
                fillStyle === "blend" && !p.blendColorId
                  ? colors.find((c) => c.id !== object.colorId)?.id ?? object.colorId
                  : p.blendColorId;
              // Density follows the style family: the open sketch styles want
              // ~0.8mm rows (their texture IS the look) where solids pack at
              // ~0.32 — switching styles without moving density either buries
              // the sketch texture or leaves a solid airy. Only auto-adjust
              // when the current value clearly belongs to the OTHER family, so
              // a deliberate in-family setting is never fought.
              const open = fillStyle === "sketch" || fillStyle === "crosshatch";
              const wasOpen = p.fillStyle === "sketch" || p.fillStyle === "crosshatch";
              const cur = p.density ?? DEFAULT_PARAMS.density;
              const density = open && cur < 0.6 ? 0.8 : !open && wasOpen && cur > 0.5 ? 0.32 : undefined;
              onParam(density !== undefined ? { fillStyle, blendColorId, density } : { fillStyle, blendColorId });
            }}
            className="select"
          >
            <option value="tatami">Solid fill (tatami)</option>
            <option value="satin">Satin columns</option>
            <option value="contour">Contour (echo the shape)</option>
            <option value="gradient">Gradient (shaded)</option>
            <option value="sketch">Sketch (light, open rows)</option>
            <option value="crosshatch">Crosshatch (sketch, two angles)</option>
            <option value="fur">Fur (each lock turns with its flow)</option>
            <option value="blend">Multi-blend (two threads)</option>
            <option value="motif">Motif (decorative)</option>
            <option value="cross">Cross-stitch (grid of X's)</option>
          </select>
        </Field>
      )}

      {object.type === "fill" && p.fillStyle === "cross" && (
        <NumberField
          label="Cross size (mm)"
          hint="Side of each square cell. 2–3 mm reads as classic cross-stitch; the engine keeps it between 1.5 and 4 mm so every X sews cleanly."
          value={p.crossSizeMm ?? DEFAULT_PARAMS.crossSizeMm}
          step={0.25}
          min={1.5}
          max={4}
          onChange={(v) => onParam({ crossSizeMm: v })}
        />
      )}

      {object.type === "fill" && p.fillStyle === "blend" && (
        <Field label="Blend to color">
          <ColorSelect
            value={p.blendColorId ?? colors.find((c) => c.id !== object.colorId)?.id ?? object.colorId}
            colors={colors}
            onChange={(id) => onParam({ blendColorId: id })}
            label="Blend to color"
          />
        </Field>
      )}

      {object.type === "fill" && p.fillStyle === "motif" && (
        <>
          <Field label="Motif">
            <select
              value={p.motif ?? DEFAULT_PARAMS.motif}
              onChange={(e) => onParam({ motif: e.target.value })}
              className="select"
            >
              <MotifOptions />
            </select>
          </Field>
          <NumberField
            label="Motif size (mm)"
            value={p.motifSizeMm ?? DEFAULT_PARAMS.motifSizeMm}
            step={0.5}
            min={1}
            onChange={(v) => onParam({ motifSizeMm: v })}
          />
        </>
      )}

      {object.type === "fill" && p.fillStyle !== "motif" && p.fillStyle !== "cross" && (
        <Disclosure title="Advanced fill">
          <Field label="Carve pattern">
            <select
              value={p.carve ?? "none"}
              onChange={(e) => onParam({ carve: e.target.value })}
              className="select"
            >
              <option value="none">None</option>
              <MotifOptions />
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm text-navy">
            <input
              type="checkbox"
              checked={!!p.applique}
              onChange={(e) => onParam({ applique: e.target.checked })}
              className="accent-ink"
            />
            Appliqué (placement → stop → tackdown → stop → cover)
          </label>
          <Field label="Laydown (towels / fleece)">
            <select
              value={p.laydown ?? DEFAULT_PARAMS.laydown}
              onChange={(e) => onParam({ laydown: e.target.value as "auto" | "on" | "off" })}
              className="select"
              title="An open grid sewn first to flatten the nap so the fill doesn't sink into the loops."
            >
              <option value="auto">Auto (on for pile fabric)</option>
              <option value="on">Always</option>
              <option value="off">Never</option>
            </select>
          </Field>
        </Disclosure>
      )}

      {object.type === "fill" &&
        (p.flowPath || p.directionDeg != null ? (
          // A painted grain (Direction tool) overrides the auto angle — a straight
          // drag is a fixed angle, a curve is a flow the rows follow. One click resets
          // both back to the automatic direction.
          <Field label="Direction">
            <div className="flex items-center justify-between gap-2 text-sm text-navy">
              <span>{p.flowPath ? "Curved (flow)" : `Manual — ${Math.round(p.directionDeg!)}°`}</span>
              <button
                type="button"
                onClick={() => onParam({ directionDeg: null, flowPath: null })}
                className="rounded-sm border border-ink/20 px-2 py-0.5 font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-navy/70 hover:bg-butter-200/60 hover:text-ink"
              >
                Auto
              </button>
            </div>
          </Field>
        ) : (
          <NumberField
            label="Angle (° from auto)"
            hint="Tilts the direction rows run. 0 keeps the automatic grain; try 45 for a visible slant."
            value={p.angle ?? DEFAULT_PARAMS.angle}
            step={5}
            onChange={(v) => onParam({ angle: v })}
          />
        ))}

      {object.type === "satin" && (
        <>
          <NumberField
            label="Column width (mm)"
            value={satinWidthOf(object.paths)}
            step={0.25}
            min={0.5}
            onChange={(v) => onPaths(setSatinWidth(object.paths, v))}
          />
          <NumberField
            label="Pull comp (mm)"
            hint="Widens the column slightly so it stays full-width after the thread pulls the fabric in."
            value={p.pullComp ?? DEFAULT_PARAMS.pullComp}
            step={0.05}
            min={0}
            onChange={(v) => onParam({ pullComp: v })}
          />
          <NumberField
            label="Push comp (mm)"
            value={p.pushComp ?? DEFAULT_PARAMS.pushComp}
            step={0.05}
            min={0}
            onChange={(v) => onParam({ pushComp: v })}
          />
          <Field label="Emboss pattern">
            <select
              value={p.satinPattern ?? DEFAULT_PARAMS.satinPattern}
              onChange={(e) => onParam({ satinPattern: e.target.value })}
              className="select"
              title="Sinks a pattern into the satin as relief — extra needle points along the motif lines, same thread."
            >
              <option value="none">None</option>
              <MotifOptions />
            </select>
          </Field>
          {p.satinPattern && p.satinPattern !== "none" && (
            <NumberField
              label="Pattern size (mm)"
              value={p.motifSizeMm ?? DEFAULT_PARAMS.motifSizeMm}
              step={0.5}
              min={1}
              onChange={(v) => onParam({ motifSizeMm: v })}
            />
          )}
        </>
      )}

      {object.type !== "running" && (
        <label className="flex flex-col gap-0.5 text-navy">
          <span className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={p.underlay ?? DEFAULT_PARAMS.underlay}
              onChange={(e) => onParam({ underlay: e.target.checked })}
              className="accent-ink"
            />
            Underlay
          </span>
          <span className="pl-6 font-body text-[10px] leading-snug text-navy/50">
            A hidden first pass that steadies the fabric so the top stitches lie smooth. Keep it on.
          </span>
        </label>
      )}

      {object.type !== "running" && (p.underlay ?? DEFAULT_PARAMS.underlay) && (
        <Field label="Underlay weight">
          <select
            value={p.underlayWeight ?? DEFAULT_PARAMS.underlayWeight}
            onChange={(e) =>
              onParam({
                underlayWeight: e.target.value as "auto" | "light" | "standard" | "heavy",
              })
            }
            className="select"
          >
            <option value="auto">Auto (from fabric)</option>
            <option value="light">Light — edge only</option>
            <option value="standard">Standard</option>
            <option value="heavy">Heavy — extra support</option>
          </select>
        </Field>
      )}

      {object.type !== "running" && (p.underlay ?? DEFAULT_PARAMS.underlay) && (
        <Field
          label="Underlay type"
          hint="Auto picks by column width — override for special fabrics."
        >
          <select
            value={p.underlayType ?? DEFAULT_PARAMS.underlayType}
            onChange={(e) => onParam({ underlayType: e.target.value as UnderlayType })}
            className="select"
          >
            <option value="auto">Auto (recommended)</option>
            <option value="center">Center run</option>
            <option value="edge">Edge walk</option>
            <option value="zigzag">Zigzag</option>
            <option value="double-zigzag">Double zigzag</option>
            <option value="tatami">Tatami (fills)</option>
          </select>
        </Field>
      )}

      {object.type !== "running" && (
        <label className="flex items-center gap-2 text-navy">
          <input
            type="checkbox"
            checked={p.outline ?? DEFAULT_PARAMS.outline}
            onChange={(e) => onParam({ outline: e.target.checked })}
            className="accent-ink"
          />
          Show outline
        </label>
      )}

      <div className="mt-1 flex items-center justify-between rounded-sm border border-ink/15 bg-butter-200/50 px-2 py-1 text-navy/80">
        <span className="font-label text-[11px] font-semibold uppercase tracking-[0.1em]">
          Stitches
        </span>
        <span className="font-mono text-xs tabular-nums">
          {stitchCount === null ? "error" : stitchCount.toLocaleString()}
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

/** Sentinel value in the color picker that means "create a fresh thread color". */
const NEW_COLOR = "__new__";

/**
 * "Add satin outline": builds a satin border around the selected fill in a
 * chosen color and inserts it immediately after the fill in stitch order.
 */
function OutlineControl({ fill }: { fill: EmbObject }) {
  const colors = useProjectStore((s) => s.project.colors);
  const insertObjectsAfter = useProjectStore((s) => s.insertObjectsAfter);
  const addColor = useProjectStore((s) => s.addColor);

  const [widthMm, setWidthMm] = useState(DEFAULT_OUTLINE_WIDTH);
  // Default to a different color than the fill so the outline is visible.
  const [colorChoice, setColorChoice] = useState<string>(
    colors.find((c) => c.id !== fill.colorId)?.id ?? NEW_COLOR,
  );
  const [includeHoles, setIncludeHoles] = useState(false);

  const addOutline = () => {
    let colorId = colorChoice;
    if (colorChoice === NEW_COLOR) {
      const color: ThreadColor = {
        id: newId("color"),
        rgb: [120, 120, 120],
        name: "Outline",
      };
      addColor(color);
      colorId = color.id;
    }

    const outlines = buildOutline(fill.paths, widthMm, colorId, {
      includeHoles,
    });
    if (outlines.length === 0) return;

    // Insert all outline rings right after the fill in ONE step, so the whole
    // action is a single undo (never a half-applied, mis-ordered outline).
    insertObjectsAfter(fill.id, outlines);
  };

  return (
    <div className="flex flex-col gap-2 border-b border-navy/25 p-3 text-sm">
      <span className="text-xs font-semibold uppercase tracking-wide text-navy/80">
        Outline
      </span>

      <NumberField
        label="Outline width (mm)"
        value={widthMm}
        step={0.25}
        min={0.5}
        onChange={setWidthMm}
      />

      <Field label="Outline color">
        <ColorSelect
          value={colorChoice}
          colors={colors}
          onChange={setColorChoice}
          extra={[{ value: NEW_COLOR, label: "New color…" }]}
          label="Outline color"
        />
      </Field>

      <label className="flex items-center gap-2 text-navy">
        <input
          type="checkbox"
          checked={includeHoles}
          onChange={(e) => setIncludeHoles(e.target.checked)}
          className="accent-ink"
        />
        Outline holes
      </label>

      <button
        onClick={addOutline}
        className="rounded-sm border-2 border-ink bg-ink px-3 py-1.5 font-label text-xs font-semibold uppercase tracking-[0.1em] text-cream shadow-press-sm transition-transform hover:bg-ink-deep active:translate-y-[2px] active:shadow-none"
      >
        Add satin outline
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ThreadColors() {
  const colors = useProjectStore((s) => s.project.colors);
  const objects = useProjectStore((s) => s.project.objects);
  const addColor = useProjectStore((s) => s.addColor);
  const updateColor = useProjectStore((s) => s.updateColor);
  const removeColor = useProjectStore((s) => s.removeColor);
  const activeColorId = useEditorStore((s) => s.activeColorId);
  const setActiveColorId = useEditorStore((s) => s.setActiveColorId);
  // Deleting the ACTIVE draw colour needs a confirming second click (it's not
  // referenced by an object, so the in-use guard wouldn't catch it).
  const [confirmId, setConfirmId] = useState<string | null>(null);

  // A thread is removable only when nothing references it (so a delete never
  // silently recolors an object) and it isn't the last thread left.
  const usedIds = useMemo(() => {
    const s = new Set<string>();
    for (const o of objects) {
      s.add(o.colorId);
      if (o.params?.blendColorId) s.add(o.params.blendColorId);
    }
    return s;
  }, [objects]);

  return (
    <div className="p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-deep">
          Threads
        </span>
        <button
          onClick={() =>
            addColor({ id: newId("color"), rgb: [120, 120, 120], name: "New" })
          }
          className="rounded-sm border-2 border-ink bg-ink px-2 py-0.5 font-label text-[10px] font-semibold uppercase tracking-wide text-cream shadow-press-sm hover:bg-ink-deep active:translate-y-[2px] active:shadow-none"
        >
          + Add
        </button>
      </div>

      <ul className="flex flex-col gap-1">
        {colors.map((c) => (
          <li
            key={c.id}
            className={`flex flex-col gap-1 rounded-sm px-1.5 py-1.5 ${
              activeColorId === c.id
                ? "bg-butter-200 ring-1 ring-ink/25"
                : "hover:bg-butter-200/60"
            }`}
          >
            <div className="flex items-center gap-2">
              <input
                type="color"
                value={rgbToHex(c.rgb)}
                onChange={(e) =>
                  updateColor(c.id, { rgb: hexToRgb(e.target.value) })
                }
                className="tap-target h-5 w-5 shrink-0 cursor-pointer rounded border border-navy/30 bg-transparent p-0"
                title={`Change color for ${c.name ?? "thread"}`}
                aria-label={`Change color for ${c.name ?? "thread"}`}
              />
              <CommitInput
                value={c.name ?? ""}
                placeholder="Unnamed"
                onCommit={(name) => updateColor(c.id, { name })}
                className="min-w-0 flex-1 bg-transparent text-sm text-navy outline-none"
              />
              <button
                onClick={() => setActiveColorId(c.id)}
                title="Use for new objects"
                className={`tap-target rounded-sm px-1.5 py-0.5 font-label text-[10px] font-semibold uppercase tracking-wide ${
                  activeColorId === c.id
                    ? "bg-ink text-cream"
                    : "text-ink/60 hover:bg-butter-300/60"
                }`}
              >
                {activeColorId === c.id ? "Active" : "Use"}
              </button>
              {(() => {
                const inUse = usedIds.has(c.id);
                const last = colors.length <= 1;
                const disabled = inUse || last;
                const isActive = c.id === activeColorId;
                const pending = confirmId === c.id;
                return (
                  <button
                    onClick={() => {
                      // First click on the active thread arms a confirm; everything
                      // else (and the second click) deletes immediately.
                      if (isActive && !pending) {
                        setConfirmId(c.id);
                        return;
                      }
                      removeColor(c.id);
                      setConfirmId(null);
                    }}
                    disabled={disabled}
                    aria-label={
                      pending ? `Confirm delete ${c.name ?? "thread"}` : `Delete ${c.name ?? "thread"}`
                    }
                    title={
                      last
                        ? "Can't delete the last thread"
                        : inUse
                          ? "In use — reassign objects first"
                          : pending
                            ? "Deleting your active thread — click again to confirm"
                            : isActive
                              ? "Delete your active thread"
                              : "Delete thread"
                    }
                    className={`tap-target grid h-6 w-6 shrink-0 place-items-center rounded-sm disabled:opacity-40 disabled:hover:bg-transparent ${
                      pending
                        ? "bg-stamp/15 text-stamp"
                        : "text-ink/45 hover:bg-stamp/10 hover:text-stamp disabled:hover:text-ink/45"
                    }`}
                  >
                    {pending ? <Check size={13} /> : <Trash2 size={13} />}
                  </button>
                );
              })()}
            </div>
            {/* Brand / catalog code for the thread worksheet. Commit on blur so a
                typed name is one undo step, not one per keystroke. */}
            <div className="flex gap-1 pl-7">
              <CommitInput
                value={c.brand ?? ""}
                placeholder="Brand"
                onCommit={(brand) => updateColor(c.id, { brand })}
                className="min-w-0 flex-1 rounded border border-navy/25 bg-butter-50/60 px-1 py-0.5 text-[11px] text-navy outline-none focus:border-ink placeholder:text-navy/30"
              />
              <CommitInput
                value={c.code ?? ""}
                placeholder="Code"
                onCommit={(code) => updateColor(c.id, { code })}
                className="w-16 rounded border border-navy/25 bg-butter-50/60 px-1 py-0.5 text-[11px] text-navy outline-none focus:border-ink placeholder:text-navy/30"
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

// ---------------------------------------------------------------------------

/** The motif library as grouped <optgroup>s, shared by the run/fill/carve pickers. */
function MotifOptions() {
  return (
    <>
      {motifsByGroup().map((g) => (
        <optgroup key={g.group} label={g.label}>
          {g.motifs.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  /** One plain-language line for embroiderers new to this app's vocabulary. */
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60">{label}</span>
      {children}
      {hint && <span className="font-body text-[10px] leading-snug text-navy/50">{hint}</span>}
    </label>
  );
}

/**
 * A collapsible group for secondary controls — keeps the panel calm by tucking the
 * rarely-used extras behind one click. Collapsed by default.
 */
function Disclosure({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex items-center gap-1 font-label text-[10px] font-semibold uppercase tracking-[0.1em] text-ink/60 hover:text-ink"
      >
        <ChevronDown size={13} className={`transition-transform ${open ? "" : "-rotate-90"}`} />
        {title}
      </button>
      {open && <div className="flex flex-col gap-2 pl-1">{children}</div>}
    </div>
  );
}

/**
 * A text input that commits only on blur or Enter — so typing a name or color
 * label is a single undo step, not one per keystroke. It mirrors the live value
 * while focused and re-syncs if the underlying value changes elsewhere.
 */
function CommitInput({
  value,
  onCommit,
  placeholder,
  className = "input",
}: {
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft !== value) onCommit(draft);
  };
  return (
    <input
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      className={className}
    />
  );
}

function NumberField({
  label,
  hint,
  value,
  step,
  min,
  max,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  onChange: (v: number) => void;
}) {
  // Keep a draft while typing and COMMIT only on blur / Enter (not every
  // keystroke) — so the canvas doesn't jitter through "0.5 → 0.05 → 0.005" and the
  // edit is one undo step. The committed value is CLAMPed to [min,max] so a typed
  // number can never push a param below its safe floor (e.g. density 0). Re-syncs
  // to the live value when it changes elsewhere.
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const clamp = (v: number) => {
    if (min != null && v < min) v = min;
    if (max != null && v > max) v = max;
    return v;
  };
  const commit = () => {
    const v = parseFloat(draft);
    if (Number.isNaN(v)) {
      setDraft(String(value)); // invalid → revert
      return;
    }
    const c = clamp(v);
    if (c !== value) onChange(c);
    setDraft(String(c)); // show the clamped value
  };
  // Branded −/+ steppers: nudge by one step, snapped to 3 decimals so float math
  // doesn't show "0.300000004". Commits immediately like an arrow-key nudge.
  const stepBy = (dir: number) => {
    const c = clamp(Math.round((value + dir * (step ?? 1)) * 1000) / 1000);
    if (c !== value) onChange(c);
  };
  return (
    <Field label={label} hint={hint}>
      <div className="flex items-stretch gap-1">
        <button
          type="button"
          aria-label={`Decrease ${label}`}
          onClick={() => stepBy(-1)}
          className="tap-target grid w-7 shrink-0 place-items-center rounded-sm border-2 border-ink/70 text-ink hover:bg-butter-200"
        >
          <Minus size={14} />
        </button>
        <input
          type="number"
          // Non-negative fields ask phones for the decimal keypad. Fields that
          // accept negatives (X/Y position, angle) keep the default keyboard —
          // the iOS decimal pad has no minus sign.
          inputMode={min != null && min >= 0 ? "decimal" : undefined}
          value={draft}
          step={step}
          min={min}
          max={max}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="input no-spin text-center"
        />
        <button
          type="button"
          aria-label={`Increase ${label}`}
          onClick={() => stepBy(1)}
          className="tap-target grid w-7 shrink-0 place-items-center rounded-sm border-2 border-ink/70 text-ink hover:bg-butter-200"
        >
          <Plus size={14} />
        </button>
      </div>
    </Field>
  );
}
