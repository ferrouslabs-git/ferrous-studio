// Editor actions. Each one mutates an immer draft of the page in place and
// returns UI hints (what to select, what to toast). The caller runs it
// through the history hook, which diffs before/after into ops and hands them
// to the outbox.
//
// Positions are fractional indices; a list's array order always equals its
// pos order, so "insert at index i" means "give it a pos between i-1 and i".
//
// Addressing: an "element" is one addressable piece of a component. A typed
// child node (ElementNode) is addressed by the key `el:<id>` with a null
// index; a scalar prop token (the brand text, a heading) by its prop key.
// Selection, Inspector editing and link targets all use this addressing.
import { ComponentSeed, COMPONENTS, elementDefaultData, ElementSeed, elementMeta, isMultiPick, navAlign, PATTERNS, PatternTemplate } from "../catalog";
import { PageLike } from "./applyOps";
import { DatasetRef, suggestDataset } from "./datasetMatch";
import { byPos, posAfterLast, posAtIndex, posBetween, reposition } from "./positions";
import { defaultElementsFor, getDefaultProps, makeElement, uid } from "./regions";
import {
  cmpSize,
  DEFAULT_REGION_LABEL,
  firstRegionId,
  newRegion,
  nodePath,
  numberRegions,
  removeRegion,
  setNodeSize,
  setRegionBg,
  setRegionDir,
  setRegionLabel,
  splitRegion,
  SplitSide,
  walkNodes,
} from "./tree";
import { ComponentNode, ElementNode, LayoutNode, LinkTarget, PageDocument, Size } from "./types";

export interface CustomDef {
  id: string;
  name: string;
  desc?: string;
  icon?: string;
  color?: string;
  rootLayout?: "col" | "row" | "grid";
  rootAlign?: "start" | "center" | "end";
  rootGridCols?: number;
  rootGap?: number;
  rootPadding?: number;
  slots: Slot[];
}

export type Slot =
  | { id: string; type: "group"; layout?: "col" | "row" | "grid"; align?: "start" | "center" | "end"; gridCols?: number; label?: string; children: Slot[] }
  | { id: string; type: string; label?: string };

export interface ActionResult {
  selectCmpId?: string | null;
  selectRegionId?: string | null;
  /** Select one element: `{ cmpId, key: "el:<id>", index: null }`. */
  selectElement?: { cmpId: string; key: string; index: number | null };
  toast?: string;
  /** A definition created as a side effect (editable components); persist it at project level. */
  newDef?: CustomDef;
}

export interface ActionContext {
  customComponents: readonly CustomDef[];
  /** Bindable datasets, for picking one from an element's label. */
  datasets?: readonly DatasetRef[];
}

type Draft = PageLike;

/** Links a component's elements carry, keyed by element address: `el:<id>`
 *  for element nodes, a scalar prop key for tokens. Legacy documents may
 *  still hold index-aligned arrays under array keys; migration rewrites
 *  those to `el:` keys on read. */
export type LinksProp = Record<string, (LinkTarget | null)[] | LinkTarget>;

export const EL_PREFIX = "el:";
export const elKey = (id: string): string => `${EL_PREFIX}${id}`;
export const isElKey = (key: string): boolean => key.startsWith(EL_PREFIX);

// ── Lookups ─────────────────────────────────────────────────────────────────

interface Loc {
  region: string;
  list: ComponentNode[];
  index: number;
}

export function locateCmp(doc: PageDocument, id: string | null | undefined): Loc | null {
  if (!id) return null;
  for (const [region, list] of Object.entries(doc.regions)) {
    const index = list.findIndex((c) => c.id === id);
    if (index >= 0) return { region, list, index };
  }
  return null;
}

function regionList(doc: PageDocument, regionId: string | null): ComponentNode[] {
  const id = regionId && regionId in doc.regions ? regionId : firstRegionId(doc.root);
  return (doc.regions[id] ??= []);
}

function insertAt(list: ComponentNode[], index: number | null, cmp: ComponentNode): void {
  const i = index == null ? list.length : Math.max(0, Math.min(index, list.length));
  cmp.pos = posAtIndex(list, i);
  list.splice(i, 0, cmp);
}

const asSeed = (seed: ComponentSeed | string): ComponentSeed => (typeof seed === "string" ? { type: seed } : seed);

function newComponent(seedIn: ComponentSeed | string, label?: string): ComponentNode {
  const seed = asSeed(seedIn);
  const meta = COMPONENTS[seed.type];
  const cmp: ComponentNode = {
    id: uid("c"),
    type: seed.type,
    label: label ?? seed.label ?? meta?.label ?? seed.type,
    pos: "",
  };
  if (meta) {
    cmp.shape = seed.shape ?? meta.defaultShape;
    if (seed.layout ?? meta.defaultLayout) cmp.layout = seed.layout ?? meta.defaultLayout;
    cmp.elements = defaultElementsFor(seed.type, seed.elements ?? []);
    // A default-seeded header titles the component, so it starts as the
    // label ("Filters", "Activity") rather than the generic "Header".
    if (!seed.elements?.some((s) => s.type === "header")) {
      const header = cmp.elements.find((e) => e.type === "header");
      if (header) header.label = cmp.label;
    }
  }
  const defaults = getDefaultProps(seed.type);
  if (Object.keys(defaults).length) cmp.props = JSON.parse(JSON.stringify(defaults));
  return cmp;
}

function ensureProps(cmp: ComponentNode): Record<string, unknown> {
  if (cmp.props && typeof cmp.props === "object") return cmp.props;
  const props: Record<string, unknown> = {};
  cmp.props = props;
  return props;
}

