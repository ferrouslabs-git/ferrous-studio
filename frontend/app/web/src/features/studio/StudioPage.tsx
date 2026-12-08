// The studio: canvas + inspector over one page of a wireframe, with the
// library as two slim bars (components under the top bar, the selected
// component's elements under the canvas), page tabs, undo/redo, the
// component builder, and immediate persistence through the outbox. The
// custom component library belongs to the project, so it is shared by every
// wireframe in it.
//
// Every edit is `history.commit(draft => action(draft, ctx, ...))`: the
// action mutates the draft, the history hook diffs it into id-addressed ops
// and hands them to the outbox, and the UI re-renders from the new state.
//
// A page is a split tree of regions. A page with a `placement` is a child
// page: the canvas renders its ancestors' shells read-only around it (the
// outlet model behind region-targeted links).
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useParams } from "react-router-dom";
import { ConfirmDrawer } from "../../components/ConfirmDrawer";
import { Drawer, Field } from "../../components/Drawer";
import { errorMessage } from "../../core/api";
import { useIsPhone } from "../../core/breakpoints";
import { useLoad } from "../../core/useLoad";
import { createDataset, deleteDataset, listDatasets, updateDataset } from "../project/datasets/datasetsApi";
import { parseDatasetValues } from "../project/datasets/datasetValues";
import { useProject } from "../project/ProjectLayout";
import {
  AnnotationKind,
  createWireframeAnnotation,
  deleteWireframeAnnotation,
  listWireframeAnnotations,
  updateWireframeAnnotation,
  WireframeAnnotation,
} from "../project/wireframes/annotationsApi";
import {
  createWireframePage,
  createWireframeVersion,
  deleteWireframePage,
  deviceClass,
  getWireframe,
  getProjectPage,
  listPageUsages,
  PageUsage,
  listWireframeVersions,
  sendWireframeOpBatch,
  updateWireframe,
} from "../project/wireframes/wireframesApi";
import { replaceCustomComponents } from "../projects/projectsApi";
import { DESKTOP_DESIGN_W, DESKTOP_FLEX_FLOOR, rememberEditorRoom, Stage, stageScale, useDesktopFit, useStageFit } from "./stage";
import { Builder } from "./builder/Builder";
import { COMPONENTS, DATA_KINDS, DataKind, elementMeta, ElementSeed } from "./catalog";
import { AnnotationsPanel, ComposerTarget, TargetInfo } from "./components/AnnotationsPanel";
import { AnnotationMarks, Canvas, deviceMinWidth, HotMark } from "./components/Canvas";
import { Inspector } from "./components/Inspector";
import { ComponentBar, ElementBar } from "./components/LibraryBar";
import { readImageFile } from "./components/imageFile";
import { PageSelect } from "./components/PageSelect";
import { PanelCollapse, PanelRail } from "./components/PanelRail";
import { SchematicEdit } from "./components/Schematic";
import { ElementSel, Selection } from "./components/selection";
import * as A from "./model/actions";
import { ActionContext, ActionResult, CustomDef, elementLink, elementValue, elKey, EL_PREFIX, findElement, isElKey, linkedRegionLabel, locateCmp, relabelLinkedRegion } from "./model/actions";
import { PageLike } from "./model/applyOps";
import { ClipboardItem, copyComponentItem, copyElementItem, pasteComponent, pasteElement, readClipboard, storeClipboard } from "./model/clipboard";
import {
  addButtonSeed,
  ARCHIVE_ACTION_LABEL,
  buildEditDocument,
  crudDisabledReason,
  crudGaps,
  EDIT_ACTION_LABEL,
  editPageName,
  editTargetOf,
  FILTER_DEFAULT,
  FILTER_FALLBACK_OPTIONS,
  FILTER_LABEL,
  RECORD_STATUS_DATASET_ID,
} from "./model/crud";
import { diffPage } from "./model/diff";
import { usePageHistory } from "./model/history";
import { ComposedLevel, composeRegionOptions } from "./model/linkRegions";
import { defaultOpensIn, HostOverride, hostOverrideFor } from "./model/linkHost";
import { focusView } from "./model/regionFocus";
import { firstNavTarget, navDescendants, navLevel, navLinkedPageIds, navRouteLabel, navSubItems, orderPagesByNav } from "./model/navOrder";
import { byPos, isLegacyDocument, posAfterLast } from "./model/positions";
import { blankDocument, CanvasLevel, contentRegionFor, enclosingRegionId, fallbackRegionId, findNode, regionDisplayName } from "./model/tree";
import { BACK_PAGE_ID, ComponentNode, LayoutNode, LinkTarget, Op, PageDocument, PagePresentation, PageRecord } from "./model/types";
import { defaultBatchId } from "./sync/outbox";
import { useWireframeSync } from "./sync/useWireframeSync";
import { useHostChain } from "./useHostChain";
import { useProjectPages } from "./useProjectPages";
import { sharedPageName, usageWireframes, withForeignPages } from "./model/sharedPages";
import type { PageSummary } from "../projects/projectsApi";
import { useNavLanding } from "./useNavLanding";
import { useLandingVisit } from "./useLandingVisit";
import { useLivePages, usePageDocument } from "./usePageDocument";
import { usePageNav } from "./usePageNav";

/** Input types where the browser keeps its own text-undo stack; Ctrl+Z in
 *  one of these must edit the text, never the canvas. */
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number", "date", "time", "datetime-local", "month", "week"]);

const isTextEditing = (el: HTMLElement): boolean =>
  el.tagName === "TEXTAREA" ||
  el.isContentEditable ||
  (el.tagName === "INPUT" && TEXT_INPUT_TYPES.has((el as HTMLInputElement).type));

/** Below this the inspector starts folded and opens over the canvas
 *  (studio.css) rather than taking a 360px column from it. */
const INSPECTOR_OVERLAY_MAX = 1100;

// Editing a wireframe needs a pointer and room for the inspector beside the
// canvas; a phone has neither, so there the wireframe opens as its preview,
// which is the same pages to click through.
export function StudioPage() {
  const isPhone = useIsPhone();
  if (isPhone) return <Navigate to="preview" replace />;
  return <StudioEditor />;
}