export function createEditableDefinition(seedLabel: string, existing: readonly CustomDef[]): CustomDef {
  const base = (seedLabel || "Editable component").trim() || "Editable component";
  const taken = new Set(existing.map((d) => (d.name || "").toLowerCase()));
  let name = base;
  let n = 2;
  while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
  return {
    id: uid("cdef"),
    name,
    desc: "Editable custom block",
    icon: "EDT",
    color: "#6aa0ff",
    rootLayout: "col",
    rootAlign: "start",
    rootGridCols: 2,
    rootGap: 8,
    rootPadding: 8,
    slots: [
      { id: uid("sl"), type: "heading", label: "Section title" },
      { id: uid("sl"), type: "text", label: "Helper text" },
      { id: uid("sl"), type: "input", label: "" },
      { id: uid("sl"), type: "button-row", label: "Cancel, Save" },
    ],
  };
}

// ── Layout tree ─────────────────────────────────────────────────────────────

export function splitRegionAction(draft: Draft, _ctx: ActionContext, regionId: string, side: SplitSide): ActionResult | void {
  const newId = splitRegion(draft.document, regionId, side);
  if (!newId) return;
  return { selectRegionId: newId, selectCmpId: null };
}

export function removeRegionAction(draft: Draft, _ctx: ActionContext, regionId: string): ActionResult | void {
  if (!removeRegion(draft.document, regionId)) return;
  return { selectRegionId: null, selectCmpId: null };
}

export function setRegionLabelAction(draft: Draft, _ctx: ActionContext, regionId: string, label: string): void {
  setRegionLabel(draft.document, regionId, label);
}

export function setRegionBgAction(draft: Draft, _ctx: ActionContext, regionId: string, bg: string): void {
  setRegionBg(draft.document, regionId, bg);
}

export type RegionLayout = "row" | "col" | "free";

/** One measured component box, captured when a region switches to free
 *  layout so everything stays exactly where it was rendered. */
export interface FreeStamp {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Change a region's layout. Switching TO free freezes each component at
 *  its measured place and size (the `stamps`); switching back to a stack
 *  drops the offsets (order takes over again) but keeps any sizes. One
 *  commit either way, so the whole switch is a single undo step. */
export function setRegionDirAction(draft: Draft, _ctx: ActionContext, regionId: string, dir: RegionLayout, stamps?: FreeStamp[]): void {
  if (!setRegionDir(draft.document, regionId, dir)) return;
  const list = draft.document.regions[regionId] ?? [];
  if (dir === "free") {
    for (const stamp of stamps ?? []) {
      const cmp = list.find((c) => c.id === stamp.id);
      if (!cmp) continue;
      const props = ensureProps(cmp);
      props.x = Math.max(0, Math.round(stamp.x));
      props.y = Math.max(0, Math.round(stamp.y));
      props.w = Math.max(CMP_MIN_W, Math.round(stamp.w));
      props.h = Math.max(CMP_MIN_H, Math.round(stamp.h));
      if (props.size === "fill") delete props.size;
    }
  } else {
    for (const cmp of list) {
      if (!cmp.props) continue;
      delete cmp.props.x;
      delete cmp.props.y;
      if (!Object.keys(cmp.props).length) delete cmp.props;
    }
  }
}

/** Free placement inside a region; one call per completed drag. `grow`
 *  carries fixed-node bumps for a region edge the move pushed past. `stamp`
 *  freezes a measured size onto axes that have none yet — moving a floating
 *  canvas that still covers its whole region must not leave its far edges
 *  pinned to the region's. */
export function setComponentPosition(
  draft: Draft,
  _ctx: ActionContext,
  id: string,
  x: number,
  y: number,
  grow: { id: string; size: Size }[] = [],
  stamp: { w: number; h: number } | null = null,
): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  const props = ensureProps(cmp);
  props.x = Math.max(0, Math.round(x));
  props.y = Math.max(0, Math.round(y));
  if (stamp) {
    if (props.w == null) props.w = Math.max(CMP_MIN_W, Math.round(stamp.w));
    if (props.h == null) props.h = Math.max(CMP_MIN_H, Math.round(stamp.h));
  }
  for (const change of grow) setNodeSize(draft.document, change.id, change.size);
  return { selectCmpId: id };
}

/** Float a component over its region (or drop it back into the flow) — the
 *  generic form of the canvas's "float" layout, so components can stack on
 *  top of each other in any region. Enabling freezes the measured box (the
 *  `stamp`) so the component lifts exactly where it sat; disabling drops the
 *  offsets (flow order takes over again) but keeps any sizes, mirroring the
 *  free-layout switch. A canvas floats through its own layout instead. */
export function setComponentFloat(
  draft: Draft,
  _ctx: ActionContext,
  id: string,
  floating: boolean,
  stamp: FreeStamp | null = null,
): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp || cmp.type === "canvas") return;
  if (floating) {
    const props = ensureProps(cmp);
    props.float = true;
    if (stamp) {
      props.x = Math.max(0, Math.round(stamp.x));
      props.y = Math.max(0, Math.round(stamp.y));
      if (cmpSize(cmp).w == null) props.w = Math.max(CMP_MIN_W, Math.round(stamp.w));
      if (cmpSize(cmp).h == null) props.h = Math.max(CMP_MIN_H, Math.round(stamp.h));
    }
    // A float owns its own box; region-fill would fight the stamped height.
    if (props.size === "fill") delete props.size;
  } else if (cmp.props) {
    delete cmp.props.float;
    delete cmp.props.x;
    delete cmp.props.y;
    if (!Object.keys(cmp.props).length) delete cmp.props;
  }
  return { selectCmpId: id };
}

/** Apply divider-drag or inspector size changes; one commit per gesture. */
export function resizeNodes(draft: Draft, _ctx: ActionContext, changes: { id: string; size: Size }[]): void {
  for (const change of changes) setNodeSize(draft.document, change.id, change.size);
}

/** Build a pattern template into fresh nodes + region lists + components. */
function instantiateTemplate(template: PatternTemplate, regions: Record<string, ComponentNode[]>): LayoutNode {
  if (template.children) {
    return {
      kind: "split",
      id: uid("s"),
      dir: template.dir ?? "col",
      size: template.size ?? { fr: 1 },
      children: template.children.map((c) => instantiateTemplate(c, regions)),
    };
  }
  const region = newRegion(template.size ?? { fr: 1 });
  if (template.label) region.label = template.label;
  const list = (template.components ?? []).map((seed) => newComponent(seed));
  reposition(list);
  regions[region.id] = list;
  return region;
}

export function applyPattern(draft: Draft, _ctx: ActionContext, patternId: string, regionId: string | null = null): ActionResult | void {
  const pattern = PATTERNS.find((p) => p.id === patternId);
  if (!pattern) return;
  const doc = draft.document;
  const built: Record<string, ComponentNode[]> = {};
  const node = instantiateTemplate(pattern.template, built);

  if (regionId == null || !(regionId in doc.regions)) {
    // Full apply: the pattern becomes the whole page.
    doc.root = node;
    doc.regions = built;
    numberRegions(doc.root);
    return { selectCmpId: null, selectRegionId: null, toast: `Applied pattern: ${pattern.name}` };
  }

  // Drop onto a region: the pattern replaces that region, and the region's
  // existing components move into the pattern's first region.
  const existing = doc.regions[regionId] ?? [];
  const target = draft.document;
  const found = findAndReplace(target, regionId, node);
  if (!found) return;
  Object.assign(doc.regions, built);
  const destId = firstRegionId(node);
  const dest = (doc.regions[destId] ??= []);
  for (const cmp of existing) {
    cmp.pos = posAfterLast(dest);
    dest.push(cmp);
  }
  delete doc.regions[regionId];
  numberRegions(doc.root);
  return { selectCmpId: null, selectRegionId: null, toast: `Inserted pattern: ${pattern.name}` };
}

function findAndReplace(doc: PageDocument, id: string, next: LayoutNode): boolean {
  if (doc.root.id === id) {
    doc.root = next;
    return true;
  }
  let done = false;
  const visit = (node: LayoutNode) => {
    if (node.kind !== "split" || done) return;
    const index = node.children.findIndex((c) => c.id === id);
    if (index >= 0) {
      next.size = node.children[index].size;
      node.children[index] = next;
      done = true;
      return;
    }
    node.children.forEach(visit);
  };
  visit(doc.root);
  return done;
}

// ── Components ──────────────────────────────────────────────────────────────

export function appendComponent(
  draft: Draft,
  ctx: ActionContext,
  seedIn: ComponentSeed | string,
  regionId: string | null = null,
  atIndex: number | null = null,
  customId: string | null = null,
  /** Drop point inside a free-layout region: the component lands there. */
  at: { x: number; y: number } | null = null,
): ActionResult | void {
  const seed = asSeed(seedIn);
  const def = seed.type === "custom" && customId ? ctx.customComponents.find((d) => d.id === customId) : null;
  const component = newComponent(seed, def ? def.name : undefined);
  if (seed.type === "custom" && customId) component.customId = customId;
  const result: ActionResult = { selectCmpId: component.id };
  if (seed.type === "editable-component") {
    const created = createEditableDefinition(component.label, ctx.customComponents);
    component.customId = created.id;
    component.label = created.name;
    result.newDef = created;
  }
  if (at) {
    const props = ensureProps(component);
    props.x = Math.max(0, Math.round(at.x));
    props.y = Math.max(0, Math.round(at.y));
  }
  insertAt(regionList(draft.document, regionId), atIndex, component);
  return result;
}

export function moveComponent(draft: Draft, _ctx: ActionContext, id: string, delta: -1 | 1): void {
  const loc = locateCmp(draft.document, id);
  if (!loc) return;
  const j = loc.index + delta;
  if (j < 0 || j >= loc.list.length) return;
  const [item] = loc.list.splice(loc.index, 1);
  // After removal the neighbours at j-1 / j bracket the destination.
  item.pos = posAtIndex(loc.list, j);
  loc.list.splice(j, 0, item);
}

export function removeComponent(draft: Draft, _ctx: ActionContext, id: string): ActionResult | void {
  const loc = locateCmp(draft.document, id);
  if (!loc) return;
  loc.list.splice(loc.index, 1);
  return { selectCmpId: null };
}

/** Drop `srcId` before/after `targetId` (possibly in another region). */
export function reorderById(draft: Draft, _ctx: ActionContext, srcId: string, targetId: string, before: boolean): void {
  const src = locateCmp(draft.document, srcId);
  if (!src) return;
  const [item] = src.list.splice(src.index, 1);
  const target = locateCmp(draft.document, targetId);
  if (!target) {
    item.pos = posAfterLast(src.list);
    src.list.push(item);
    return;
  }
  insertAt(target.list, before ? target.index : target.index + 1, item);
}