function StudioEditor() {
  const { wireframeId = "" } = useParams();
  const { project, canWrite, canAddTasks } = useProject();
  const projectId = project.id;
  const wireframe = useLoad(() => getWireframe(projectId, wireframeId), [projectId, wireframeId]);
  const [customComponents, setCustomComponents] = useState<CustomDef[]>([]);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [editingElement, setEditingElement] = useState<ElementSel | null>(null);
  const [builder, setBuilder] = useState<{ open: boolean; defId: string | null }>({ open: false, defId: null });
  const [rightCollapsed, setRightCollapsed] = useState(() => typeof window !== "undefined" && window.innerWidth <= INSPECTOR_OVERLAY_MAX);
  const [rightTab, setRightTab] = useState<"inspector" | "notes" | "tasks">("inspector");
  /** A jump to another page — an annotation row, or a link just set: the
   *  selection is applied once the page arrives (the page-change effect
   *  clears selection first). A null `sel` means "whatever region this page
   *  lands in", resolvable only after its document has loaded. */
  const [pendingReveal, setPendingReveal] = useState<{ pageId: string; sel: Selection | null; edit?: ElementSel } | null>(null);
  /** The annotation target hovered on either side (a panel row or a canvas
   *  badge); both sides emphasise whatever matches it. */
  const [hotMark, setHotMark] = useState<HotMark | null>(null);
  /** Region hovered in the link menu's Region list, outlined on the canvas. */
  const [linkHotRegion, setLinkHotRegion] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Drawers: new page, new dataset, and the delete confirmation.
  const [pageDraft, setPageDraft] = useState<{ name: string } | null>(null);
  const [datasetDraft, setDatasetDraft] = useState<{
    sel: ElementSel;
    fieldKey: string;
    name: string;
    kind: DataKind;
    values: string;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Manual snapshots saved so far; the topbar shows this as the version number. */
  const [versionCount, setVersionCount] = useState<number | null>(null);
  /** A pre-tree document was reset on load; persist the reset once the state settles. */
  const [pendingReset, setPendingReset] = useState<{ pageId: string; root: LayoutNode } | null>(null);
  /** Load-time normalisation (legacy component migration, pos repair) to
   *  persist as one batch, so the stored document catches up with what the
   *  editor shows and later per-key edits land on the converted form. */
  const [pendingMigrate, setPendingMigrate] = useState<{ pageId: string; ops: ReturnType<typeof diffPage> } | null>(null);

  const pages = useMemo(() => byPos(wireframe.data?.pages ?? []), [wireframe.data]);
  // Every page of the project: links may share a page from another
  // wireframe, so navigation, landing and back/forward resolve against all
  // of them, while the switcher and page creation stay with this wireframe's.
  const projectPages = useProjectPages(projectId, wireframeId, wireframe.data);
  const allPages = useMemo(
    () => withForeignPages(pages, projectPages.pages, wireframeId),
    [pages, projectPages.pages, wireframeId],
  );
  /** A page's home wireframe and that wireframe's pages (for pos keys). */
  const homeOf = useCallback(
    (pageId: string): { wireframeId: string; pages: PageSummary[] } => {
      const shared = pages.some((p) => p.id === pageId) ? null : projectPages.pages.find((p) => p.id === pageId);
      if (!shared) return { wireframeId, pages };
      return {
        wireframeId: shared.wireframe_id,
        pages: byPos(projectPages.pages.filter((p) => p.wireframe_id === shared.wireframe_id)),
      };
    },
    [pages, projectPages.pages, wireframeId],
  );
  const isOwnPage = useCallback((pageId: string) => pages.some((p) => p.id === pageId), [pages]);
  const nav = usePageNav(allPages, activePageId, setActivePageId);

  // Reusable datasets (platform defaults + this project's own): elements bind
  // to them by id, so the same list feeds the canvas and the inspector.
  const datasetsLoad = useLoad(() => listDatasets(projectId), [projectId]);
  const datasets = datasetsLoad.data ?? [];
  // A failed listing must not be silent: bindings would quietly render as
  // custom values and creation would fail with no context.
  useEffect(() => {
    if (datasetsLoad.error) setNotice(`Datasets unavailable: ${datasetsLoad.error}`);
  }, [datasetsLoad.error]);

  // Developer annotations (notes + tasks): REST state loaded beside the
  // datasets — pinned to document nodes but never part of ops/undo.
  const annotationsLoad = useLoad(() => listWireframeAnnotations(projectId, wireframeId), [projectId, wireframeId]);
  const annotations = useMemo(() => annotationsLoad.data ?? [], [annotationsLoad.data]);

  useEffect(() => {
    setCustomComponents(project.custom_components as CustomDef[]);
  }, [project.custom_components]);

  // The open page: the outgoing one stays rendered while the next loads, so
  // switching pages never blanks the canvas (see usePageDocument).
  const fetchPage = useLivePages(projectId, wireframeId);
  const doc = usePageDocument(fetchPage, activePageId, {
    onArrive: (raw, normalised) => {
      const legacy = isLegacyDocument(raw.document);
      setPendingReset(legacy && canWrite ? { pageId: normalised.id, root: normalised.document.root } : null);
      const migrationOps = !legacy && canWrite ? diffPage(raw, normalised) : [];
      setPendingMigrate(migrationOps.length ? { pageId: normalised.id, ops: migrationOps } : null);
    },
    onError: setNotice,
  });
  const { page, setPage, pendingPageId } = doc;

  // First visit (and after the open page is deleted): land on the pinned
  // landing page, else the first page the shell's nav links to, else the
  // first page. Keeps the fetched shell document for the switcher's
  // nav-order below, and seeds the page cache — the shell is almost always
  // the first host chain's outermost level.
  const pinnedLandingId = wireframe.data?.landing_page_id ?? null;
  /** Navigation lands on a page's nav-driven default child (FS-REQ-57/62). */
  const go = useLandingVisit(nav.visit, allPages, fetchPage, doc.cache);
  const landingDoc = useNavLanding(fetchPage, pages, activePageId, go, pinnedLandingId, doc.cache, allPages);

  // Leaving a page abandons its selection, and a different page's document
  // arriving drops any pick made against the outgoing copy mid-switch. (A
  // cached paint and its revalidation share ids, so a selection made between
  // them survives — the ids still resolve.)
  useEffect(() => {
    setSelection(null);
    setEditingElement(null);
  }, [activePageId, page?.id]);

  // Ancestor shells for a child page: walk placements upwards. The chain
  // holds live PageRecords — shells are edited in place, so their state must
  // accept edits, outbox ACKs and conflict reloads like the open page's.
  // Sharing the page cache lets sibling switches rebuild the chain without
  // refetching (usually without a repaint at all).
  // A link's "opens in" applies to the page it was followed to: mid-switch
  // the outgoing page keeps the one it was drawn with.
  const shownHost = useRef(nav.host);
  if (page && page.id === activePageId) shownHost.current = nav.host;
  const hostChain = useHostChain(fetchPage, page, doc.cache, projectPages.shells, shownHost.current);
  const host = hostChain.levels;
  const { update: updateHostPage } = hostChain;

  /** Route a page update to whoever holds that page on screen: the open
   *  page's state or an ancestor shell's record. Unknown ids are ignored. */
  const applyPage = useCallback(
    (pageId: string, update: (prev: PageRecord) => PageRecord) => {
      setPage((prev) => (prev && prev.id === pageId ? update(prev) : prev));
      updateHostPage(pageId, update);
    },
    [setPage, updateHostPage],
  );

  const sync = useWireframeSync(projectId, wireframeId, page, applyPage);
  // Unlocking happens above the studio (the banner in ProjectLayout), but the
  // outbox outlives that reload: without this its queue would stay paused for
  // the rest of the session, holding edits it could now send.
  useEffect(() => {
    if (canWrite && sync.snapshot.locked) sync.resume();
  }, [canWrite, sync]);
  /** The page on screen is the one the user asked for and its server copy
   *  has landed. Mid-switch the canvas shows a stale or cached copy the
   *  fetch is about to replace, so every mutation gates on this — an edit
   *  against a doomed copy would silently diverge from what arrives. */
  const pageSettled = !!page && page.id === activePageId && pendingPageId === null;
  /** Settled + any load-time migration/reset already sent, so a cross-page
   *  undo lands on the same normalised form its snapshot used. */
  const pageReady =
    pageSettled &&
    (!pendingReset || pendingReset.pageId !== page?.id) &&
    (!pendingMigrate || pendingMigrate.pageId !== page?.id);
  const pageExists = useCallback((id: string) => allPages.some((p) => p.id === id), [allPages]);
  const history = usePageHistory(page, sync, {
    ready: pageReady,
    reset: sync.reset,
    pageExists,
    getRecord: (id) => (page?.id === id ? page : hostChain.records.find((r) => r.id === id) ?? null),
    navigateTo: nav.visit,
  });

  // Persist the reset of a pre-tree document (one "set root" op) once the
  // sync hook can see the normalised page.
  useEffect(() => {
    if (pendingReset && page?.id === pendingReset.pageId) {
      sync.commit([{ op: "set", path: "root", value: pendingReset.root }]);
      setPendingReset(null);
    }
  }, [pendingReset, page, sync]);

  // Persist load-time migration the same way; the diff of raw → normalised
  // applied to the stored document reproduces exactly what the editor shows.
  useEffect(() => {
    if (pendingMigrate && page?.id === pendingMigrate.pageId) {
      sync.commit(pendingMigrate.ops);
      setPendingMigrate(null);
    }
  }, [pendingMigrate, page, sync]);

  // The switcher mirrors the shell's nav bars: pages they link to list in
  // draw order. The shell is the wireframe's first page; prefer the copy
  // being edited (open, or fetched as an ancestor of the open page) over the
  // landing fetch's mount-time snapshot.
  const rootId = pages[0]?.id ?? null;
  const shellDoc =
    (page && page.id === rootId ? page.document : null) ?? host.find((h) => h.pageId === rootId)?.doc ?? landingDoc;
  const orderedPages = useMemo(
    () => orderPagesByNav(pages, shellDoc ? navLinkedPageIds(shellDoc) : []),
    [pages, shellDoc],
  );
  /** The open page when it is shared from another wireframe. */
  const sharedOpen = useMemo(
    () => (activePageId && !pages.some((p) => p.id === activePageId)
      ? projectPages.pages.find((p) => p.id === activePageId) ?? null
      : null),
    [activePageId, pages, projectPages.pages],
  );

  // What the switcher marks as "opens first": the pinned page while it still
  // exists, else what the nav decides (mirroring useNavLanding's fallbacks).
  const landingPinned = !!pinnedLandingId && pages.some((p) => p.id === pinnedLandingId);
  const landingId = landingPinned
    ? pinnedLandingId
    : (shellDoc && firstNavTarget(shellDoc, pages)) || (pages[0]?.id ?? null);

  const setLanding = useCallback(
    (id: string | null) => {
      updateWireframe(projectId, wireframeId, { landing_page_id: id })
        .then(() => wireframe.reload())
        .catch((err) => setNotice(errorMessage(err)));
    },
    [projectId, wireframeId, wireframe],
  );

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? null : cur)), 2200);
  }, []);

  const persistDefs = useCallback(
    (defs: CustomDef[]) => {
      setCustomComponents(defs);
      replaceCustomComponents(projectId, defs).catch((err) => setNotice(errorMessage(err)));
    },
    [projectId],
  );

  const ctx: ActionContext = useMemo(
    () => ({ customComponents, datasets: datasetsLoad.data ?? [] }),
    [customComponents, datasetsLoad.data],
  );

  /** Every editable record on the canvas: the open page, then its shells. */
  const editableRecords = useCallback(
    (): PageRecord[] => (page ? [page, ...hostChain.records] : [...hostChain.records]),
    [page, hostChain.records],
  );
  /** The page that owns a component / a layout node — ids are page-unique
   *  uids, so the first document holding one is its home. */
  const recordOfCmp = useCallback(
    (cmpId: string): PageRecord | null => editableRecords().find((r) => locateCmp(r.document, cmpId)) ?? null,
    [editableRecords],
  );
  const recordOfNode = useCallback(
    (nodeId: string): PageRecord | null => editableRecords().find((r) => findNode(r.document.root, nodeId)) ?? null,
    [editableRecords],
  );

  // The region around the selected one: the shell outlet a child page sits
  // in. The child covers it completely, so it can only be reached by
  // stepping out (Inspector "Inside", or P) while the child page is open.
  const enclosingRegion = useMemo(() => {
    if (selection?.kind !== "region") return null;
    const levels: CanvasLevel[] = host.map((h) => ({ doc: h.doc, outletRegionId: h.regionId }));
    if (page) levels.push({ doc: page.document, outletRegionId: null });
    const id = enclosingRegionId(levels, selection.id);
    const owner = id ? host.find((h) => h.regionId === id) : null;
    if (!id || !owner) return null;
    const pageName = pages.find((p) => p.id === owner.pageId)?.name;
    const name = regionDisplayName(owner.doc.root, id);
    return { id, label: pageName ? `${pageName} › ${name}` : name };
  }, [selection, host, page, pages]);

  /** Run an action through history against one page — the open page or an
   *  ancestor shell — apply its UI hints and hand it back so callers can
   *  chain on what was created (e.g. a nav item's page). */
  const runOn = useCallback(
    (
      record: PageRecord | null,
      fn: (draft: PageLike, ctx: ActionContext) => ActionResult | void,
      coalesceKey?: string,
    ): ActionResult | void => {
      // Every mutation funnels through here; none may land while the open
      // page is mid-switch (see pageSettled above).
      if (!canWrite || !record || !pageSettled) return;
      const result = history.commitOn(record, (draft) => fn(draft, ctx), { coalesceKey });
      if (!result) return;
      if (result.selectElement !== undefined) {
        setSelection({ kind: "element", ...result.selectElement });
      } else if (result.selectRegionId !== undefined) {
        setSelection(result.selectRegionId ? { kind: "region", id: result.selectRegionId } : null);
      } else if (result.selectCmpId !== undefined) {
        setSelection(result.selectCmpId ? { kind: "cmp", id: result.selectCmpId } : null);
      }
      if (result.toast) toast(result.toast);
      if (result.newDef) persistDefs([...customComponents, result.newDef]);
      return result;
    },
    [canWrite, pageSettled, history, ctx, toast, persistDefs, customComponents],
  );
  /** Run against the open page (page-level fields, or a known-local target). */
  const run = useCallback(
    (fn: (draft: PageLike, ctx: ActionContext) => ActionResult | void, coalesceKey?: string) => runOn(page, fn, coalesceKey),
    [runOn, page],
  );
  /** Run against whichever page owns the component / layout node. */
  const runCmp = useCallback(
    (cmpId: string, fn: (draft: PageLike, ctx: ActionContext) => ActionResult | void, coalesceKey?: string) =>
      runOn(recordOfCmp(cmpId), fn, coalesceKey),
    [runOn, recordOfCmp],
  );
  const runNode = useCallback(
    (nodeId: string, fn: (draft: PageLike, ctx: ActionContext) => ActionResult | void, coalesceKey?: string) =>
      runOn(recordOfNode(nodeId), fn, coalesceKey),
    [runOn, recordOfNode],
  );

  const selectedCmpId = selection?.kind === "cmp" ? selection.id : selection?.kind === "element" ? selection.cmpId : null;
  const selectedCmpRecord = selectedCmpId ? recordOfCmp(selectedCmpId) : null;
  const selectedCmpLoc = selectedCmpRecord && selectedCmpId ? locateCmp(selectedCmpRecord.document, selectedCmpId) : null;
  const selectedCmp = selectedCmpLoc ? selectedCmpLoc.list[selectedCmpLoc.index] : null;
  const selectedCmpType = selectedCmp?.type ?? null;
  /** Canvases sharing the selected component's region (Inspector → Placement). */
  const canvasesBeside =
    selectedCmpLoc && selectedCmpType !== "canvas"
      ? selectedCmpLoc.list.filter((c) => c.type === "canvas").map((c) => ({ id: c.id, label: c.label || "Canvas" }))
      : [];

  /** Where a library click lands: the selected region, the selected component's region, else the first region. */
  const targetRegionId = (): string | null => {
    if (!page) return null;
    if (selection?.kind === "region") return selection.id;
    return selectedCmpLoc?.region ?? null;
  };

  // ── Clipboard ─────────────────────────────────────────────────────────────

  const takeSnapshot = useCallback(
    (item: ClipboardItem) => {
      // localStorage-backed, so the copy can be pasted into another
      // wireframe or another tab (see model/clipboard.ts).
      storeClipboard(item, { projectId, wireframeId });
      // Overwrite the system clipboard too, so an image copied earlier in
      // another tab cannot win the next paste over this copy.
      void navigator.clipboard?.writeText(item.label).catch(() => undefined);
      toast(`Copied "${item.label}" — paste with Ctrl/⌘+V`);
    },
    [toast, projectId, wireframeId],
  );

  /** Copy one component by id (the hover toolbar's Copy button). */
  const copyCmp = useCallback(
    (id: string) => {
      const rec = recordOfCmp(id);
      const loc = rec ? locateCmp(rec.document, id) : null;
      if (loc) takeSnapshot(copyComponentItem(loc.list[loc.index]));
    },
    [recordOfCmp, takeSnapshot],
  );

  /** Snapshot the selected component or element. Returns what was copied —
   *  null (a region, a scalar token, nothing) leaves the clipboard alone. */
  const copySelection = useCallback((): ClipboardItem | null => {
    if (!selection || selection.kind === "region") return null;
    const cmpId = selection.kind === "cmp" ? selection.id : selection.cmpId;
    const rec = recordOfCmp(cmpId);
    const loc = rec ? locateCmp(rec.document, cmpId) : null;
    if (!loc) return null;
    const cmp = loc.list[loc.index];
    const item =
      selection.kind === "cmp"
        ? copyComponentItem(cmp)
        : isElKey(selection.key)
          ? copyElementItem(cmp, selection.key.slice(EL_PREFIX.length))
          : null;
    if (item) takeSnapshot(item);
    return item;
  }, [selection, recordOfCmp, takeSnapshot]);

  const cutSelection = useCallback((): boolean => {
    if (!canWrite || !selection || !copySelection()) return false;
    if (selection.kind === "cmp") runCmp(selection.id, (d, c) => A.removeComponent(d, c, selection.id));
    else if (selection.kind === "element" && isElKey(selection.key)) {
      runCmp(selection.cmpId, (d, c) => A.removeElement(d, c, selection.cmpId, selection.key.slice(EL_PREFIX.length)));
    }
    return true;
  }, [canWrite, selection, copySelection, runCmp]);

  /** Paste: a component lands after the selected component (in that
   *  component's page), in the selected region (wherever it lives), or at
   *  the end of the open page's first region; an element needs a selected
   *  component to land in. Returns whether there was anything to paste. */
  const pasteClipboard = useCallback((): boolean => {
    if (!page || !canWrite) return false;
    const stored = readClipboard();
    if (!stored) return false;
    const { item } = stored;
    // Page links survive anywhere in the project (pages are shared across
    // its wireframes); a copy made in another project loses them.
    const scope = { sameProject: stored.projectId === projectId };
    if (item.kind === "cmp") {
      const rec = selectedCmpId ? recordOfCmp(selectedCmpId) : null;
      const loc = rec && selectedCmpId ? locateCmp(rec.document, selectedCmpId) : null;
      const regionId = selection?.kind === "region" ? selection.id : (loc?.region ?? null);
      const target = regionId ? recordOfNode(regionId) : page;
      runOn(target, (d, c) => pasteComponent(d, c, item, regionId, loc ? loc.index + 1 : null, scope));
    } else if (selectedCmpId) {
      runCmp(selectedCmpId, (d, c) => pasteElement(d, c, selectedCmpId, item, scope));
    } else {
      toast("Select a component to paste the copied element into");
    }
    return true;
  }, [page, canWrite, selection, selectedCmpId, recordOfCmp, recordOfNode, runOn, runCmp, toast, wireframeId]);

  /** Paste an image copied elsewhere — "Copy image" in another tab, a
   *  screenshot — into the selected canvas as an image element. Reads the
   *  picture itself when the clipboard carries one, else an <img> address
   *  from copied page content. Returns whether the clipboard held an image
   *  (even when there was no canvas to put it in). */
  const pasteImage = useCallback(
    (data: DataTransfer | null): boolean => {
      if (!data) return false;
      const file = [...data.files].find((f) => f.type.startsWith("image/"));
      const html = file ? "" : data.getData("text/html");
      const found = html ? /<img[^>]+src="((?:https?:|data:image\/)[^"]+)"/i.exec(html)?.[1] : undefined;
      if (!file && !found) return false;
      if (!selectedCmpId || selectedCmp?.type !== "canvas") {
        toast("Select a canvas to paste the image into");
        return true;
      }
      const cmpId = selectedCmpId;
      const add = (src: string) => runCmp(cmpId, (d, c) => A.addElement(d, c, cmpId, { type: "image", data: { src } }));
      if (file) readImageFile(file, 640, add);
      else add(found!.replace(/&amp;/g, "&"));
      return true;
    },
    [selectedCmpId, selectedCmp, runCmp, toast],
  );

  /** Move a component between two pages on the canvas (a drag from the open
   *  page into an ancestor shell's region, or the reverse): a paste-style
   *  insert into the destination — ids reminted, links kept — then the
   *  original is removed. Two commits, one per page, so each page's ops stay
   *  self-contained; undo reverses them one step at a time. */
  const moveAcross = (
    srcId: string,
    srcRec: PageRecord,
    dstRec: PageRecord,
    place: (dstDoc: typeof dstRec.document) => { regionId: string | null; index: number | null },
  ) => {
    const loc = locateCmp(srcRec.document, srcId);
    if (!loc) return;
    const item = copyComponentItem(loc.list[loc.index]);
    const { regionId, index } = place(dstRec.document);
    runOn(srcRec, (d, c) => A.removeComponent(d, c, srcId));
    runOn(dstRec, (d, c) => pasteComponent(d, c, item, regionId, index, { sameProject: true }));
  };

  // Clicking dead space outside the canvas — the inspector background, the
  // topbar — clears the selection, mirroring the gutter click inside the
  // canvas. Exempt: the canvas itself (it owns its own deselect above),
  // every control and its `.field` row (changing a property must never
  // deselect), the library bars (deselecting would hide the element bar
  // mid-pick), and the page picker. NOTE: a new clickable div outside the
  // canvas needs its class added here, or its click will clear the
  // selection it just set.
  const outsideDeadSpace = (target: HTMLElement) =>
    !target.closest(
      ".canvas-wrap, button, input, select, textarea, label, a, [contenteditable='true'], [role='button'], .field, .lib-bar, .page-select, .toast, .notes-panel, .panel-tabs",
    );
  /** Whether the current press started on dead space (see the root onClick). */
  const pressOnDeadSpace = useRef(false);
  /** The mat, measured to scale a framed device into it (see stage.tsx). */
  const canvasWrap = useRef<HTMLDivElement>(null);

  // Keyboard: undo/redo, panel toggles, element editing.
  const dialogOpen = builder.open || !!pageDraft || !!pendingDelete;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialogOpen) return;
      const target = e.target as HTMLElement;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && (key === "z" || key === "y")) {
        // Undo/redo fire from anywhere except a live text edit, where the
        // browser's own text undo must win. A select or a colour swatch has
        // no text undo, so keeping focus there must not swallow Ctrl+Z.
        if (isTextEditing(target)) return;
        if (!pageSettled) return;
        if (key === "y" || e.shiftKey) history.redo();
        else history.undo();
        e.preventDefault();
        return;
      }
      // Every other shortcut defers to whatever control holds focus.
      if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable) return;
      if (mod && e.key.toLowerCase() === "i") { setRightCollapsed((v) => !v); e.preventDefault(); }
      else if (mod && !e.altKey && !e.shiftKey && (key === "c" || key === "x" || key === "v")) {
        // Copy/cut/paste the selected component or element. A live text
        // selection on the page keeps the browser's own copy/cut.
        // Paste is left to the paste event (below), the only place the
        // system clipboard — an image copied in another tab — can be read.
        if (key !== "v" && window.getSelection()?.isCollapsed !== false) {
          if (key === "c" ? !!copySelection() : cutSelection()) e.preventDefault();
        }
      }
      else if ((e.key === "Enter" || e.key === "F2" || (key === "t" && !mod && !e.altKey)) && selection?.kind === "element" && canWrite) {
        // T is the label shortcut (FS-REQ-60); Enter and F2 are its synonyms.
        setEditingElement(selection);
        e.preventDefault();
      } else if ((e.key === "Delete" || e.key === "Backspace") && selection?.kind === "element" && isElKey(selection.key) && canWrite) {
        runCmp(selection.cmpId, (d, c) => A.removeElement(d, c, selection.cmpId, selection.key.slice(EL_PREFIX.length)));
        e.preventDefault();
      } else if (e.key.toLowerCase() === "p" && !mod && !e.altKey && selection) {
        // Step the selection up one level: element → its component → its
        // region → the shell region its page is placed in. The only way to
        // reach a region a full-bleed component (or a child page) covers.
        if (selection.kind === "element") {
          setSelection({ kind: "cmp", id: selection.cmpId });
          setEditingElement(null);
          e.preventDefault();
        } else if (selection.kind === "cmp") {
          const rec = recordOfCmp(selection.id);
          const region = rec ? locateCmp(rec.document, selection.id)?.region : undefined;
          if (region) setSelection({ kind: "region", id: region });
          e.preventDefault();
        } else if (selection.kind === "region" && enclosingRegion) {
          setSelection({ kind: "region", id: enclosingRegion.id });
          e.preventDefault();
        }
      } else if (e.key === "Escape") {
        setSelection(null);
        setEditingElement(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [history, dialogOpen, selection, canWrite, pageSettled, runCmp, recordOfCmp, copySelection, cutSelection, enclosingRegion]);

  // Ctrl/⌘+V: an image on the system clipboard goes into the selected
  // canvas; otherwise the studio's own copied component or element pastes.
  // Text fields keep the browser's own paste.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (!canWrite || dialogOpen || !pageSettled) return;
      if (t && (["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || t.isContentEditable)) return;
      if (pasteImage(e.clipboardData) || pasteClipboard()) e.preventDefault();
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [canWrite, dialogOpen, pageSettled, pasteImage, pasteClipboard]);

  // ── Pages (wireframe-level REST) ─────────────────────────────────────────

  // The route is always derived from the name — pages carry one identity,
  // whether created from the drawer, from a linked element, or renamed later.
  const slugOf = (name: string) => "/" + name.trim().toLowerCase().replace(/\s+/g, "-");

  const openAddPage = () => setPageDraft({ name: "New page" });

  const submitPage = async (e: FormEvent) => {
    e.preventDefault();
    if (!pageDraft || !pageDraft.name.trim()) return;
    setBusy(true);
    try {
      const created = await createWireframePage(projectId, wireframeId, {
        name: pageDraft.name.trim(),
        route: slugOf(pageDraft.name),
        pos: posAfterLast(pages),
      });
      await wireframe.reload();
      nav.visit(created.id);
      setPageDraft(null);
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Other wireframes linking to the page about to be deleted (null while
   *  the lookup is in flight). */
  const [deleteUsages, setDeleteUsages] = useState<PageUsage[] | null>(null);
  const removePage = (id: string) => {
    if (pages.length <= 1) return;
    setPendingDelete({ id });
    setDeleteUsages(null);
    listPageUsages(projectId, id)
      .then(setDeleteUsages)
      .catch(() => setDeleteUsages([]));
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    await deleteWireframePage(projectId, wireframeId, pendingDelete.id);
    doc.evict(pendingDelete.id);
    await wireframe.reload();
    if (activePageId === pendingDelete.id) setActivePageId(null);
  };

  // ── Versions ──────────────────────────────────────────────────────────────

  // The topbar version number counts manual saves only: the backend also
  // snapshots automatically around conflicts and replays, and those must not
  // bump the number the user sees.
  useEffect(() => {
    let cancelled = false;
    listWireframeVersions(projectId, wireframeId)
      .then((versions) => {
        if (!cancelled) setVersionCount(versions.filter((v) => v.reason === "manual").length);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId, wireframeId]);

  const saveVersion = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await createWireframeVersion(projectId, wireframeId);
      const next = (versionCount ?? 0) + 1;
      setVersionCount(next);
      toast(`Saved snapshot v${next}`);
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // ── Datasets ──────────────────────────────────────────────────────────────

  /** Open the new-dataset drawer, seeded from the element's label, data kind
   *  and current manual values (the samples/options the dataset replaces). */
  const openCreateDataset = (sel: ElementSel, fieldKey: string) => {
    const rec = recordOfCmp(sel.cmpId);
    const loc = rec ? locateCmp(rec.document, sel.cmpId) : null;
    const node = loc ? loc.list[loc.index] : null;
    const element = node && isElKey(sel.key) ? findElement(node, sel.key.slice(EL_PREFIX.length)) : null;
    const meta = node && element ? elementMeta(node.type, element.type) : null;
    const manualKey = meta?.dataFields.find((f) => f.key === fieldKey)?.supersedes;
    const manual = (manualKey && element?.data?.[manualKey]) || "";
    const kind = element?.data?.kind ?? "";
    setDatasetDraft({
      sel,
      fieldKey,
      name: element?.label.trim() || "New dataset",
      kind: (DATA_KINDS as readonly string[]).includes(kind) ? (kind as DataKind) : "text",
      values: manual.split(",").map((v) => v.trim()).filter(Boolean).join("\n"),
    });
  };

  const submitDataset = async (e: FormEvent) => {
    e.preventDefault();
    if (!datasetDraft || !datasetDraft.name.trim()) return;
    setBusy(true);
    try {
      const created = await createDataset(projectId, {
        name: datasetDraft.name.trim(),
        kind: datasetDraft.kind,
        values: parseDatasetValues(datasetDraft.values),
      });
      await datasetsLoad.reload();
      const { sel, fieldKey } = datasetDraft;
      if (isElKey(sel.key)) {
        runCmp(sel.cmpId, (d, c) => A.setElementData(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length), fieldKey, created.id));
      }
      setDatasetDraft(null);
      toast(`Created dataset "${created.name}"`);
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const updateDatasetValues = (id: string, values: string[]) => {
    updateDataset(projectId, id, { values })
      .then(() => datasetsLoad.reload())
      .catch((err) => setNotice(errorMessage(err)));
  };
  const updateDatasetTerms = (id: string, match_terms: string[]) => {
    updateDataset(projectId, id, { match_terms })
      .then(() => datasetsLoad.reload())
      .catch((err) => setNotice(errorMessage(err)));
  };

  /** Delete a project dataset and unbind the element it was edited from;
   *  other elements referencing it fall back to their own sample values. */
  const removeDataset = (sel: ElementSel, fieldKey: string, id: string) => {
    const ds = datasets.find((d2) => d2.id === id);
    if (!window.confirm(`Delete dataset "${ds?.name ?? ""}"? Elements using it go back to their own sample values.`)) return;
    deleteDataset(projectId, id)
      .then(() => {
        if (isElKey(sel.key)) {
          runCmp(sel.cmpId, (d, c) => A.setElementData(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length), fieldKey, ""));
        }
        return datasetsLoad.reload();
      })
      .catch((err) => setNotice(errorMessage(err)));
  };

  // ── Links ─────────────────────────────────────────────────────────────────

  // The Region list the link menu offers: every document on the canvas in
  // visual order — the ancestor shells outermost first, then the open page —
  // so an element on a child page can still target the shell region the user
  // sees around it (the outlet model).
  const linkRegions = useMemo(() => {
    const levels: ComposedLevel[] = hostChain.records.map((r, i) => ({
      doc: r.document,
      pageId: r.id,
      name: r.name,
      outletRegionId: host[i]?.regionId ?? null,
    }));
    if (page) levels.push({ doc: page.document, pageId: page.id, name: page.name, outletRegionId: null });
    return composeRegionOptions(levels);
  }, [hostChain.records, host, page]);

  const followLink = useCallback(
    (target: LinkTarget) => {
      if (target.pageId === BACK_PAGE_ID) {
        // Form-like behaviour: a Cancel/Save link returns the user to
        // wherever they came from rather than a fixed page.
        if (nav.canBack) nav.back();
        else toast("No previous page to go back to");
      } else if (!allPages.some((p) => p.id === target.pageId)) {
        toast("The linked page no longer exists");
      } else {
        // A link with "opens in" sets where its target renders; one without
        // keeps whatever the view it is followed from already has.
        const opensIn = hostOverrideFor(target, allPages, isOwnPage) ?? undefined;
        // One region of the page: the page narrowed to it, on whatever is
        // placed in that region. A whole page: its nav-driven default child.
        go(target.pageId, target.regionId ? { pageId: target.pageId, regionId: target.regionId } : undefined, opensIn);
      }
    },
    [allPages, isOwnPage, toast, go, nav.back, nav.canBack],
  );

  /** Setting a link takes you to what you linked. The target's document is
   *  not loaded yet (a fresh page, or one only ever seen in the page list),
   *  so the landing region resolves in the reveal effect once it arrives. */
  const openLinkedPage = useCallback(
    /** `edit`: an element (on a shell) whose label editor opens on arrival —
     *  a nav item just added keeps its name editor across the switch. */
    (pageId: string, edit?: ElementSel, regionId?: string, opensIn?: HostOverride) => {
      nav.visit(pageId, regionId ? { pageId, regionId } : undefined, opensIn);
      setPendingReveal({ pageId, sel: null, edit });
    },
    [nav.visit], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** Store a link and open what it points at, where it will open. */
  const commitLink = (sel: ElementSel, target: LinkTarget | null) => {
    runCmp(sel.cmpId, (d, c) => A.setElementLink(d, c, sel.cmpId, sel.key, sel.index, target));
    // Clearing a link has no destination, and Back resolves only at follow
    // time; every real page target opens.
    if (!target || target.pageId === BACK_PAGE_ID) return;
    if (allPages.some((p) => p.id === target.pageId)) {
      openLinkedPage(target.pageId, undefined, target.regionId, hostOverrideFor(target, allPages, isOwnPage) ?? undefined);
    } else toast("The linked page no longer exists");
  };

  /** A link picked from the menu: where it opens starts from the default
   *  (defaultOpensIn), which "Opens in" then changes. */
  const setLinkFromPicker = (sel: ElementSel, target: LinkTarget | null) => {
    const linked = target && target.pageId !== BACK_PAGE_ID ? allPages.find((p) => p.id === target.pageId) : null;
    const owner = recordOfCmp(sel.cmpId);
    const loc = owner ? locateCmp(owner.document, sel.cmpId) : null;
    if (!target || !linked || linked.presentation || !owner || !loc) {
      commitLink(sel, target);
      return;
    }
    const into = defaultOpensIn({
      componentType: loc.list[loc.index].type,
      ownerPageId: owner.id,
      ownerRoot: owner.document.root,
      ownRegionId: loc.region,
      target: linked,
      shared: !isOwnPage(linked.id),
    });
    commitLink(sel, into ? { ...target, into } : target);
  };

  /** `just` names the element's page and component outright — for a
   *  component added in this same handler, which this render's records do
   *  not hold yet. */
  const createLinkedPage = async (
    sel: ElementSel,
    regionId: string | null,
    nameOverride?: string,
    presentation?: PagePresentation,
    just?: { owner: PageRecord; cmp: ComponentNode },
    /** Reopen the linking element's label editor on the new page (FS-REQ-65). */
    editLabel = false,
  ) => {
    // Settled only: the link-back edit below would be dropped mid-switch,
    // leaving an orphaned page behind.
    if (!page || busy || !pageSettled) return;
    // The element may sit on an ancestor shell, and the chosen region may
    // belong to any document on the canvas: the created page is placed in
    // the page that owns THAT REGION, while the name is seeded from the
    // element's own page.
    const owner = just?.owner ?? recordOfCmp(sel.cmpId) ?? page;
    const regionOwner = (regionId ? recordOfNode(regionId) : null) ?? owner;
    const ownerCmpLoc = just ? null : locateCmp(owner.document, sel.cmpId);
    const ownerCmp = just?.cmp ?? (ownerCmpLoc ? ownerCmpLoc.list[ownerCmpLoc.index] : null);
    const seed = nameOverride ?? (ownerCmp ? elementValue(ownerCmp, sel.key, sel.index) : "");
    const name = seed.trim() || (presentation === "modal" ? "New modal" : presentation ? "New drawer" : "New page");
    // The first page placed in a region takes over what that region already
    // shows. A child page REPLACES its region's content while it is open, so
    // without this the content would be stranded on the parent — visible
    // only on a page no link leads to — and the new page would open blank.
    // Later pages in the same region start empty (siblings, not copies). The
    // linking component itself never moves.
    const adopted =
      regionId && !presentation && !allPages.some((p) => p.placement?.page_id === regionOwner.id && p.placement.region_id === regionId)
        ? (regionOwner.document.regions[regionId] ?? [])
        : [];
    const adopt = adopted.some((c) => c.id === sel.cmpId) ? [] : adopted;
    const document = blankDocument(linkedRegionLabel(ownerCmp, seed));
    if (adopt.length && regionId) {
      // The region's own layout comes along with its content, so the
      // components land exactly as they sat.
      const source = findNode(regionOwner.document.root, regionId)?.node;
      if (source?.kind === "region" && document.root.kind === "region") {
        if (source.dir) document.root.dir = source.dir;
        if (source.bg) document.root.bg = source.bg;
      }
      document.regions[document.root.id] = structuredClone(adopt);
    }
    // A page created from inside a shared page is part of that page's
    // functionality: it lives in the shared page's home wireframe, beside
    // the page it is placed in.
    const home = homeOf(regionId ? regionOwner.id : owner.id);
    setBusy(true);
    try {
      const created = await createWireframePage(projectId, home.wireframeId, {
        name,
        route: slugOf(name),
        pos: posAfterLast(home.pages),
        // An overlay is placed on the owner page too: the placement parent is
        // the backdrop it renders over, and the region is a sane landing spot
        // if it is ever converted back to an ordinary page.
        placement: regionId
          ? { page_id: regionOwner.id, region_id: regionId }
          : presentation
            ? { page_id: owner.id, region_id: fallbackRegionId(owner.document.root) }
            : undefined,
        presentation,
        // The page arrives with its region already named after the route that
        // reaches it — "Users > Edit" — rather than the server's blank default.
        document,
      });
      await Promise.all([wireframe.reload(), projectPages.reload()]);
      // Link first, then open: every mutation gates on the open page being
      // settled, so navigating a line earlier would drop the link edit. The
      // batch is already queued, and the outbox sends per page, not per open
      // page, so leaving the owner page cannot strand it. runOn(owner) rather
      // than runCmp: a just-added component is not in this render's records
      // (commitOn rebases on the live page either way).
      const moved = new Set(adopt.map((c) => c.id));
      const release = (d: PageLike) => {
        const list = regionId ? d.document.regions[regionId] : undefined;
        if (regionId && list && moved.size) d.document.regions[regionId] = list.filter((c) => !moved.has(c.id));
      };
      // Same page (the usual case): the link and the hand-over are one
      // commit, so one undo takes both back.
      const together = regionOwner.id === owner.id;
      runOn(owner, (d, c) => {
        if (together) release(d);
        return A.setElementLink(d, c, sel.cmpId, sel.key, sel.index, { pageId: created.id });
      });
      if (!together && moved.size) runOn(regionOwner, (d) => void release(d));
      openLinkedPage(created.id, editLabel ? sel : undefined);
      toast(
        presentation
          ? `Created ${presentation} "${name}"`
          : regionId
            ? `Created "${name}" inside ${regionDisplayName(regionOwner.document.root, regionId)}${
                adopt.length ? `, with the ${adopt.length === 1 ? "component" : `${adopt.length} components`} already there` : ""
              }`
            : `Created page "${name}"`,
      );
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** The CRUD recipe: one click turns a list into a working prototype — Edit
   *  and Archive row actions, a status filter, and a drawer whose form mirrors
   *  the list's own columns.
   *
   *  Two writes, in this order. The drawer arrives complete from a single POST
   *  (a page is created with its whole document, so its form needs no ops of
   *  its own), and then ONE commit adds the actions, the filter and the Edit
   *  link to the list — a single op batch and a single undo step. As with every
   *  page, the created drawer sits outside the history timeline, so undo
   *  unwires the list but leaves the page; the toast says what was made.
   *
   *  Archiving is reversible, so it gets no confirmation page and no link at
   *  all. An @back link would navigate away from the very list the row was
   *  archived in, misrepresenting an action that acts in place.
   *
   *  Re-running is additive but never duplicating — see crudGaps. */
  const runCrudRecipe = async (cmpId: string) => {
    if (!page || busy || !pageSettled) return;
    // The list may sit on an ancestor shell, so the drawer is placed on
    // whichever page actually owns it.
    const owner = recordOfCmp(cmpId) ?? page;
    const loc = locateCmp(owner.document, cmpId);
    const listCmp = loc ? loc.list[loc.index] : null;
    if (!listCmp || crudDisabledReason(listCmp)) return;

    const gaps = crudGaps(listCmp);
    if (!gaps.edit && !gaps.archive && !gaps.filter && !gaps.add) {
      toast("This list already has its CRUD actions");
      return;
    }
    const name = editPageName(listCmp);
    setBusy(true);
    try {
      // An Edit action already wired up keeps its drawer; the create button
      // opens that same form.
      let editPageId: string | null = editTargetOf(listCmp);
      if (gaps.edit) {
        const home = homeOf(owner.id);
        const created = await createWireframePage(projectId, home.wireframeId, {
          name,
          route: slugOf(name),
          pos: posAfterLast(home.pages),
          // The drawer opens over the page holding the list, the same way an
          // overlay created from the link picker is placed on its backdrop.
          placement: { page_id: owner.id, region_id: fallbackRegionId(owner.document.root) },
          presentation: "drawer",
          document: buildEditDocument(listCmp, linkedRegionLabel(listCmp, EDIT_ACTION_LABEL)),
        });
        editPageId = created.id;
        await Promise.all([wireframe.reload(), projectPages.reload()]);
      }

      // One commit for the whole recipe, so it undoes as a single step.
      // commitOn rebases onto the live record, so the await above cannot make
      // this send a stale document back to the server.
      runCmp(cmpId, (d, c) => {
        if (gaps.edit) {
          const added = A.addElement(d, c, cmpId, { type: "row-action", label: EDIT_ACTION_LABEL });
          const key = added?.selectElement?.key;
          if (key && editPageId) A.setElementLink(d, c, cmpId, key, null, { pageId: editPageId });
        }
        if (gaps.archive) A.addElement(d, c, cmpId, { type: "row-action", label: ARCHIVE_ACTION_LABEL });
        if (gaps.add) {
          // "+ Client": opens the same form as the rows' Edit (FS-REQ-43).
          const added = A.addElement(d, c, cmpId, addButtonSeed(listCmp));
          const key = added?.selectElement?.key;
          if (key && editPageId) A.setElementLink(d, c, cmpId, key, null, { pageId: editPageId });
        }
        if (gaps.filter) {
          // Bind the seeded platform dataset when it is still there; a platform
          // admin can delete it, so fall back to the same values inline.
          const bound = datasets.some((ds) => ds.id === RECORD_STATUS_DATASET_ID);
          A.addElement(d, c, cmpId, {
            type: "select",
            label: FILTER_LABEL,
            data: bound
              ? { dataset: RECORD_STATUS_DATASET_ID, selected: FILTER_DEFAULT }
              : { options: FILTER_FALLBACK_OPTIONS, selected: FILTER_DEFAULT },
          });
        }
        // Keep the list selected: the element bar follows the selection, and
        // the user is most likely to keep working on the list they just built.
        return { selectCmpId: cmpId };
      });
      // Staying put is deliberate — the point is to see what was built.
      toast(gaps.edit ? `Added CRUD actions and the "${name}" drawer` : "Added the missing CRUD parts");
    } catch (err) {
      setNotice(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Rename a page that is NOT open in the editor: the op outbox only serves
   *  the open page, so this sends one direct batch, then refreshes the list.
   *  `relabel` also moves the region auto-named after the element, which is
   *  carried as a whole-tree set — the only op shape that reaches a label. */
  const renameLinkedPage = async (
    pageId: string,
    name: string,
    relabel?: { cmp: ComponentNode | null; before: string },
  ) => {
    try {
      const target = await getProjectPage(projectId, pageId);
      const ops: Op[] = [
        { op: "set", path: "name", value: name },
        { op: "set", path: "route", value: slugOf(name) },
      ];
      if (relabel) {
        const next = structuredClone(target.document) as PageDocument;
        if (relabelLinkedRegion(next, relabel.cmp, relabel.before, name)) {
          ops.push({ op: "set", path: "root", value: next.root });
        }
      }
      await sendWireframeOpBatch(projectId, wireframeId, {
        clientBatchId: defaultBatchId(),
        pageId,
        baseVersion: target.version,
        ops,
      });
      await wireframe.reload();
    } catch {
      // Cosmetic only — the element's link still resolves by id.
    }
  };

  /** Commit an element's text. A linked page whose name still matches the old
   *  text is renamed with it, so a nav item and its page stay one identity; a
   *  page renamed on its own keeps its name. */
  const commitElementText = (sel: ElementSel, text: string) => {
    // Settled only: the text edit below routes through runOn's gate anyway,
    // but the follow-on page rename must not fire when that edit is dropped.
    if (!pageSettled) return;
    const owner = recordOfCmp(sel.cmpId);
    const loc = owner ? locateCmp(owner.document, sel.cmpId) : null;
    const cmp = loc ? loc.list[loc.index] : null;
    const before = cmp ? elementValue(cmp, sel.key, sel.index) : "";
    const link = cmp ? elementLink(cmp, sel.key, sel.index) : null;
    const name = (text || "").trim();
    const targetName =
      link && link.pageId !== BACK_PAGE_ID
        ? link.pageId === owner?.id
          ? owner.name
          : allPages.find((p) => p.id === link.pageId)?.name
        : undefined;
    const follow = !!link && !!name && name !== before && targetName === before;
    if (follow && link && owner && link.pageId === owner.id) {
      // The element links to its own page: one commit, one undo step.
      runOn(owner, (d, c) => {
        const result = A.setElementText(d, c, sel.cmpId, sel.key, sel.index, text);
        d.name = name;
        d.route = slugOf(name);
        relabelLinkedRegion(d.document, cmp, before, name);
        return result;
      });
      void wireframe.reload();
      return;
    }
    runCmp(sel.cmpId, (d, c) => A.setElementText(d, c, sel.cmpId, sel.key, sel.index, text));
    if (follow && link) {
      // A rename of a page that is on screen (the open page, or another
      // shell) goes through the routed commit; anything else is sent as a
      // one-off batch by renameLinkedPage.
      const target = page?.id === link.pageId ? page : hostChain.records.find((r) => r.id === link.pageId) ?? null;
      if (target) {
        runOn(target, (d) => {
          d.name = name;
          d.route = slugOf(name);
          relabelLinkedRegion(d.document, cmp, before, name);
        });
        void wireframe.reload();
      } else {
        void renameLinkedPage(link.pageId, name, { cmp, before });
      }
    }
  };

  /** Add an element. With one of the component's elements selected it lands
   *  straight after that one (a column beside the selected column, a field
   *  under the selected field) rather than at the end; `afterSelection`
   *  false (a drop) always appends. A nav item added to a nav bar also gets
   *  a page of its own, placed in the content region that nav bar serves —
   *  its immediate child region on the page that owns the nav bar (see
   *  contentRegionFor). */
  const addElementTo = (cmpId: string, type: string, afterSelection = true, afterThis: string | null = null) => {
    const owner = recordOfCmp(cmpId);
    const loc = owner ? locateCmp(owner.document, cmpId) : null;
    const hostCmp = loc ? loc.list[loc.index] : null;
    const afterId =
      afterThis ??
      (afterSelection && selection?.kind === "element" && selection.cmpId === cmpId && isElKey(selection.key)
        ? selection.key.slice(EL_PREFIX.length)
        : null);
    // A sub-item added with a nav item selected nests one level under it and
    // goes after that item's whole branch, as its last child (FS-REQ-64).
    let seed: string | ElementSeed = type;
    let after = afterId;
    if (type === "nav-sub-item" && hostCmp && afterId) {
      const sel = findElement(hostCmp, afterId);
      if (sel && (sel.type === "nav-item" || sel.type === "nav-sub-item")) {
        seed = { type, data: { level: String(Math.min(5, navLevel(sel) + 1)) } };
        const branch = navDescendants(navSubItems(hostCmp.elements ?? []), sel.id);
        if (branch.length) after = branch[branch.length - 1].id;
      }
    }
    const result = runCmp(cmpId, (d, c) => A.addElement(d, c, cmpId, seed, null, after));
    const created = result?.selectElement;
    // A new labelled element opens straight into its label editor, so the
    // first keystrokes name it (FS-REQ-65).
    if (created && hostCmp && elementMeta(hostCmp.type, type)?.defaultLabel) setEditingElement(created);
    if (!created || !owner || !loc || hostCmp?.type !== "navbar" || (type !== "nav-item" && type !== "nav-sub-item")) return;
    const regionId = contentRegionFor(owner.document.root, loc.region);
    if (!regionId) return;
    void createLinkedPage(created, regionId, elementMeta("navbar", type)?.defaultLabel ?? "Item", undefined, undefined, true);
  };

  /** Add a component from the library (bar click or canvas drop). A nav bar
   *  arrives working, like a real one: its first item links straight away
   *  to a page placed in the content region it serves (contentRegionFor),
   *  and that page takes over whatever the region already showed — so
   *  content added beside a new nav is never stranded behind it. */
  const addComponentOn = (
    record: PageRecord | null,
    seed: { type: string; shape?: string; label?: string },
    regionId: string | null,
    index: number | null,
    customId: string | null,
    at: { x: number; y: number } | null,
    /** Land inside this canvas of the region instead (FS-REQ-68). */
    canvas?: { id: string; at: { x: number; y: number } },
  ) => {
    let added: { cmp: ComponentNode; region: string } | null = null;
    // A titled component on a page a nav item routes to is titled after
    // that route: "Clients", not "Records" (FS-REQ-58).
    if (record && !seed.label && COMPONENTS[seed.type]?.elements.some((e) => e.type === "header")) {
      const docs = [...hostChain.records, ...(page ? [page] : []), ...doc.cache.current.values()].map((r) => r.document);
      const route = navRouteLabel(record.id, docs);
      if (route) seed = { ...seed, label: route };
    }
    runOn(record, (d, c) => {
      const result = A.appendComponent(d, c, seed, regionId, index, customId, at);
      if (canvas && result?.selectCmpId) A.setComponentCanvas(d, c, result.selectCmpId, canvas.id, canvas.at);
      const loc = result?.selectCmpId ? locateCmp(d.document, result.selectCmpId) : null;
      // A plain copy: the draft is only valid inside this callback.
      if (loc) added = { cmp: JSON.parse(JSON.stringify(loc.list[loc.index])) as ComponentNode, region: loc.region };
      return result;
    });
    const made = added as { cmp: ComponentNode; region: string } | null;
    if (!record || !made || made.cmp.type !== "navbar") return;
    const item = byPos(made.cmp.elements ?? []).find((e) => e.type === "nav-item");
    const content = contentRegionFor(record.document.root, made.region);
    if (!item || !content) return;
    void createLinkedPage({ cmpId: made.cmp.id, key: A.elKey(item.id), index: null }, content, item.label, undefined, {
      owner: record,
      cmp: made.cmp,
    });
  };

  // ── Builder ───────────────────────────────────────────────────────────────

  const openBuilderFor = (cmpId: string) => {
    const rec = recordOfCmp(cmpId);
    const loc = rec && locateCmp(rec.document, cmpId);
    const node = loc ? loc.list[loc.index] : null;
    if (!node) return;
    if (node.type === "custom") {
      if (node.customId) setBuilder({ open: true, defId: node.customId });
      return;
    }
    if (node.type !== "editable-component") return;
    const existing = node.customId && customComponents.find((d) => d.id === node.customId);
    if (existing) {
      setBuilder({ open: true, defId: existing.id });
      return;
    }
    // Link a definition to a legacy instance that has none, then open it.
    const created = A.createEditableDefinition(node.label, customComponents);
    runCmp(cmpId, (d) => {
      const loc2 = locateCmp(d.document, cmpId);
      if (loc2) loc2.list[loc2.index].customId = created.id;
      return { newDef: created };
    });
    setBuilder({ open: true, defId: created.id });
  };

  // Plain function, not useCallback: commitElementText/addElementTo close
  // over the current page and pages, so memoising on `run` alone would hand
  // the canvas stale closures. Everything routes by the component's id, so
  // a shell component's edits land on the page that owns it.
  /** Capture where each component in a region currently renders, so
   *  switching the region to free layout keeps everything exactly where it
   *  sits. Foreign ids (an outlet's child-page components) are handed over
   *  too; the action ignores any id not in the region's own list. */
  const measureFreeStamps = (regionId: string): A.FreeStamp[] => {
    const region = document.querySelector(`[data-region-id="${CSS.escape(regionId)}"]`);
    const body = region?.querySelector(":scope > .rg-body") as HTMLElement | null;
    if (!body) return [];
    const bodyRect = body.getBoundingClientRect();
    // Rects are screen pixels, which a fitted stage shrinks; positions and
    // sizes are stored in the device's own pixels (see stage.tsx).
    const scale = stageScale(body);
    const stamps: A.FreeStamp[] = [];
    body.querySelectorAll<HTMLElement>("[data-cmp-id]").forEach((el) => {
      const r = el.getBoundingClientRect();
      stamps.push({
        id: el.dataset.cmpId ?? "",
        x: (r.left - bodyRect.left) / scale + body.scrollLeft,
        y: (r.top - bodyRect.top) / scale + body.scrollTop,
        w: el.offsetWidth,
        h: el.offsetHeight,
      });
    });
    return stamps;
  };

  /** Capture where one component currently renders inside its region body,
   *  so floating it lifts it exactly where it sits. */
  const measureCmpStamp = (cmpId: string): A.FreeStamp | null => {
    const el = document.querySelector<HTMLElement>(`.cmp[data-cmp-id="${CSS.escape(cmpId)}"]`);
    const body = el?.closest(".rg-body") as HTMLElement | null;
    if (!el || !body) return null;
    const bodyRect = body.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const scale = stageScale(body);
    return {
      id: cmpId,
      x: (r.left - bodyRect.left) / scale + body.scrollLeft,
      y: (r.top - bodyRect.top) / scale + body.scrollTop,
      w: el.offsetWidth,
      h: el.offsetHeight,
    };
  };

  const editFor = (id: string): SchematicEdit => ({
    setPropValue: (key, text) => runCmp(id, (d, c) => A.setPropValue(d, c, id, key, text)),
    setElementLabel: (elId, text) => commitElementText({ cmpId: id, key: elKey(elId), index: null }, text),
    setElementData: (elId, key, value) => runCmp(id, (d, c) => A.setElementData(d, c, id, elId, key, value)),
    addElement: (type, afterId) => addElementTo(id, type, true, afterId ?? null),
    removeElement: (elId) => runCmp(id, (d, c) => A.removeElement(d, c, id, elId)),
    addRow: () => runCmp(id, (d, c) => A.addListRow(d, c, id)),
    removeRow: (row, shown) => runCmp(id, (d, c) => A.removeListRow(d, c, id, row, shown)),
    setListCell: (row, columnId, text) => runCmp(id, (d, c) => A.setListCell(d, c, id, row, columnId, text)),
    // One commit for the whole batch: a multi-selection drag undoes as one.
    moveElementsTo: (moves, props) =>
      runCmp(id, (d, c) => {
        for (const m of moves) A.setElementPosition(d, c, id, m.id, m.x, m.y);
        for (const [key, value] of Object.entries(props ?? {})) A.setPropValue(d, c, id, key, value);
      }),
    resizeElementTo: (elId, w, h) => runCmp(id, (d, c) => A.setElementSize(d, c, id, elId, w, h)),
    reorderElement: (srcId, targetId, before) => runCmp(id, (d, c) => A.reorderElement(d, c, id, srcId, targetId, before)),
  });

  /** The open page plus its ancestor shells: a nav item linking to any of
   *  these renders as the current tab (see SchematicChrome.activePageIds). */
  // A link to one region of a page narrows that page to the region: the
  // canvas draws the narrowed levels, while every edit still resolves against
  // the full documents (ids are unchanged).
  const view = useMemo(
    () => (page ? focusView(nav.focus, page, host) : null),
    [nav.focus, page, host],
  );
  const activePageIds = useMemo(
    () => (page ? [page.id, ...host.map((h) => h.pageId)] : []),
    [page?.id, host], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // ── Annotations (notes + tasks) ───────────────────────────────────────────

  const noteItems = useMemo(() => annotations.filter((a) => a.kind === "note"), [annotations]);
  const taskItems = useMemo(() => annotations.filter((a) => a.kind === "task"), [annotations]);
  const openTaskCount = useMemo(() => taskItems.filter((t) => !t.resolved_at).length, [taskItems]);

  /** What the composer would pin a new annotation to. A scalar-prop selection
   *  (a heading token) falls back to its component — the label shows that. */
  const composerTarget = useMemo((): ComposerTarget | null => {
    if (!selection) return null;
    if (selection.kind === "region") {
      const rec = recordOfNode(selection.id);
      return rec
        ? {
            pageId: rec.id,
            kind: "region",
            targetId: selection.id,
            cmpId: null,
            label: `Region · ${regionDisplayName(rec.document.root, selection.id)}`,
          }
        : null;
    }
    const cmpId = selection.kind === "cmp" ? selection.id : selection.cmpId;
    const rec = recordOfCmp(cmpId);
    const loc = rec ? locateCmp(rec.document, cmpId) : null;
    const cmp = loc ? loc.list[loc.index] : null;
    if (!rec || !cmp) return null;
    if (selection.kind === "element" && isElKey(selection.key)) {
      const el = findElement(cmp, selection.key.slice(EL_PREFIX.length));
      if (el) {
        const label = el.label.trim() || elementMeta(cmp.type, el.type)?.label || el.type;
        return { pageId: rec.id, kind: "element", targetId: el.id, cmpId, label: `Element · ${label}` };
      }
    }
    return {
      pageId: rec.id,
      kind: "cmp",
      targetId: cmpId,
      cmpId: null,
      label: `Component · ${cmp.label || COMPONENTS[cmp.type]?.label || cmp.type}`,
    };
  }, [selection, recordOfCmp, recordOfNode]);

  /** Resolve an annotation's target against whatever documents are at hand:
   *  the open page, its shells, or the page cache. Off-canvas pages fall back
   *  to the label snapshotted at creation. */
  const describeTarget = useCallback(
    (a: WireframeAnnotation): TargetInfo => {
      const fallback =
        a.target_label ||
        (a.target_kind === "region" ? "Region" : a.target_kind === "cmp" ? "Component" : "Element");
      if (!pages.some((p) => p.id === a.page_id)) return { state: "orphan", label: fallback };
      const rec =
        (page?.id === a.page_id ? page : null) ??
        hostChain.records.find((r) => r.id === a.page_id) ??
        doc.cache.current.get(a.page_id) ??
        null;
      if (!rec) return { state: "unknown", label: fallback };
      if (a.target_kind === "region") {
        const found = findNode(rec.document.root, a.target_id);
        return found?.node.kind === "region"
          ? { state: "live", label: `Region · ${regionDisplayName(rec.document.root, a.target_id)}` }
          : { state: "orphan", label: fallback };
      }
      const cmpId = a.target_kind === "cmp" ? a.target_id : a.target_cmp_id ?? "";
      const loc = locateCmp(rec.document, cmpId);
      const cmp = loc ? loc.list[loc.index] : null;
      if (!cmp) return { state: "orphan", label: fallback };
      if (a.target_kind === "cmp") {
        return { state: "live", label: `Component · ${cmp.label || COMPONENTS[cmp.type]?.label || cmp.type}` };
      }
      const el = findElement(cmp, a.target_id);
      return el
        ? { state: "live", label: `Element · ${el.label.trim() || elementMeta(cmp.type, el.type)?.label || el.type}` }
        : { state: "orphan", label: fallback };
    },
    [pages, page, hostChain.records, doc.cache],
  );

  /** Canvas markers: annotations on the visible documents only; a resolved
   *  task loses its marker. Ids are page-unique, so flat sets suffice. */
  const annotationMarks = useMemo((): AnnotationMarks => {
    const mk = () => ({ regions: new Set<string>(), cmps: new Set<string>(), els: new Set<string>() });
    const notes = mk();
    const tasks = mk();
    const visible = new Set(activePageIds);
    for (const a of annotations) {
      if (!visible.has(a.page_id)) continue;
      if (a.kind === "task" && a.resolved_at) continue;
      const m = a.kind === "task" ? tasks : notes;
      if (a.target_kind === "region") m.regions.add(a.target_id);
      else if (a.target_kind === "cmp") m.cmps.add(a.target_id);
      else m.els.add(a.target_id);
    }
    return { notes, tasks };
  }, [annotations, activePageIds]);

  const reloadAnnotations = annotationsLoad.reload;

  const createAnnotation = useCallback(
    async (kind: AnnotationKind, text: string) => {
      if (!composerTarget) return;
      try {
        await createWireframeAnnotation(projectId, wireframeId, {
          page_id: composerTarget.pageId,
          kind,
          target_kind: composerTarget.kind,
          target_id: composerTarget.targetId,
          target_cmp_id: composerTarget.kind === "element" ? composerTarget.cmpId : undefined,
          target_label: composerTarget.label,
          text,
        });
        await reloadAnnotations();
      } catch (err) {
        setNotice(errorMessage(err));
      }
    },
    [composerTarget, projectId, wireframeId, reloadAnnotations],
  );

  const patchAnnotation = useCallback(
    (a: WireframeAnnotation, patch: { text?: string; resolved?: boolean }) => {
      updateWireframeAnnotation(projectId, wireframeId, a.id, patch)
        .then(() => reloadAnnotations())
        .catch((err) => setNotice(errorMessage(err)));
    },
    [projectId, wireframeId, reloadAnnotations],
  );

  const removeAnnotation = useCallback(
    (a: WireframeAnnotation) => {
      deleteWireframeAnnotation(projectId, wireframeId, a.id)
        .then(() => reloadAnnotations())
        .catch((err) => setNotice(errorMessage(err)));
    },
    [projectId, wireframeId, reloadAnnotations],
  );

  /** A canvas marker was clicked: select its node and show its annotations. */
  const openAnnotationsFor = useCallback((sel: Selection, kind: "note" | "task") => {
    setSelection(sel);
    setRightTab(kind === "task" ? "tasks" : "notes");
    setRightCollapsed(false);
  }, []);

  // A hovered row or badge can unmount without a mouseleave (tab switch,
  // page switch, delete) — drop the stale highlight rather than leave a
  // marker glowing.
  useEffect(() => {
    setHotMark(null);
  }, [rightTab, activePageId]);

  /** Jump from a list row to its target, switching pages when needed. */
  const jumpToAnnotation = useCallback(
    (a: WireframeAnnotation) => {
      if (!pages.some((p) => p.id === a.page_id)) {
        toast("That page no longer exists");
        return;
      }
      const sel: Selection =
        a.target_kind === "region"
          ? { kind: "region", id: a.target_id }
          : a.target_kind === "cmp"
            ? { kind: "cmp", id: a.target_id }
            : { kind: "element", cmpId: a.target_cmp_id ?? "", key: elKey(a.target_id), index: null };
      if (editableRecords().some((r) => r.id === a.page_id)) {
        if (describeTarget(a).state === "orphan") toast("Target no longer exists");
        else setSelection(sel);
        return;
      }
      nav.visit(a.page_id);
      setPendingReveal({ pageId: a.page_id, sel });
    },
    [pages, toast, editableRecords, describeTarget, nav.visit], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Declared after the selection-clearing effect above, so once the
  // jumped-to page settles this applies the stashed selection last.
  useEffect(() => {
    if (!pendingReveal) return;
    if (!allPages.some((p) => p.id === pendingReveal.pageId)) {
      setPendingReveal(null);
      return;
    }
    if (!pageSettled || !page || page.id !== pendingReveal.pageId) return;
    const { sel } = pendingReveal;
    if (!sel) {
      if (pendingReveal.edit) {
        setSelection({ kind: "element", ...pendingReveal.edit });
        setEditingElement(pendingReveal.edit);
        setPendingReveal(null);
        return;
      }
      // Arrived from a link: land on the page's main content region, ready
      // to build in it.
      setSelection({ kind: "region", id: fallbackRegionId(page.document.root) });
      setPendingReveal(null);
      return;
    }
    const found =
      sel.kind === "region"
        ? !!findNode(page.document.root, sel.id)
        : sel.kind === "cmp"
          ? !!locateCmp(page.document, sel.id)
          : (() => {
              const loc = locateCmp(page.document, sel.cmpId);
              const cmp = loc ? loc.list[loc.index] : null;
              return !!cmp && !!findElement(cmp, sel.key.slice(EL_PREFIX.length));
            })();
    if (found) setSelection(sel);
    else toast("Target no longer exists");
    setPendingReveal(null);
  }, [pendingReveal, pageSettled, page, allPages, toast]);

  // Mobile and tablet wireframes edit inside a device-shaped stage scaled to
  // fit the canvas area; desktop keeps the full-bleed canvas (see stage.tsx
  // and "Device stage" in studio.css). Resolved above the early returns
  // because measuring the stage is a hook.
  const interfaceType = wireframe.data?.interface_type ?? "desktop";
  const stageFit = useStageFit(canvasWrap, interfaceType);
  // A desktop page narrower than it is designed scales down whole instead of
  // squeezing its flexible columns (FS-REQ-37; see useDesktopFit).
  const desktopDesignW = page
    ? Math.max(DESKTOP_DESIGN_W, deviceMinWidth(view?.doc ?? page.document, view?.host ?? host, page.presentation, DESKTOP_FLEX_FLOOR))
    : DESKTOP_DESIGN_W;
  // The canvas width is remembered so the preview draws each page as wide as
  // it is drawn here (FS-REQ-112).
  const desktopFit = useDesktopFit(canvasWrap, desktopDesignW, interfaceType === "desktop" && !!page, {
    onRoom: (w) => rememberEditorRoom(wireframeId, w),
  });

  // Only the cold start blanks the studio: reload() keeps data, so page
  // create/rename/delete refresh the list without unmounting the canvas.
  if (wireframe.loading && !wireframe.data) return <div className="page muted">Loading…</div>;
  if (wireframe.error || !wireframe.data) return <div className="page error">{wireframe.error ?? "Not found"}</div>;

  const builderInitial = builder.defId ? customComponents.find((d) => d.id === builder.defId) ?? null : null;

  const framed = interfaceType !== "desktop";
  const device = deviceClass(interfaceType);
  // Desktop pages widen for their fixed-px columns and the canvas scrolls to
  // them; a framed device keeps its screen width, like the hardware it draws.
  const minDeviceWidth = !framed && page ? deviceMinWidth(view?.doc ?? page.document, view?.host ?? host, page.presentation) : 0;
  // A switch in flight dims the (still rendered) outgoing page after a beat;
  // a fast switch shows nothing at all (see .page-switching in studio.css).
  const pageSwitching = !!page && !pageSettled;

  return (
    <div
      className="studio"
      onPointerDownCapture={(e) => {
        pressOnDeadSpace.current = !dialogOpen && outsideDeadSpace(e.target as HTMLElement);
      }}
      onClick={(e) => {
        // Deselect only when the press AND the release both landed on dead
        // space: a text-selection drag out of an input must not deselect,
        // and click (not pointerdown) so a control's blur-commit runs
        // before the inspector section unmounts.
        if (pressOnDeadSpace.current && outsideDeadSpace(e.target as HTMLElement)) {
          setSelection(null);
          setEditingElement(null);
        }
      }}
    >
      <div className="topbar">
        <div className="brand">
          {wireframe.data.name}
          {/* A member edits nothing but may still pin tasks, so say which. */}
          {!canWrite && <span className="v"> · {canAddTasks ? "tasks only" : "read only"}</span>}
        </div>
        {versionCount !== null && <div className="crumbs"><b>v{versionCount}</b></div>}
        {/* The component library fills the bar's spare middle; viewers get a plain spacer. */}
        {canWrite ? (
          <ComponentBar
            canWrite={canWrite}
            onAdd={(type) => {
              // Land in the selected region (which may belong to an ancestor
              // shell); with nothing selected, the open page's first region.
              const regionId = targetRegionId();
              const target = regionId ? recordOfNode(regionId) : page;
              addComponentOn(target, { type }, regionId, null, null, null);
            }}
          />
        ) : (
          <div className="spacer" />
        )}
        <div className="page-nav">
          <button className="btn ghost" disabled={!nav.canBack} title="Back to previous page" onClick={nav.back}>‹</button>
          <button className="btn ghost" disabled={!nav.canForward} title="Forward to next page" onClick={nav.forward}>›</button>
        </div>
        <PageSelect
          pages={orderedPages}
          activeId={activePageId}
          activeName={sharedOpen ? sharedPageName(sharedOpen, projectPages.pages) : undefined}
          canWrite={canWrite}
          landingId={landingId}
          landingPinned={landingPinned}
          onSelect={go}
          onAdd={openAddPage}
          onDelete={removePage}
          onSetLanding={setLanding}
        />
        {canWrite && (
          <>
            <button className="btn ghost" disabled={!history.canUndo || !pageSettled} title="Undo (Ctrl/⌘+Z)" onClick={history.undo}>↶ Undo</button>
            <button className="btn ghost" disabled={!history.canRedo || !pageSettled} title="Redo (Ctrl/⌘+Shift+Z)" onClick={history.redo}>↷ Redo</button>
            <button className="btn ghost" disabled={busy} title="Save a snapshot of this wireframe" onClick={() => void saveVersion()}>Save snapshot</button>
          </>
        )}
      </div>
      {notice && <div className="status-banner warn">{notice} <button className="btn small ghost" onClick={() => setNotice(null)}>Dismiss</button></div>}
      {sync.conflict && <div className="status-banner warn">{sync.conflict}</div>}

      <div className="workspace">
        <div className={`app${rightCollapsed ? " right-collapsed" : ""}`}>
          <section className="panel center">
            <div
              className={`canvas-wrap${framed ? " framed" : ""}`}
              ref={canvasWrap}
              onClick={(e) => {
                // Clicking off — the gutter around the page, or dead space
                // inside it — clears the selection. Anything selectable or
                // interactive handles (or guards) its own clicks.
                if ((e.target as HTMLElement).closest(".cmp, .rg, .rg-toolbar, .split-div")) return;
                setSelection(null);
              }}
            >
              <Stage fit={stageFit ?? desktopFit} desktop={!framed}>
              <div
                className={`device ${device}${pageSwitching ? " page-switching" : ""}`}
                style={stageFit ? stageFit.device : desktopFit ? desktopFit.device : minDeviceWidth > 0 ? { minWidth: minDeviceWidth } : undefined}
              >
                {page ? (
                  <Canvas
                    doc={view?.doc ?? page.document}
                    host={view?.host ?? host}
                    presentation={page.presentation}
                    onDismissOverlay={() => {
                      // Back where the trail knows it; a page opened cold
                      // (deep link, page picker) falls back to its backdrop.
                      if (nav.canBack) nav.back();
                      else if (host.length) nav.visit(host[host.length - 1].pageId);
                    }}
                    activePageIds={activePageIds}
                    selection={selection}
                    editingElement={editingElement}
                    defs={customComponents}
                    datasets={datasets}
                    canWrite={canWrite}
                    marks={annotationMarks}
                    onMarkClick={openAnnotationsFor}
                    hotMark={hotMark}
                    onMarkHover={setHotMark}
                    linkHotRegion={linkHotRegion}
                    onSelect={setSelection}
                    editFor={editFor}
                    onEditEnd={() => setEditingElement(null)}
                    onFollow={followLink}
                    onMove={(id, delta) => runCmp(id, (d, c) => A.moveComponent(d, c, id, delta))}
                    onCopy={copyCmp}
                    onRemove={(id) => runCmp(id, (d, c) => A.removeComponent(d, c, id))}
                    onEditStructure={openBuilderFor}
                    onDropPattern={(id, regionId) => runNode(regionId, (d, c) => A.applyPattern(d, c, id, regionId))}
                    onDropComponent={(type, customId, regionId, index, shapeId, at) =>
                      addComponentOn(recordOfNode(regionId), { type, shape: shapeId }, regionId, index, customId ?? null, at ?? null)
                    }
                    onDropElement={(type, cmpId) => addElementTo(cmpId, type, false)}
                    onReorder={(src, target, before) => {
                      const srcRec = recordOfCmp(src);
                      const dstRec = recordOfCmp(target);
                      if (!srcRec || !dstRec) return;
                      if (srcRec.id === dstRec.id) {
                        runOn(srcRec, (d, c) => A.reorderById(d, c, src, target, before));
                        return;
                      }
                      // Dragged across shell levels: land beside the target
                      // on ITS page.
                      moveAcross(src, srcRec, dstRec, (dstDoc) => {
                        const loc = locateCmp(dstDoc, target);
                        return loc
                          ? { regionId: loc.region, index: before ? loc.index : loc.index + 1 }
                          : { regionId: null, index: null };
                      });
                    }}
                    onMoveToRegion={(src, regionId, at) => {
                      const srcRec = recordOfCmp(src);
                      const dstRec = recordOfNode(regionId);
                      if (!srcRec || !dstRec) return;
                      if (srcRec.id === dstRec.id) {
                        runOn(srcRec, (d, c) => A.moveToRegion(d, c, src, regionId, at ?? null));
                        return;
                      }
                      moveAcross(src, srcRec, dstRec, () => ({ regionId, index: null }));
                    }}
                    onSplit={(regionId, side) => runNode(regionId, (d, c) => A.splitRegionAction(d, c, regionId, side))}
                    onRemoveRegion={(regionId) => runNode(regionId, (d, c) => A.removeRegionAction(d, c, regionId))}
                    onResize={(changes) => {
                      if (changes.length > 0) runNode(changes[0].id, (d, c) => A.resizeNodes(d, c, changes));
                    }}
                    onResizeCmp={(id, size, grow) => runCmp(id, (d, c) => A.setComponentSize(d, c, id, size, grow))}
                    onMoveCmp={(id, pos, grow, stamp) => runCmp(id, (d, c) => A.setComponentPosition(d, c, id, pos.x, pos.y, grow, stamp ?? null))}
                    onDropIntoCanvas={(payload, canvasId, regionId, at) => {
                      const rec = recordOfNode(regionId);
                      if (payload.kind === "component") {
                        addComponentOn(rec, { type: payload.type, shape: payload.shape }, regionId, null, payload.customId ?? null, null, { id: canvasId, at });
                        return;
                      }
                      // An existing component: from this region it moves in
                      // one step; from elsewhere it joins the region first.
                      const srcRec = recordOfCmp(payload.id);
                      if (!srcRec || !rec || srcRec.id !== rec.id) return;
                      runOn(rec, (d, c) => {
                        A.moveToRegion(d, c, payload.id, regionId);
                        return A.setComponentCanvas(d, c, payload.id, canvasId, at);
                      });
                    }}
                  />
                ) : (
                  <div className="frame-body flat"><div className="empty-hint">Loading page…</div></div>
                )}
              </div>
              </Stage>
            </div>
            <ElementBar
              cmpType={selectedCmpType}
              canWrite={canWrite}
              onAdd={(type) => {
                if (selectedCmpId) addElementTo(selectedCmpId, type);
              }}
              recipeDisabled={() => (busy ? "Busy" : crudDisabledReason(selectedCmp))}
              onRunRecipe={(id) => {
                if (id === "crud" && selectedCmpId) void runCrudRecipe(selectedCmpId);
              }}
            />
          </section>

          {rightCollapsed ? (
            <PanelRail side="right" label="Inspector" shortcut="Ctrl/⌘+I" onExpand={() => setRightCollapsed(false)} />
          ) : (
            <aside className="panel" id="rightPanel">
              {/* Mirrors the Library header: button on the canvas-facing edge, tabs across the rest. */}
              <div className="panel-head panel-head-right">
                <PanelCollapse side="right" label="Inspector" shortcut="Ctrl/⌘+I" onCollapse={() => setRightCollapsed(true)} />
                <div className="panel-tabs" role="tablist" aria-label="Studio panel">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === "inspector"}
                    className={`page-subtab${rightTab === "inspector" ? " active" : ""}`}
                    onClick={() => setRightTab("inspector")}
                  >
                    Inspector
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === "notes"}
                    className={`page-subtab${rightTab === "notes" ? " active" : ""}`}
                    onClick={() => setRightTab("notes")}
                  >
                    Notes
                    {noteItems.length > 0 && <span className="page-subtab-count">{noteItems.length}</span>}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === "tasks"}
                    className={`page-subtab${rightTab === "tasks" ? " active" : ""}`}
                    onClick={() => setRightTab("tasks")}
                  >
                    Tasks
                    {openTaskCount > 0 && <span className="page-subtab-count">{openTaskCount}</span>}
                  </button>
                </div>
              </div>
              {rightTab !== "inspector" ? (
                <AnnotationsPanel
                  key={rightTab}
                  kind={rightTab === "tasks" ? "task" : "note"}
                  items={rightTab === "tasks" ? taskItems : noteItems}
                  loading={annotationsLoad.loading}
                  error={annotationsLoad.error}
                  pages={pages}
                  activePageId={activePageId}
                  composerTarget={composerTarget}
                  // A member may add tasks and nothing else, so the Notes tab
                  // stays composer-less for them and no row offers Edit or
                  // Delete on either tab.
                  canCreate={canWrite || (rightTab === "tasks" && canAddTasks)}
                  canWrite={canWrite}
                  describeTarget={describeTarget}
                  hotTarget={hotMark}
                  onHoverTarget={setHotMark}
                  onCreate={(text) => createAnnotation(rightTab === "tasks" ? "task" : "note", text)}
                  onEdit={(a, text) => patchAnnotation(a, { text })}
                  onDelete={removeAnnotation}
                  onResolve={(a, resolved) => patchAnnotation(a, { resolved })}
                  onJump={jumpToAnnotation}
                />
              ) : page ? (
            <Inspector
              page={page}
              documents={[page.document, ...host.map((h) => h.doc)]}
              pages={pages}
              projectPages={projectPages.pages}
              wireframeId={wireframeId}
              datasets={datasets}
              selection={selection}
              selectedCmp={selectedCmp}
              canWrite={canWrite}
              onPageField={(field, value) => run((d) => { d[field] = value; d.route = slugOf(value); }, `page.${field}`)}
              onCmpType={(id, type) => runCmp(id, (d, c) => A.setComponentType(d, c, id, type))}
              onCmpShape={(id, shapeId) => runCmp(id, (d, c) => A.setComponentShape(d, c, id, shapeId))}
              onCmpLayout={(id, layoutId) => runCmp(id, (d, c) => A.setComponentLayout(d, c, id, layoutId))}
              onCmpLabel={(id, label) => runCmp(id, (d, c) => A.setComponentLabel(d, c, id, label), `label.${id}`)}
              onCmpProp={(id, key, value) => runCmp(id, (d, c) => A.setPropValue(d, c, id, key, value), `prop.${id}.${key}`)}
              onCmpHeight={(id, mode) => runCmp(id, (d, c) => A.setComponentHeight(d, c, id, mode))}
              onCmpWidth={(id, w) => runCmp(id, (d, c) => A.setComponentWidth(d, c, id, w))}
              canvasesBeside={canvasesBeside}
              onCmpCanvas={(id, canvasId) => runCmp(id, (d, c) => A.setComponentCanvas(d, c, id, canvasId))}
              onCmpFloat={(id, floating) => {
                // Floating freezes the rendered box; measure before the
                // commit re-renders it.
                const stamp = floating ? measureCmpStamp(id) : null;
                runCmp(id, (d, c) => A.setComponentFloat(d, c, id, floating, stamp));
              }}
              onRegionLabel={(id, label) => runNode(id, (d, c) => A.setRegionLabelAction(d, c, id, label), `region.${id}`)}
              onRegionBg={(id, bg) => runNode(id, (d, c) => A.setRegionBgAction(d, c, id, bg), `region-bg.${id}`)}
              onRegionSize={(id, size) => runNode(id, (d, c) => A.resizeNodes(d, c, [{ id, size }]))}
              onRegionDir={(id, dir) => {
                // Free layout freezes the rendered boxes; measure before the
                // commit re-renders them.
                const stamps = dir === "free" ? measureFreeStamps(id) : undefined;
                runNode(id, (d, c) => A.setRegionDirAction(d, c, id, dir, stamps));
              }}
              onSplit={(id, side) => runNode(id, (d, c) => A.splitRegionAction(d, c, id, side))}
              onRemoveRegion={(id) => runNode(id, (d, c) => A.removeRegionAction(d, c, id))}
              enclosingRegion={enclosingRegion}
              onSelectRegion={(id) => setSelection({ kind: "region", id })}
              onElementText={commitElementText}
              onElementData={(sel, key, value) => {
                if (isElKey(sel.key)) runCmp(sel.cmpId, (d, c) => A.setElementData(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length), key, value), `eldata.${sel.cmpId}.${sel.key}.${key}`);
              }}
              onElementType={(sel, type) => {
                if (isElKey(sel.key)) runCmp(sel.cmpId, (d, c) => A.setElementType(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length), type));
              }}
              onMoveElement={(sel, delta) => {
                if (isElKey(sel.key)) runCmp(sel.cmpId, (d, c) => A.moveElement(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length), delta));
              }}
              onRemoveElement={(sel) => {
                if (isElKey(sel.key)) runCmp(sel.cmpId, (d, c) => A.removeElement(d, c, sel.cmpId, sel.key.slice(EL_PREFIX.length)));
              }}
              onSetLink={setLinkFromPicker}
              onSetLinkOpensIn={commitLink}
              onCreateLinkedPage={(sel, regionId, presentation) => void createLinkedPage(sel, regionId, undefined, presentation)}
              onHoverLinkRegion={setLinkHotRegion}
              linkRegions={linkRegions}
              onPagePresentation={(value) => {
                run((d) => {
                  d.presentation = value;
                });
                void wireframe.reload();
              }}
              onCreateDataset={openCreateDataset}
              onUpdateDatasetValues={updateDatasetValues}
              onUpdateDatasetTerms={updateDatasetTerms}
              onDeleteDataset={removeDataset}
            />
              ) : (
                <div className="panel-body" />
              )}
            </aside>
          )}
        </div>
      </div>

      <Drawer
        open={!!pageDraft}
        title="New page"
        description="A page is one screen of this wireframe; its URL comes from its name."
        onClose={() => setPageDraft(null)}
        onSubmit={submitPage}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setPageDraft(null)}>Cancel</button>
            <button className="btn primary" disabled={busy || !pageDraft?.name.trim()}>{busy ? "Creating…" : "Create page"}</button>
          </>
        }
      >
        <Field label="Name" hint={pageDraft?.name.trim() ? `Route ${slugOf(pageDraft.name)}` : undefined}>
          <input
            className="input"
            required
            value={pageDraft?.name ?? ""}
            onChange={(e) => setPageDraft((d) => d && { ...d, name: e.target.value })}
          />
        </Field>
      </Drawer>

      <Drawer
        open={!!datasetDraft}
        title="New dataset"
        description="A reusable list of values; every wireframe in this project can bind columns and dropdowns to it."
        onClose={() => setDatasetDraft(null)}
        onSubmit={submitDataset}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setDatasetDraft(null)}>Cancel</button>
            <button className="btn primary" disabled={busy || !datasetDraft?.name.trim()}>
              {busy ? "Creating…" : "Create dataset"}
            </button>
          </>
        }
      >
        <Field label="Name">
          <input
            className="input"
            required
            value={datasetDraft?.name ?? ""}
            onChange={(e) => setDatasetDraft((d) => d && { ...d, name: e.target.value })}
          />
        </Field>
        <Field label="Data kind">
          <select
            className="select"
            value={datasetDraft?.kind ?? "text"}
            onChange={(e) => setDatasetDraft((d) => d && { ...d, kind: e.target.value as DataKind })}
          >
            {DATA_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </Field>
        <Field label="Values">
          <textarea
            className="input"
            rows={8}
            placeholder={"One value per line"}
            value={datasetDraft?.values ?? ""}
            onChange={(e) => setDatasetDraft((d) => d && { ...d, values: e.target.value })}
          />
        </Field>
      </Drawer>

      <ConfirmDrawer
        open={!!pendingDelete}
        title="Delete page"
        onClose={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
      >
        <p>
          Delete <b>{pages.find((p) => p.id === pendingDelete?.id)?.name ?? "this page"}</b>? Pages linked inside its regions
          become top-level. Saved versions keep their copy.
        </p>
        {!!deleteUsages?.length && (
          <p className="status-banner warn">
            Used by {usageWireframes(deleteUsages)}. Links there will show as a missing page.
          </p>
        )}
      </ConfirmDrawer>

      {builder.open && (
        <Builder
          key={builder.defId ?? "new"}
          initial={builderInitial}
          toast={toast}
          onClose={() => setBuilder({ open: false, defId: null })}
          onSave={(def) => {
            const idx = customComponents.findIndex((d) => d.id === def.id);
            const next = idx >= 0 ? customComponents.map((d) => (d.id === def.id ? def : d)) : [...customComponents, def];
            persistDefs(next);
            setBuilder({ open: false, defId: null });
            toast(`Saved "${def.name}"`);
          }}
          onDelete={(id) => {
            persistDefs(customComponents.filter((d) => d.id !== id));
            setBuilder({ open: false, defId: null });
            toast("Component deleted");
          }}
        />
      )}

      <div className={`toast${toastMsg ? " show" : ""}`}>{toastMsg}</div>
    </div>
  );
}