export function moveToRegion(
  draft: Draft,
  _ctx: ActionContext,
  srcId: string,
  regionId: string,
  at: { x: number; y: number } | null = null,
): void {
  const doc = draft.document;
  if (!(regionId in doc.regions)) return;
  const src = locateCmp(doc, srcId);
  if (!src || src.region === regionId) return;
  const [item] = src.list.splice(src.index, 1);
  // A canvas is region-local: leaving the region leaves the canvas too.
  if (item.props) delete item.props.inCanvas;
  if (at) {
    const props = ensureProps(item);
    props.x = Math.max(0, Math.round(at.x));
    props.y = Math.max(0, Math.round(at.y));
  }
  const list = doc.regions[regionId];
  item.pos = posAfterLast(list);
  list.push(item);
}

/** Starting width of a component placed in a canvas without one of its own. */
const CANVAS_CHILD_W = 360;

/** Put a component inside a canvas in its own region (FS-REQ-68), placed
 *  freely at `at` in the canvas's coordinates — or, with `canvasId` null,
 *  take it back out into the region's flow. A canvas never nests in another,
 *  and a float gives up floating: the canvas is now what it sits over. */
export function setComponentCanvas(
  draft: Draft,
  _ctx: ActionContext,
  id: string,
  canvasId: string | null,
  at: { x: number; y: number } | null = null,
): ActionResult | void {
  const loc = locateCmp(draft.document, id);
  if (!loc) return;
  const cmp = loc.list[loc.index];
  if (cmp.type === "canvas") return;
  const props = ensureProps(cmp);
  if (canvasId) {
    if (!loc.list.some((c) => c.id === canvasId && c.type === "canvas")) return;
    props.inCanvas = canvasId;
    // Absolutely placed, an unsized component would shrink to its content.
    if (cmpSize(cmp).w == null) props.w = CANVAS_CHILD_W;
    delete props.float;
    if (props.size === "fill") delete props.size;
    props.x = Math.max(0, Math.round(at?.x ?? 16));
    props.y = Math.max(0, Math.round(at?.y ?? 16));
  } else {
    delete props.inCanvas;
    delete props.x;
    delete props.y;
  }
  return { selectCmpId: id };
}

/** Change a component's type. This is a reset: the new type's default shape,
 *  layout, elements and props replace the old content (only the label and
 *  position survive). Changing SHAPE, by contrast, keeps everything. */
export function setComponentType(draft: Draft, ctx: ActionContext, id: string, type: string): ActionResult | void {
  const loc = locateCmp(draft.document, id);
  if (!loc) return;
  const cmp = loc.list[loc.index];
  const fresh = newComponent(type, cmp.label);
  cmp.type = type;
  cmp.shape = fresh.shape;
  cmp.layout = fresh.layout;
  cmp.elements = fresh.elements;
  if (fresh.shape === undefined) delete cmp.shape;
  if (fresh.layout === undefined) delete cmp.layout;
  if (fresh.elements === undefined) delete cmp.elements;
  const result: ActionResult = { selectCmpId: id };
  if (type === "editable-component" && !cmp.customId) {
    const created = createEditableDefinition(cmp.label, ctx.customComponents);
    cmp.customId = created.id;
    result.newDef = created;
  }
  if (type !== "editable-component" && type !== "custom") delete cmp.customId;
  if (fresh.props) cmp.props = fresh.props;
  else delete cmp.props;
  return result;
}

export function setComponentLabel(draft: Draft, _ctx: ActionContext, id: string, label: string): void {
  const loc = locateCmp(draft.document, id);
  if (loc) loc.list[loc.index].label = label;
}

/** Pick another variant of the same component. Elements and edited props are
 *  deliberately kept — trying shapes must never lose content. */
export function setComponentShape(draft: Draft, _ctx: ActionContext, id: string, shape: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp || !COMPONENTS[cmp.type]?.shapes.some((s) => s.id === shape)) return;
  cmp.shape = shape;
  return { selectCmpId: id };
}

export function setComponentLayout(draft: Draft, _ctx: ActionContext, id: string, layout: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp || !COMPONENTS[cmp.type]?.layouts.some((l) => l.id === layout)) return;
  cmp.layout = layout;
  // A canvas sizes through its Layout alone: Fill means the region's box, so
  // a box height left by the resize grips must go (float keeps it -- there it
  // is the overlay's geometry).
  if (cmp.type === "canvas" && layout === "fill") clearCanvasBox(cmp);
  return { selectCmpId: id };
}

/** Drops the grip-set box height from a canvas, so its Layout decides. */
function clearCanvasBox(cmp: ComponentNode): void {
  if (!cmp.props) return;
  delete cmp.props.h;
  if (!Object.keys(cmp.props).length) delete cmp.props;
}

const CMP_MIN_W = 40;
const CMP_MIN_H = 24;

/** Resize a component inside its region (edge/corner drag); one call per
 *  completed gesture. Omitted axes keep their value; null clears one back to
 *  natural sizing. `grow` carries the layout-node bumps for a fixed-px
 *  region the new size no longer fits — the region expands with the
 *  component in the same undo step instead of clipping it. */
export function setComponentSize(
  draft: Draft,
  _ctx: ActionContext,
  id: string,
  size: { w?: number | null; h?: number | null },
  grow: { id: string; size: Size }[] = [],
): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  const props = ensureProps(cmp);
  if (size.w !== undefined) {
    if (size.w == null) delete props.w;
    else props.w = Math.max(CMP_MIN_W, Math.round(size.w));
  }
  if (size.h !== undefined) {
    if (size.h == null) delete props.h;
    else {
      props.h = Math.max(CMP_MIN_H, Math.round(size.h));
      // A fixed height replaces "fill region" — the two cannot both hold.
      if (props.size === "fill") delete props.size;
      // A canvas's fill lives in its Layout: dragging its height makes it a
      // fixed-height canvas, so the Inspector says what the canvas does.
      if (cmp.type === "canvas" && cmp.layout === "fill") cmp.layout = "fixed";
    }
  }
  if (!Object.keys(props).length) delete cmp.props;
  for (const change of grow) setNodeSize(draft.document, change.id, change.size);
  return { selectCmpId: id };
}

/** A size set without the canvas's measured grow list (the Inspector's pixel
 *  fields): a fixed-px ancestor along `axis` would clip the component, so
 *  bump the nearest one below the new size — the region expands with the
 *  component here too. Flexible ancestors grow (or widen the device via
 *  fixedWidthDemand) on their own. */
function growFixedFor(doc: PageDocument, cmpId: string, axis: "row" | "col", px: number): void {
  const loc = locateCmp(doc, cmpId);
  const path = loc ? nodePath(doc.root, loc.region) : null;
  if (!path) return;
  for (let i = path.length - 1; i > 0; i--) {
    const parent = path[i - 1];
    if (parent.kind === "split" && parent.dir === axis && typeof path[i].size === "number") {
      if ((path[i].size as number) < px) path[i].size = px;
      return;
    }
  }
}

/** Inspector height mode: hug content, fill the region, or a fixed px. */
export function setComponentHeight(draft: Draft, _ctx: ActionContext, id: string, mode: "hug" | "fill" | number): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  const props = ensureProps(cmp);
  delete props.h;
  delete props.size;
  if (mode === "fill") props.size = "fill";
  else if (typeof mode === "number") {
    const h = Math.max(CMP_MIN_H, Math.round(mode));
    props.h = h;
    growFixedFor(draft.document, id, "col", h);
  }
  if (!Object.keys(props).length) delete cmp.props;
  return { selectCmpId: id };
}

/** Inspector width: a fixed px, or null to fit the region again. */
export function setComponentWidth(draft: Draft, _ctx: ActionContext, id: string, w: number | null): ActionResult | void {
  const result = setComponentSize(draft, _ctx, id, { w });
  if (w != null) growFixedFor(draft.document, id, "row", Math.max(CMP_MIN_W, Math.round(w)));
  return result;
}

// ── Elements ────────────────────────────────────────────────────────────────

function cmpById(draft: Draft, id: string): ComponentNode | null {
  const loc = locateCmp(draft.document, id);
  return loc ? loc.list[loc.index] : null;
}

const elementsOf = (cmp: ComponentNode): ElementNode[] => (cmp.elements ??= []);

export function findElement(cmp: ComponentNode, elementId: string): ElementNode | null {
  return cmp.elements?.find((e) => e.id === elementId) ?? null;
}

/** Add one element to a component, honouring the vocabulary and `max`.
 *  Canvas children get a cascading default position they can be moved from.
 *  `afterId` names a sibling to land straight after (the selected column or
 *  field), which wins over `atIndex`; an id not in the component is ignored. */
export function addElement(
  draft: Draft,
  ctx: ActionContext,
  cmpId: string,
  seedIn: ElementSeed | string,
  atIndex: number | null = null,
  afterId: string | null = null,
): ActionResult | void {
  const cmp = cmpById(draft, cmpId);
  if (!cmp) return;
  const seed = typeof seedIn === "string" ? { type: seedIn } : seedIn;
  const meta = elementMeta(cmp.type, seed.type);
  if (!meta) return;
  const list = elementsOf(cmp);
  if (meta.max != null && list.filter((e) => e.type === seed.type).length >= meta.max) {
    return { selectCmpId: cmpId, toast: `This component already has its ${meta.label.toLowerCase()}` };
  }
  const node = makeElement(cmp.type, seed)!;
  // A header re-added from the library titles the component again.
  if (node.type === "header" && !seed.label) node.label = cmp.label;
  autoBindDataset(cmp.type, node, ctx);
  if (cmp.type === "canvas") {
    const n = list.length;
    node.data = { x: String(16 + (n % 8) * 24), y: String(16 + (n % 8) * 24), ...node.data };
  }
  const sorted = byPos(list);
  const after = afterId ? sorted.findIndex((e) => e.id === afterId) : -1;
  const i =
    after >= 0 ? after + 1 : atIndex == null ? sorted.length : Math.max(0, Math.min(atIndex, sorted.length));
  node.pos = posAtIndex(sorted, i);
  list.push(node);
  return { selectElement: { cmpId, key: elKey(node.id), index: null } };
}

/** Bind an element to the dataset its label names (FS-REQ-44) — only while
 *  it can hold one and nothing has been chosen for it yet: no dataset, and
 *  the manual values that dataset would supersede still the type's own
 *  defaults. Typed options, sample values or an existing binding always win. */
export function autoBindDataset(cmpType: string, element: ElementNode, ctx: ActionContext): void {
  const field = elementMeta(cmpType, element.type)?.dataFields.find((f) => f.kind === "dataset");
  if (!field || !ctx.datasets?.length || element.data?.[field.key]) return;
  const manual = field.supersedes;
  const typed = manual ? element.data?.[manual] : undefined;
  if (typed && typed !== elementDefaultData(cmpType, element.type)[manual!]) return;
  const hit = suggestDataset(element.label, ctx.datasets);
  if (hit) (element.data ??= {})[field.key] = hit.id;
}

export function removeElement(draft: Draft, _ctx: ActionContext, cmpId: string, elementId: string): ActionResult | void {
  const cmp = cmpById(draft, cmpId);
  if (!cmp?.elements) return;
  const index = cmp.elements.findIndex((e) => e.id === elementId);
  if (index < 0) return;
  const [gone] = cmp.elements.splice(index, 1);
  dropLink(cmp, elKey(elementId));
  // A removed header leaves props.title = "" as a persisted tombstone, or
  // read-time migration would resurrect it from the label (migrateHeader).
  if (gone.type === "header") ensureProps(cmp).title = "";
  // A removed column takes its cells with it.
  if (gone.type === "column" && Array.isArray(cmp.props?.rows)) {
    for (const row of cmp.props.rows as Record<string, unknown>[]) {
      if (row && typeof row === "object") delete row[elementId];
    }
  }
  return { selectCmpId: cmpId };
}

/** Drop one element before/after a sibling (drag-and-drop reorder). */
export function reorderElement(
  draft: Draft,
  _ctx: ActionContext,
  cmpId: string,
  srcId: string,
  targetId: string,
  before: boolean,
): ActionResult | void {
  const cmp = cmpById(draft, cmpId);
  if (!cmp?.elements || srcId === targetId) return;
  const src = cmp.elements.find((e) => e.id === srcId);
  const rest = byPos(cmp.elements).filter((e) => e.id !== srcId);
  const ti = rest.findIndex((e) => e.id === targetId);
  if (!src || ti < 0) return;
  src.pos = posAtIndex(rest, before ? ti : ti + 1);
  // A horizontal nav bar renders in left/centre/right zones (pos order within
  // each), so landing beside a sibling also adopts its zone — one drag both
  // reorders and re-aligns.
  if (cmp.type === "navbar" && (cmp.layout ?? COMPONENTS.navbar.defaultLayout) === "horizontal") {
    const zone = navAlign(rest[ti]);
    if (navAlign(src) !== zone) (src.data ??= {}).align = zone;
  }
  return { selectElement: { cmpId, key: elKey(srcId), index: null } };
}

/** Step the element one place earlier/later, or jump it to either end of its
 *  component's order. Canvas children paint in pos order, so on a canvas
 *  "front" (last) overlays every sibling and "back" (first) sits under them. */
export function moveElement(
  draft: Draft,
  _ctx: ActionContext,
  cmpId: string,
  elementId: string,
  delta: -1 | 1 | "front" | "back",
): void {
  const cmp = cmpById(draft, cmpId);
  if (!cmp?.elements) return;
  const sorted = byPos(cmp.elements);
  const index = sorted.findIndex((e) => e.id === elementId);
  if (index < 0) return;
  const j = delta === "front" ? sorted.length - 1 : delta === "back" ? 0 : index + delta;
  // Already at the destination: don't churn pos (a fresh pos would still
  // diff into an op and pollute undo history).
  if (j === index || j < 0 || j >= sorted.length) return;
  const el = cmp.elements.find((e) => e.id === elementId)!;
  const rest = sorted.filter((e) => e.id !== elementId);
  el.pos = posAtIndex(rest, j);
}

export function setElementData(draft: Draft, _ctx: ActionContext, cmpId: string, elementId: string, key: string, value: string): ActionResult | void {
  const cmp = cmpById(draft, cmpId);
  const element = cmp ? findElement(cmp, elementId) : null;
  if (!cmp || !element) return;
  const trimmed = (value || "").trim();
  const data = (element.data ??= {});
  if (trimmed) data[key] = trimmed;
  else delete data[key];
  if (!Object.keys(data).length) delete element.data;
  return { selectElement: { cmpId, key: elKey(elementId), index: null } };
}

/** Data every element type understands: free placement, size, styling and
 *  nav-bar zone. These survive a type change; everything else must be a
 *  data field (or flag) of the new type. */
const PORTABLE_DATA_KEYS = new Set(["x", "y", "w", "h", "fontSize", "bg", "fg", "font", "caps", "align", "span"]);

/** The element types `elementId` could become in its component: the host's
 *  whole vocabulary minus its own type and any type already at its `max`. */
export function elementTypeOptions(cmp: ComponentNode, elementId: string): { type: string; label: string; full: boolean }[] {
  const meta = COMPONENTS[cmp.type];
  const self = findElement(cmp, elementId);
  if (!meta || !self) return [];
  return meta.elements.map((m) => ({
    type: m.type,
    label: m.label,
    full:
      m.type !== self.type &&
      m.max != null &&
      (cmp.elements ?? []).filter((e) => e.type === m.type && e.id !== elementId).length >= m.max,
  }));
}

/** Turn an element into another type of its host's vocabulary — a dropdown
 *  into a text input, a label into a heading. It stays the same element: id,
 *  position, link and annotations are kept, so is the label unless it was
 *  still the old type's default. Data carries over where the new type has a
 *  field of that name (a select value only when it is one of the new
 *  options), placement and styling always; the new type's defaults fill the
 *  gaps. */
export function setElementType(draft: Draft, ctx: ActionContext, cmpId: string, elementId: string, type: string): ActionResult | void {
  const cmp = cmpById(draft, cmpId);
  const element = cmp ? findElement(cmp, elementId) : null;
  if (!cmp || !element || element.type === type) return;
  const from = elementMeta(cmp.type, element.type);
  const to = elementMeta(cmp.type, type);
  if (!to) return;
  if (to.max != null && (cmp.elements ?? []).filter((e) => e.type === type).length >= to.max) {
    return { selectElement: { cmpId, key: elKey(elementId), index: null }, toast: `This component already has its ${to.label.toLowerCase()}` };
  }
  const old = element.data ?? {};
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(old)) {
    const field = to.dataFields.find((f) => f.key === key);
    const keep =
      PORTABLE_DATA_KEYS.has(key) ||
      (key === "variant" && to.variantable) ||
      (key === "fill" && to.fillable) ||
      (!!field && (field.kind !== "select" || (field.options ?? []).includes(value)));
    if (keep) data[key] = value;
  }
  // A shown value survives the change (FS-REQ-55): a picked option becomes a
  // read-only field's value and back again; with nothing picked, the first of
  // its options or custom values stands in. A dataset binding is already kept
  // by the field filter above when the new type declares one.
  const firstOf = (list?: string) => list?.split(",").map((v) => v.trim()).find(Boolean);
  const picked = old.selected ?? old.value;
  if (!data.dataset) {
    const shown = picked ?? firstOf(old.options) ?? firstOf(old.samples);
    if (shown && to.dataFields.some((f) => f.key === "value") && !data.value) data.value = shown;
    // A pick moves between pickers, never into a date picker's ISO slot.
    else if (picked && to.type !== "date-picker" && to.type !== "date-time" && to.dataFields.some((f) => f.key === "selected") && !data.selected) data.selected = picked;
  }
  // A carried dataset stands in for the sample its field supersedes.
  const superseded = data.dataset ? to.dataFields.find((f) => f.kind === "dataset")?.supersedes : undefined;
  for (const [key, value] of Object.entries(elementDefaultData(cmp.type, type))) if (key !== superseded) data[key] ??= value;
  // A multi-select becoming a single-select keeps its first pick only.
  if (isMultiPick(element.type) && !isMultiPick(type) && data.selected) {
    const firstPick = data.selected.split(",")[0].trim();
    if (firstPick) data.selected = firstPick;
    else delete data.selected;
  }
  if (!element.label || element.label === from?.defaultLabel) element.label = to.defaultLabel;
  if (from?.type === "header") ensureProps(cmp).title = ""; // same tombstone as removeElement
  if (from?.type === "column" && Array.isArray(cmp.props?.rows)) {
    for (const row of cmp.props.rows as Record<string, unknown>[]) {
      if (row && typeof row === "object") delete row[elementId];
    }
  }
  element.type = type;
  if (Object.keys(data).length) element.data = data;
  else delete element.data;
  autoBindDataset(cmp.type, element, ctx);
  return { selectElement: { cmpId, key: elKey(elementId), index: null } };
}

/** Free placement inside a canvas; one call per completed drag. */
export function setElementPosition(draft: Draft, _ctx: ActionContext, cmpId: string, elementId: string, x: number, y: number): void {
  const cmp = cmpById(draft, cmpId);
  const element = cmp ? findElement(cmp, elementId) : null;
  if (!element) return;
  const data = (element.data ??= {});
  data.x = String(Math.max(0, Math.round(x)));
  data.y = String(Math.max(0, Math.round(y)));
}

/** Free sizing inside a canvas (corner drag); one call per completed drag. */
export function setElementSize(draft: Draft, _ctx: ActionContext, cmpId: string, elementId: string, w: number, h: number): void {
  const cmp = cmpById(draft, cmpId);
  const element = cmp ? findElement(cmp, elementId) : null;
  if (!element) return;
  const data = (element.data ??= {});
  // 0 × 0 clears the size: the element fits its content again.
  if (w <= 0 && h <= 0) {
    delete data.w;
    delete data.h;
    return;
  }
  data.w = String(Math.max(40, Math.round(w)));
  data.h = String(Math.max(24, Math.round(h)));
}

// ── List rows ───────────────────────────────────────────────────────────────
// Sample records are component-level representative data: an array of sparse
// objects keyed by column element id. Absent cells render kind-derived
// samples (see Schematic).

type RowRecord = Record<string, string>;

function rowsOf(cmp: ComponentNode): RowRecord[] {
  const props = ensureProps(cmp);
  if (!Array.isArray(props.rows)) props.rows = [];
  return props.rows as RowRecord[];
}

export function addListRow(draft: Draft, _ctx: ActionContext, id: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  rowsOf(cmp).push({});
  return { selectCmpId: id };
}

/** Delete one sample record (FS-REQ-87). A list that never had its rows
 *  written renders the type's default records, so those are materialised
 *  first — deleting the second of three leaves two, not none. Cells without
 *  a value of their own show samples picked by row position, so the rows
 *  after the deleted one would each take the next row's samples (deleting
 *  the first row would look like deleting the last); `shown` — what each row
 *  displays now — is frozen into those rows first. Rows before it keep
 *  their positions and stay live. */
export function removeListRow(
  draft: Draft,
  _ctx: ActionContext,
  id: string,
  rowIndex: number,
  shown: readonly Record<string, string>[] = [],
): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp || rowIndex < 0) return;
  const props = ensureProps(cmp);
  if (!Array.isArray(props.rows)) {
    const defaults = getDefaultProps(cmp.type).rows;
    props.rows = Array.isArray(defaults) ? defaults.map((r) => ({ ...(r as RowRecord) })) : [];
  }
  const rows = props.rows as RowRecord[];
  if (rowIndex >= rows.length) return;
  for (let i = rowIndex + 1; i < rows.length; i++) rows[i] = { ...shown[i], ...rows[i] };
  rows.splice(rowIndex, 1);
  return { selectCmpId: id };
}

export function setListCell(draft: Draft, _ctx: ActionContext, id: string, rowIndex: number, columnId: string, text: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp || rowIndex < 0) return;
  const rows = rowsOf(cmp);
  while (rows.length <= rowIndex) rows.push({});
  const value = (text || "").trim();
  if (value) rows[rowIndex][columnId] = value;
  else delete rows[rowIndex][columnId];
  return { selectCmpId: id };
}

// ── Element text and links ──────────────────────────────────────────────────

function walkPath(src: unknown, parts: string[]): unknown {
  let node: unknown = src;
  for (const p of parts) {
    if (node == null || typeof node !== "object") return undefined;
    node = (node as Record<string | number, unknown>)[/^\d+$/.test(p) ? Number(p) : p];
  }
  return node;
}

/** The element's current text: an element node's label, or a scalar prop
 *  falling back to the type's defaults. */
export function elementValue(cmp: ComponentNode, key: string, index: number | null): string {
  if (isElKey(key)) return findElement(cmp, key.slice(EL_PREFIX.length))?.label ?? "";
  const parts = key.split(".").filter(Boolean);
  let v = walkPath(cmp.props, parts);
  if (v === undefined) v = walkPath(getDefaultProps(cmp.type), parts);
  if (index != null) v = Array.isArray(v) ? v[index] : undefined;
  return v == null ? "" : String(v);
}

/** What a component is called on the canvas: the text of its header element
 *  when it has one, else its own label. */
export function componentTitle(cmp: ComponentNode): string {
  const header = cmp.elements?.find((e) => e.type === "header");
  return (header?.label || cmp.label || "").trim();
}

/** The name the first region of a page takes when the page was created by
 *  linking an element to it, so a region reads as the route that reaches it
 *  rather than another anonymous "Nav".
 *
 *  A nav bar is the page's own chrome, so its items name the content they
 *  reveal: "Dashboard > Content". Every other component names the region
 *  after itself and the element that carries the link: a list called Users
 *  with an Edit action gives "Users > Edit".
 *
 *  Either half is dropped when it is blank, and a page linked from nothing
 *  nameable falls back to the plain default. */
export function linkedRegionLabel(cmp: ComponentNode | null, elementText: string): string {
  const element = (elementText || "").trim();
  const owner = cmp?.type === "navbar" ? DEFAULT_REGION_LABEL : cmp ? componentTitle(cmp) : "";
  const parts = cmp?.type === "navbar" ? [element, owner] : [owner, element];
  return parts.filter(Boolean).join(" > ") || DEFAULT_REGION_LABEL;
}

/** Carry an element's rename through to the region a linked page was named
 *  after — a nav item starts life as "Item", so its page's region would keep
 *  "Item > Content" for ever otherwise. Only a region still holding the old
 *  auto-name moves; one the user renamed by hand keeps what they typed. */
export function relabelLinkedRegion(
  doc: PageDocument,
  cmp: ComponentNode | null,
  before: string,
  after: string,
): boolean {
  const was = linkedRegionLabel(cmp, before);
  const now = linkedRegionLabel(cmp, after);
  if (!before.trim() || was === now) return false;
  let moved = false;
  walkNodes(doc.root, (n) => {
    if (!moved && n.kind === "region" && n.label === was) {
      n.label = now;
      moved = true;
    }
  });
  return moved;
}

export function elementLink(cmp: ComponentNode, key: string, index: number | null): LinkTarget | null {
  const links = cmp.props?.links as LinksProp | undefined;
  const entry = links?.[key];
  if (entry == null) return null;
  if (index == null) return Array.isArray(entry) ? null : entry;
  return Array.isArray(entry) ? (entry[index] ?? null) : null;
}

function dropLink(cmp: ComponentNode, key: string): void {
  const links = cmp.props?.links as LinksProp | undefined;
  if (!links || !(key in links)) return;
  delete links[key];
  if (!Object.keys(links).length) delete cmp.props!.links;
}

/** Set an element's text. An empty commit keeps the element and just blanks
 *  its text (FS-REQ-85): a button with no label is still a button, so it
 *  renders as its box with nothing in it. Removing an element is always an
 *  explicit action (Delete, × or "Remove element"). Scalars take the value
 *  as-is. */
export function setElementText(draft: Draft, ctx: ActionContext, id: string, key: string, index: number | null, text: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  const value = (text || "").trim();
  if (isElKey(key)) {
    const elementId = key.slice(EL_PREFIX.length);
    const element = findElement(cmp, elementId);
    if (!element) return;
    element.label = value;
    autoBindDataset(cmp.type, element, ctx);
    // Keep the element selected — a rename (or blank) is not a deselection.
    return { selectElement: { cmpId: id, key, index: null } };
  }
  if (index != null) return; // array tokens are gone; legacy docs migrate on read
  ensureProps(cmp)[key] = value;
  return { selectCmpId: id };
}

export function setElementLink(draft: Draft, _ctx: ActionContext, id: string, key: string, index: number | null, target: LinkTarget | null): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  const props = ensureProps(cmp);
  const links = ((props.links as LinksProp | undefined) ?? (props.links = {})) as LinksProp;
  if (index == null) {
    if (target) links[key] = target;
    else delete links[key];
  } else {
    let entry = links[key];
    if (!Array.isArray(entry)) entry = links[key] = [];
    while (entry.length <= index) entry.push(null);
    entry[index] = target;
    if (!target) {
      while (entry.length && entry[entry.length - 1] == null) entry.pop();
      if (!entry.length) delete links[key];
    }
  }
  if (!Object.keys(links).length) delete props.links;
  // Stay on the element: the link control lives in ITS inspector, so pulling
  // the panel up to the parent component would close the control just used.
  // Where the link leads is the caller's business (the studio opens it).
  return { selectElement: { cmpId: id, key, index } };
}

export function setPropValue(draft: Draft, _ctx: ActionContext, id: string, key: string, text: string): ActionResult | void {
  const cmp = cmpById(draft, id);
  if (!cmp) return;
  ensureProps(cmp)[key] = (text || "").trim();
  return { selectCmpId: id };
}

export const TYPE_OPTIONS = [...Object.keys(COMPONENTS), "editable-component"];

export { posBetween };
