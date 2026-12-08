// Per-component rendering for the canvas. A component is drawn as the UI it
// stands for — a real nav bar, table, form or calendar — so a frame reads as
// a screen rather than a labelled schematic.
//
// A component renders its `elements` (typed children, pos order) branched by
// its `shape` and `layout`. Every string on screen is an EditableToken backed
// by an element label, element data or a scalar prop, so nothing is baked
// into the renderer: double-click to edit; committing an empty label keeps
// the element and draws it with no text (FS-REQ-85). With no `edit` handlers
// everything is read-only.
import { CSSProperties, Fragment, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Dataset } from "../../project/datasets/datasetsApi";
import { COLUMN_BUTTON_LABEL, ELEMENT_GROUP_OF, EL_FILL_OPTIONS, EL_VARIANT_OPTIONS, borderShown, elementMeta, fontStack, formColumns, formRows, imageList, isFilterType, rotationOf, wizardSteps, WizardStep, isInputType, isMultiPick, listAlign, NavAlign, navAlign } from "../catalog";
import { CustomDef, elKey } from "../model/actions";
import { navDescendants, navLevel, navSubItems } from "../model/navOrder";
import { byPos } from "../model/positions";
import { getDefaultProps } from "../model/regions";
import { autoBadgeTone, badgeTone } from "../model/badgeColours";
import { ComponentNode, ElementNode, LinkTarget } from "../model/types";
import { CustomSchematic } from "./CustomSchematic";
import { navIconGlyph } from "./icons";
import { EditableToken } from "./InlineEdit";
import { ElementSel, sameElement } from "./selection";

export interface SchematicEdit {
  setPropValue(key: string, text: string): void;
  /** Rename an element; an empty commit keeps it, with no text. */
  setElementLabel(id: string, text: string): void;
  setElementData(id: string, key: string, value: string): void;
  /** Add an element; `afterId` places it straight after that element (a
   *  wizard adds a field at the end of the step on screen). */
  addElement(type: string, afterId?: string | null): void;
  removeElement(id: string): void;
  addRow(): void;
  /** Delete one sample record (FS-REQ-87). */
  /** `shown` is what every row displays now, per column id — the rows after
   *  the deleted one are frozen to it, so they keep their values. */
  removeRow(row: number, shown: Record<string, string>[]): void;
  setListCell(row: number, columnId: string, text: string): void;
  /** Canvas free placement; one call per completed drag. A multi-selection
   *  drag moves several elements, so this takes them as one batch — one
   *  history step, one undo. */
  moveElementsTo(moves: readonly { id: string; x: number; y: number }[], props?: Record<string, string>): void;
  /** Canvas free sizing (corner drag); one call per completed drag. */
  resizeElementTo(id: string, w: number, h: number): void;
  /** Drag-and-drop reorder within this component. */
  reorderElement(srcId: string, targetId: string, before: boolean): void;
}

/** Canvas-supplied element behaviour: selection, link lookup and follow.
 *  Scoped to one component (the ElementSels never carry another cmpId). */
export interface SchematicChrome {
  selected: ElementSel | null;
  editing: ElementSel | null;
  linkOf(key: string, index: number | null): LinkTarget | null;
  /** The open page and its ancestor shells; a nav item linking to one of
   *  these renders as the current tab. */
  activePageIds?: readonly string[];
  /** Element ids carrying notes / open tasks: the tokens and boxes of these
   *  draw a small marker dot. Absent (the preview) draws none. */
  noteEls?: ReadonlySet<string>;
  taskEls?: ReadonlySet<string>;
  /** The annotation target hovered in the panel: that element's dot and box
   *  are emphasised so the row and its marker read as one thing. */
  hotEl?: { id: string; kind: "note" | "task" | "both" } | null;
  /** Hover reporting the other way: a marked element under the pointer. The
   *  marker dot is far too small to be a hover target of its own, so the
   *  WHOLE element is the hover surface. */
  onMarkHover?: (mark: { id: string; kind: "note" | "task" | "both" } | null) => void;
  /** Preview mode: linked elements follow on a single click, the way the
   *  real system would, instead of the editor's double click. */
  followOnClick?: boolean;
  onSelectElement?: (key: string, index: number | null) => void;
  onFollow(target: LinkTarget): void;
  onEditEnd?: () => void;
  /** Where the add cluster is drawn: a layer on the canvas mat just below
   *  the selected component's bottom-right corner (FS-REQ-77). Null while
   *  the component isn't selected, so the cluster is absent. */
  addHost?: HTMLElement | null;
}

interface Props {
  cmp: ComponentNode;
  defs: readonly CustomDef[];
  /** Bindable datasets (platform defaults + the project's own): an element
   *  whose `data.dataset` names one renders that list instead of its manual
   *  samples/options. An unknown id falls back to the manual values. */
  datasets?: readonly Dataset[];
  edit?: SchematicEdit;
  chrome?: SchematicChrome;
}

/** Every inline-editable token carries `ui-edit`; the canvas uses this to keep
 *  drags and structural double-clicks away from editable text. */
export const EDIT_TOKEN_SELECTOR = ".ui-edit, .inline-edit-input";

/** null/undefined = "still the sample"; "" = the user blanked it. */
type Val = string | null | undefined;

const isStatus = (v: string) => /^(active|inactive|pending|invited|disabled|enabled|archived)$/i.test(v.trim());
const statusTone = autoBadgeTone;

/** Per-kind sample pools for representative data the user hasn't filled in. */
const SAMPLES: Record<string, string[]> = {
  text: ["Sample value", "Another value", "Third value", "Fourth value"],
  person: ["Ada Lovelace", "Linus Torvalds", "Grace Hopper", "Margaret Hamilton"],
  email: ["ada@acme.io", "linus@acme.io", "grace@acme.io", "margaret@acme.io"],
  status: ["Active", "Active", "Inactive", "Pending"],
  date: ["4 Mar 2025", "12 Jan 2024", "22 Aug 2023", "9 Feb 2026"],
  time: ["2 min ago", "1 hr ago", "Yesterday", "Last week"],
  number: ["42", "318", "1,204", "87"],
  currency: ["£84.30", "£1,240", "£310", "£12.99"],
  percentage: ["4.2%", "61%", "12.8%", "97%"],
  phone: ["+44 20 7946 0000", "+44 161 496 0000", "+44 131 496 0000"],
  tags: ["Design · Beta", "Ops", "Sales · EU", "Research"],
  boolean: ["Yes", "No", "Yes", "No"],
  url: ["acme.io/overview", "acme.io/pricing", "acme.io/docs"],
  image: ["—", "—", "—"],
  actions: ["", "", ""],
};
const sampleFor = (kind: string | undefined, i: number): string => {
  const pool = SAMPLES[kind ?? "text"] ?? SAMPLES.text;
  return pool[i % pool.length];
};
const CHART_VALUES = [42, 58, 35, 71, 49, 66, 83, 57, 72, 90, 63, 78];
const INITIALS = ["AL", "GH", "LT", "MH", "KJ"];
// Chart series read as structure, not palette: a graphite ramp, matching the
// canvas's own monochrome document language (see the wireframe palette note in
// studio.css). Ordered light-to-dark-blind: adjacent steps stay distinguishable
// side by side in a pie, and the ramp still separates when printed greyscale.
const PIE_COLOURS = ["#3D4650", "#7A8593", "#5B6673", "#99A3AE", "#2C333B", "#B4BCC5", "#C9CFD6"];

/** Sample and option lists are authored as comma-separated text, which is what
 *  the catalogue seeds and the Inspector write. An imported bundle may carry
 *  them as a JSON array instead — the format guide never said which, and
 *  `data` values are only typed as strings by convention, so nothing rejects
 *  one. Accept both: an array is already the list. A value containing a comma
 *  survives only in the array form, so arrays are read as-is, never re-joined. */
const splitList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map((s) => String(s).trim()).filter(Boolean)
    : String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** Scalars (a free-placed element's x/y/w/h, a chart value) are stored as
 *  text too, and are no more trustworthy than the lists above — same reason,
 *  so same tolerance. Anything unreadable falls back. */
const numberOf = (v: unknown, fallback: number) => {
  const n = parseFloat(String(v ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : fallback;
};

// ── List grips (column width, image size, free cards) ──────────────────────
const MIN_COL_W = 32;
const MAX_COL_W = 1200;
const MIN_IMG = 16;
const MAX_IMG = 600;
const DEFAULT_IMG = 40;

/** An image column's picture size, stored as "WxH" (`data.imageSize`);
 *  unset or unreadable keeps the 40px square. */
export function parseImageSize(v: unknown): { w: number; h: number } {
  const hit = /^\s*(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*$/i.exec(String(v ?? ""));
  const clamp = (n: number) => Math.max(MIN_IMG, Math.min(MAX_IMG, Math.round(n)));
  return hit ? { w: clamp(Number(hit[1])), h: clamp(Number(hit[2])) } : { w: DEFAULT_IMG, h: DEFAULT_IMG };
}

/** Where a free card's field sits before it has been dragged: the i-th field
 *  in reading order, stacked down the card's left edge (FS-REQ-69). */
export const FREE_CARD_PAD = 14;
export const FREE_CARD_STEP = 30;
export const freeCardSpot = (i: number): { x: number; y: number } => ({ x: FREE_CARD_PAD, y: 12 + i * FREE_CARD_STEP });

/** Screen pixels per layout pixel for a box: a fitted stage renders the
 *  device scaled, so a drag's screen distance must be divided by this. */
function scaleOf(node: Element | null): number {
  const h = node as HTMLElement | null;
  if (!h || !h.offsetWidth) return 1;
  const s = h.getBoundingClientRect().width / h.offsetWidth;
  return s > 0 && Number.isFinite(s) ? s : 1;
}

// ── Dates (the date picker) ────────────────────────────────────────────────
// A picked date is stored as yyyy-mm-dd and shown the British way
// ("4 Mar 2026"). Anything else typed into the Inspector shows as typed.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const isoDate = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const parseIsoDate = (v: string | null | undefined): { y: number; m: number; d: number } | null => {
  const hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec((v ?? "").trim());
  if (!hit) return null;
  const y = Number(hit[1]), m = Number(hit[2]) - 1, d = Number(hit[3]);
  return m >= 0 && m < 12 && d >= 1 && d <= new Date(y, m + 1, 0).getDate() ? { y, m, d } : null;
};
const formatDate = (v: string): string => {
  const p = parseIsoDate(v);
  return p ? `${p.d} ${MONTHS[p.m]} ${p.y}` : v;
};

const Chevron = () => <span className="ui-chevron" aria-hidden />;
const CalendarIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="3" width="12" height="11" rx="1.5" />
    <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" strokeLinecap="round" />
  </svg>
);
const SearchIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5 14 14" />
  </svg>
);
const ImageIcon = () => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="3" width="12" height="10" rx="1" />
    <circle cx="5.5" cy="6.5" r="1" />
    <path d="M2 11l3.5-3 3 2.5L11 8l3 3" />
  </svg>
);
const CheckIcon = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M3 8.5 6.5 12 13 4.5" />
  </svg>
);

/** The built-in brand marks (names exported as LOGO_ICONS in the catalogue). */
const logoSvg = (children: ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);
const BRAND_MARKS: Record<string, ReactNode> = {
  bolt: logoSvg(<path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8l1-5.5Z" />),
  spark: logoSvg(<path d="M8 1.5v13M1.5 8h13M3.5 3.5l9 9M12.5 3.5l-9 9" />),
  leaf: logoSvg(<path d="M13 3C6 3 3 6.5 3 13c6.5 0 10-3 10-10ZM3 13C6 9.5 9 7.5 13 3" />),
  cube: logoSvg(<path d="M8 1.5 14 5v6l-6 3.5L2 11V5l6-3.5ZM2 5l6 3.5L14 5M8 8.5v6" />),
  ring: logoSvg(<circle cx="8" cy="8" r="5.5" />),
  wave: logoSvg(<path d="M1.5 10c2-4 4-4 6 0s4 4 6 0" />),
  peak: logoSvg(<path d="M1.5 13 6 4.5 9 10l2-3.5 3.5 6.5H1.5Z" />),
  heart: logoSvg(<path d="M8 13.5C4 10.5 2 8.5 2 6a3 3 0 0 1 6-.5A3 3 0 0 1 14 6c0 2.5-2 4.5-6 7.5Z" />),
};

export function Schematic({ cmp, defs, datasets = [], edit, chrome }: Props) {
  const d = getDefaultProps(cmp.type);
  const els = byPos(cmp.elements ?? []);
  const byType = (...types: string[]) => els.filter((e) => types.includes(e.type));
  const first = (type: string): ElementNode | undefined => els.find((e) => e.type === type);
  const shape = cmp.shape ?? "";
  const layout = cmp.layout ?? "";
  const title = cmp.label || cmp.type;
  // The header element titles the component (list/form/graph/calendar).
  // "inline" renders it inside the component's chrome row; "above" pulls it
  // onto its own line over the component (see the wrap around the switch).
  const headerEl = first("header");
  const headerInline = headerEl && headerEl.data?.placement !== "above" ? headerEl : null;
  /** Element hovered as the target of a same-component reorder drag. */
  const [dropEl, setDropEl] = useState<string | null>(null);
  /** Live x/y override while a canvas child drag is in flight. */
  const [dragPos, setDragPos] = useState<Record<string, { x: number; y: number }>>({});
  /** Canvas multi-selection (Ctrl/⌘+click): element ids that drag as one
   *  group. Empty for a plain single selection; when populated it always
   *  contains the element `chrome.selected` points at, so the sync effect
   *  below clears it the moment selection moves elsewhere. */
  const [multi, setMulti] = useState<readonly string[]>([]);
  /** Swallows the click a completed canvas drag ends with, so releasing a
   *  drag never reselects or toggles the group. */
  const suppressClick = useRef(false);
  /** Live w/h override while a canvas child corner-resize is in flight. */
  const [dragSize, setDragSize] = useState<Record<string, { w: number; h: number }>>({});
  /** The wizard step last clicked (see renderWizard). */
  const [wizStep, setWizStep] = useState(0);
  /** Live angle override while a canvas child's rotate handle is dragged. */
  const [dragRot, setDragRot] = useState<Record<string, number>>({});
  /** Live height override while the canvas resize handle is being dragged. */
  const [liveHeight, setLiveHeight] = useState<number | null>(null);
  /** Shrink-to-fit factor for a canvas whose children reach past its right
   *  edge (a narrow device): the drawing layer scales down as one picture,
   *  so free-positioned px coordinates keep their arrangement. Never above 1. */
  const canvasBox = useRef<HTMLDivElement>(null);
  const canvasLayer = useRef<HTMLDivElement>(null);
  const [canvasFit, setCanvasFit] = useState(1);
  // Held while a child is dragged or resized: refitting mid-gesture would
  // move the canvas under the pointer.
  const canvasGesture = Object.keys(dragPos).length > 0 || Object.keys(dragSize).length > 0;
  /** Live list overrides while a grip is dragged: a column's width, an image
   *  column's picture size, a free card's height. */
  const [liveColW, setLiveColW] = useState<Record<string, number>>({});
  const [liveImg, setLiveImg] = useState<Record<string, { w: number; h: number }>>({});
  const [liveCardH, setLiveCardH] = useState<number | null>(null);
  /** Dropdown whose option menu is expanded (chevron click), like a real
   *  select. One per component; closes on outside pointerdown. */
  const [openSelect, setOpenSelect] = useState<string | null>(null);
  /** Side-rail parents the user expanded or collapsed (FS-REQ-64); unset
   *  ones follow the default — open while editing, else open on the active
   *  group only. View state, never persisted. */
  const [railOpen, setRailOpen] = useState<Record<string, boolean>>({});
  /** Ephemeral picks made by viewers (no edit handlers): the menu still works
   *  and the face updates, it just isn't persisted. */
  const [chosen, setChosen] = useState<Record<string, string>>({});
  /** The month an open date picker's calendar is showing (browsing months
   *  is view state, never persisted). */
  const [calView, setCalView] = useState<{ y: number; m: number } | null>(null);
  /** What is typed in an open searchable filter's menu (view state). */
  const [menuQuery, setMenuQuery] = useState("");
  useEffect(() => setMenuQuery(""), [openSelect]);

  /** The row whose delete control is showing (FS-REQ-87), and where its
   *  middle sits relative to the add-cluster anchor. The control is drawn on
   *  the mat to the right of the list, not inside it, so it reads as editor
   *  chrome rather than part of the wireframe — and no scroll box clips it. */
  const [rowHover, setRowHover] = useState<{ ri: number; top: number; noun: string } | null>(null);
  const rowHoverEl = useRef<HTMLElement | null>(null);
  const shownRows = useRef<() => Record<string, string>[]>(() => []);
  const rowHideTimer = useRef<number | undefined>(undefined);
  const addHost = edit ? chrome?.addHost ?? null : null;
  useEffect(() => {
    const clearHot = () => {
      rowHoverEl.current?.removeAttribute("data-row-del-hot");
      rowHoverEl.current = null;
    };
    if (!addHost || cmp.type !== "list") {
      clearHot();
      setRowHover(null);
      return;
    }
    const node = document.querySelector<HTMLElement>(`[data-cmp-id="${CSS.escape(cmp.id)}"]`);
    if (!node) return;
    const hideSoon = () => {
      window.clearTimeout(rowHideTimer.current);
      rowHideTimer.current = window.setTimeout(() => {
        clearHot();
        setRowHover(null);
      }, 300);
    };
    const over = (e: PointerEvent) => {
      // The row is whichever ancestor carries the probe rowDel() leaves in it,
      // so tables, cards, rows and feeds all resolve the same way.
      for (let n = e.target as HTMLElement | null; n && n !== node; n = n.parentElement) {
        const probe = n.querySelector<HTMLElement>(":scope > .ui-row-probe, :scope > td > .ui-row-probe");
        if (!probe) continue;
        window.clearTimeout(rowHideTimer.current);
        const r = n.getBoundingClientRect();
        const a = addHost.getBoundingClientRect();
        rowHoverEl.current = n;
        if (rowHoverEl.current !== n) rowHoverEl.current?.removeAttribute("data-row-del-hot");
        setRowHover({ ri: Number(probe.dataset.ri), top: r.top + r.height / 2 - a.top, noun: probe.dataset.noun ?? "row" });
        return;
      }
      hideSoon();
    };
    node.addEventListener("pointerover", over);
    node.addEventListener("pointerleave", hideSoon);
    return () => {
      node.removeEventListener("pointerover", over);
      node.removeEventListener("pointerleave", hideSoon);
      window.clearTimeout(rowHideTimer.current);
      clearHot();
    };
  }, [addHost, cmp.id, cmp.type]);

  useEffect(() => {
    if (!openSelect) return;
    const close = (e: Event) => {
      if (!(e.target as HTMLElement | null)?.closest?.("[data-select-ui]")) setOpenSelect(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [openSelect]);

  // The group follows the single selection: once that leaves the group (a
  // click elsewhere, another component, a deselect), the group is stale.
  const selectedElKey = chrome?.selected?.key ?? null;
  useEffect(() => {
    if (multi.length && (!selectedElKey || !multi.some((id) => elKey(id) === selectedElKey))) setMulti([]);
  }, [multi, selectedElKey]);

  const scalarOf = (key: string): string | undefined => {
    const v = cmp.props?.[key];
    return v == null ? undefined : String(v);
  };
  const str = (key: string, fallback: string) => String(d[key] ?? fallback);

  // ── Tokens ───────────────────────────────────────────────────────────────
  /** One editable token. A blanked value still renders the token — its box
   *  with no text in it (FS-REQ-85) — for editors and viewers alike; a
   *  minimum size keeps it selectable and editable. Tokens with an `el`
   *  identity are elements: selectable with one click and linkable to a page. */
  const tok = (
    className: string,
    value: Val,
    sample: string,
    commit?: (t: string) => void,
    children?: ReactNode,
    el?: { key: string; index: number | null },
    /** A secondary token of an element (a data slot): it selects and rings
     *  with the element, but only the primary (label) token answers an
     *  external edit request — otherwise Enter would open several editors. */
    secondary = false,
    style?: CSSProperties,
    drag?: Record<string, unknown>,
    /** What stays on screen when the text is blank (the brand's logo mark):
     *  blanking the text must not take the rest of the element with it. */
    keep?: ReactNode,
    multiline = false,
  ) => {
    const blank = value === "";
    const link = el && chrome ? chrome.linkOf(el.key, el.index) : null;
    const element =
      el && chrome
        ? {
            selected: sameElement(chrome.selected, el),
            linked: !!link,
            editing: !secondary && sameElement(chrome.editing, el),
            followOnClick: chrome.followOnClick,
            onSelect: chrome.onSelectElement ? () => chrome.onSelectElement!(el.key, el.index) : undefined,
            onFollow: link ? () => chrome.onFollow(link) : undefined,
            onEditEnd: chrome.onEditEnd,
          }
        : undefined;
    return (
      <EditableToken
        className={`ui-edit${blank ? (keep ? " blank keeps" : " blank") : ""} ${className}`.trim()}
        style={style}
        value={value ?? sample}
        onCommit={edit && commit ? commit : undefined}
        element={element}
        drag={drag}
        multiline={multiline}
      >
        {/* Blank: whatever the element draws besides its text (a logo, an
            icon, a resize grip) stays; the text is simply absent. */}
        {blank ? children ?? keep ?? null : children}
      </EditableToken>
    );
  };
  /** User-set styling (font size, background, font, capitalisation) as an
   *  inline style — inline so it beats the widget classes' own rules. */
  const fsStyle = (el: ElementNode): CSSProperties | undefined => {
    const base = styleData(el.data) as Record<string, unknown> | undefined;
    const v = parseFloat(el.data?.fontSize ?? "");
    const fs = Number.isFinite(v) && v > 0 ? { fontSize: v } : undefined;
    const bc = el.data?.borderColour ? { "--el-border": el.data.borderColour } : undefined;
    return base || fs || bc ? ({ ...base, ...fs, ...bc } as CSSProperties) : undefined;
  };
  /** Variant / fill classes (data.variant, data.fill) for the token or
   *  el-box; values are checked against the catalog's option lists so stray
   *  document data cannot mint arbitrary class names. An unset fill falls
   *  back to the type's `defaultFill` (input-like widgets read outline). */
  const variantCls = (el: ElementNode): string => {
    const variant = el.data?.variant;
    const raw = el.data?.fill;
    const fill =
      raw && (EL_FILL_OPTIONS as readonly string[]).includes(raw)
        ? raw
        : elementMeta(cmp.type, el.type)?.defaultFill;
    // Border switch and colour: only for types that draw one, and only
    // where the element departs from its type's own look.
    const meta = elementMeta(cmp.type, el.type);
    let border = "";
    if (meta?.bordered) {
      const shown = borderShown(meta, el.data);
      if (shown !== !!meta.borderByDefault) border = shown ? " el-border-on" : " el-border-off";
      if (shown && el.data?.borderColour) border += " el-border-colour";
    }
    return (
      (variant && (EL_VARIANT_OPTIONS as readonly string[]).includes(variant) ? ` el-variant-${variant}` : "") +
      (fill ? ` el-fill-${fill}` : "") +
      border
    );
  };
  /** Marker classes for an element carrying notes / open tasks; the dot
   *  itself is drawn in CSS so tokens keep their layout. A panel row being
   *  hovered adds the emphasis class for its target. */
  const markCls = (el: ElementNode): string =>
    (chrome?.noteEls?.has(el.id) ? " has-note" : "") +
    (chrome?.taskEls?.has(el.id) ? " has-task" : "") +
    (chrome?.hotEl && chrome.hotEl.id === el.id ? ` mark-hot-${chrome.hotEl.kind}` : "");
  /** Hover handlers for a marked element: the whole token/box reports as its
   *  marker (the dot itself is too small to hover). Spread alongside the
   *  drag handlers. */
  const markHoverProps = (el: ElementNode): Record<string, unknown> => {
    if (!chrome?.onMarkHover) return {};
    const hasNote = !!chrome.noteEls?.has(el.id);
    const hasTask = !!chrome.taskEls?.has(el.id);
    if (!hasNote && !hasTask) return {};
    const kind = hasNote && hasTask ? "both" : hasTask ? "task" : "note";
    return {
      onMouseEnter: () => chrome.onMarkHover!({ id: el.id, kind }),
      onMouseLeave: () => chrome.onMarkHover!(null),
    };
  };
  /** An element's label; an empty commit leaves the element in place with
   *  no text. Draggable to reorder within the component (elDrag). */
  const elTok = (el: ElementNode, className: string, children?: ReactNode, keep?: ReactNode, multiline = false) =>
    tok(`${className}${variantCls(el)}${markCls(el)}${dropCls(el)}`, el.label, "", (t) => edit?.setElementLabel(el.id, t), children, { key: elKey(el.id), index: null }, false, fsStyle(el), { ...elDrag(el), ...markHoverProps(el) }, keep, multiline);
  /** A button in the flow (FS-REQ-73): data.w/h fix its size — the same
   *  keys a canvas child's box uses, so a button keeps its size when moved
   *  into a canvas — and while it is selected a corner grip drags them.
   *  Inside a canvas the child box owns the size, so canvases keep elTok. */
  const btnTok = (el: ElementNode, size = "") => {
    const live = dragSize[el.id];
    const w = live?.w ?? numberOf(el.data?.w, 0);
    const h = live?.h ?? numberOf(el.data?.h, 0);
    const grip = !!edit && isSelected(el);
    const sizeStyle: CSSProperties | undefined =
      w > 0 || h > 0 ? { width: w > 0 ? w : undefined, height: h > 0 ? h : undefined, flexShrink: 0 } : undefined;
    const style = sizeStyle || fsStyle(el) ? { ...fsStyle(el), ...sizeStyle } : undefined;
    const children = grip ? (
      <>
        {el.label}
        <span
          className="ui-btn-resize"
          title="Drag to resize; double-click to fit the text"
          onPointerDown={startElResize(el)}
          onDragStart={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation();
            edit!.resizeElementTo(el.id, 0, 0);
          }}
        />
      </>
    ) : undefined;
    return tok(
      `${btnClass(el, size)}${sizeStyle ? " sized" : ""}${grip ? " has-grip" : ""}${variantCls(el)}${markCls(el)}${dropCls(el)}`,
      el.label, "", (t) => edit?.setElementLabel(el.id, t), children, { key: elKey(el.id), index: null }, false, style,
      { ...elDrag(el), ...markHoverProps(el) },
    );
  };
  /** One slot of an element's representative data; blanking restores the
   *  sample. Carries the element's identity so a click selects it. */
  const dataTok = (el: ElementNode, key: string, sample: string, className = "") =>
    tok(className, el.data?.[key], sample, (t) => edit?.setElementData(el.id, key, t), undefined, { key: elKey(el.id), index: null }, true, fsStyle(el));
  /** A field's label row. A blanked label drops the row; the field itself
   *  stays, and the Inspector's Text field restores the label. */
  const fieldLabel = (el: ElementNode): ReactNode =>
    el.label === "" ? null : <label className="ui-label">{elTok(el, "")}</label>;

  // ── Whole-widget selection ────────────────────────────────────────────────
  const isSelected = (el: ElementNode): boolean =>
    chrome ? sameElement(chrome.selected, { key: elKey(el.id), index: null }) : false;
  const selectClick = (el: ElementNode) =>
    chrome?.onSelectElement
      ? (e: { stopPropagation(): void }) => {
          e.stopPropagation();
          chrome.onSelectElement!(elKey(el.id), null);
        }
      : undefined;
  /** The editor's double click on a linked widget that is not a text token:
   *  follow the link. Absent in preview, which follows on a single click. */
  const followDouble = (link: LinkTarget | null) =>
    link && chrome && !chrome.followOnClick
      ? (e: { stopPropagation(): void; preventDefault(): void }) => {
          e.stopPropagation();
          e.preventDefault();
          chrome.onFollow(link);
        }
      : undefined;

  // ── Drag-and-drop reorder within this component ───────────────────────────
  // The MIME type NAME carries the component id (dragover can read types but
  // not data), so only this component's own widgets light up as targets.
  // Canvas children are excluded: they move freely by pointer instead.
  const reorderMime = `application/x-vsub-elmove--${cmp.id}`;
  const dropBefore = (e: { clientX: number; clientY: number }, r: DOMRect): boolean => {
    // Split on whichever axis the pointer is furthest from the centre, so the
    // gesture reads correctly in rows, stacks and grids alike.
    const dx = (e.clientX - (r.left + r.width / 2)) / Math.max(1, r.width);
    const dy = (e.clientY - (r.top + r.height / 2)) / Math.max(1, r.height);
    return Math.abs(dx) > Math.abs(dy) ? dx < 0 : dy < 0;
  };
  const elDrag = (el: ElementNode): Record<string, unknown> => {
    if (!edit || cmp.type === "canvas") return {};
    return {
      draggable: true,
      onDragStart: (e: DragEvent & { dataTransfer: DataTransfer; stopPropagation(): void }) => {
        e.stopPropagation();
        e.dataTransfer.setData(reorderMime, el.id);
        e.dataTransfer.effectAllowed = "move";
      },
      onDragOver: (e: DragEvent & { dataTransfer: DataTransfer; currentTarget: HTMLElement }) => {
        if (!e.dataTransfer.types.includes(reorderMime)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        setDropEl((d) => (d === el.id ? d : el.id));
      },
      onDragLeave: () => setDropEl((d) => (d === el.id ? null : d)),
      onDrop: (e: DragEvent & { dataTransfer: DataTransfer; currentTarget: HTMLElement }) => {
        const src = e.dataTransfer.getData(reorderMime);
        setDropEl(null);
        if (!src) return;
        e.preventDefault();
        e.stopPropagation();
        if (src !== el.id) edit.reorderElement(src, el.id, dropBefore(e, e.currentTarget.getBoundingClientRect()));
      },
      onDragEnd: () => setDropEl(null),
    };
  };
  const dropCls = (el: ElementNode): string => (dropEl === el.id ? " el-drop" : "");
  /** A scalar prop (heading, copyright, period…) — selectable like any
   *  element, addressed by its prop key. */
  const text = (key: string, fallback: string, className = "") =>
    tok(className, scalarOf(key), fallback, (t) => edit?.setPropValue(key, t), undefined, { key, index: null });

  /** Wrap a whole widget (label + input, a pager, a legend…) so clicking
   *  anywhere inside it selects its element — not just its text tokens. The
   *  selection ring sits on the box; the tokens' own rings are suppressed in
   *  CSS. Every visible part of a component goes through this (or a token),
   *  so nothing on screen is out of reach of the Inspector or Delete. */
  const elBox = (el: ElementNode, className: string, children: ReactNode, extraStyle?: CSSProperties) => {
    // A linked widget (a whole button box, a search field, an icon…) is a
    // navigation target in its own right, not just its text token: preview
    // follows it on a single click, the editor selects on one click and
    // follows on a double click, as every linked token does (FS-REQ-113).
    const link = chrome ? chrome.linkOf(elKey(el.id), null) : null;
    const followLink = chrome?.followOnClick ? link : null;
    return (
      <div
        key={el.id}
        className={`el-box ${className}${variantCls(el)}${markCls(el)}${isSelected(el) ? " el-sel" : ""}${followLink ? " el-follow" : ""}${dropCls(el)}`.trim()}
        style={extraStyle ? { ...fsStyle(el), ...extraStyle } : fsStyle(el)}
        title={link && !followLink ? "Click to select · double-click to follow link" : undefined}
        onClick={
          followLink
            ? (e) => {
                e.stopPropagation();
                chrome!.onFollow(followLink);
              }
            : selectClick(el)
        }
        onDoubleClick={followDouble(link)}
        {...elDrag(el)}
        {...markHoverProps(el)}
      >
        {children}
      </div>
    );
  };

  /** A "+" affordance: invisible until the component (or an element in it) is selected; absent for viewers. */
  const add = (onClick: (e: SchematicEdit) => void, label: string, glyph = "+", className = "") =>
    edit ? (
      <button
        type="button"
        className={`ui-add ${className}`.trim()}
        title={label}
        aria-label={label}
        onClick={(ev) => {
          ev.stopPropagation();
          onClick(edit);
        }}
      >
        {glyph}
      </button>
    ) : null;
  const addEl = (type: string, label: string, glyph = "+", className = "") =>
    add((e) => e.addElement(type), label, glyph, className);
  /** A component's add affordances, drawn outside it on the canvas mat just
   *  below its bottom-right corner (FS-REQ-77): never in the flow, never over
   *  its content, and never clipped by a region or scroll box. */
  const addCluster = (adds: ReactNode) =>
    edit && chrome?.addHost ? createPortal(<div className="ui-add-cluster">{adds}</div>, chrome.addHost) : null;

  /** A basic shape's orientation (data.rotate) as the --rot the shape CSS
   *  turns by; the shape's own text turns back so it stays upright. */
  const rotation = (el: ElementNode): CSSProperties | undefined => {
    const deg = dragRot[el.id] ?? rotationOf(el);
    return deg ? ({ "--rot": `${deg}deg` } as CSSProperties) : undefined;
  };

  const btnClass = (el: ElementNode, size = "") => {
    const style = el.data?.style;
    return `ui-btn${size ? ` ${size}` : ""}${style === "primary" ? " primary" : style === "danger" ? " danger" : ""}`;
  };
  /** The brand's logo: a built-in mark, an uploaded image, the default
   *  gradient square, or — when the user chose "none" — nothing at all. */
  const brandMark = (el: ElementNode): ReactNode => {
    const logo = el.data?.logo ?? "";
    if (logo === "none") return null;
    // Width/height in px, each independent, so the mark can be a rectangle.
    // An unset side keeps the 20px standard (an uploaded image's width
    // follows its own aspect ratio instead).
    const px = (v: string | undefined) => {
      const n = numberOf(v, 0);
      return n > 0 ? Math.min(400, n) : undefined;
    };
    const w = px(el.data?.logoWidth);
    const h = px(el.data?.logoHeight);
    const size: CSSProperties | undefined = w || h ? { width: w, height: h } : undefined;
    const sized = size ? " sized" : "";
    if (logo.startsWith("data:")) return <img className={`ui-brand-img${sized}`} style={size} src={logo} alt="" />;
    if (BRAND_MARKS[logo]) return <span className={`ui-brand-mark${sized}`} style={size} aria-hidden>{BRAND_MARKS[logo]}</span>;
    return <span className="ui-brand-default" style={size} aria-hidden />;
  };
  // Blanking the text leaves the logo: the mark is the `keep` of a blank token.
  const brandTok = (el: ElementNode) => elTok(el, "ui-brand", <>{brandMark(el)}{el.label}</>, brandMark(el));

  /** A nav item's icon (Icons shape): a built-in mark, an uploaded image, or
   *  — until one is picked in the Inspector — the placeholder square. */
  const navIconMark = (el: ElementNode): ReactNode => {
    const icon = el.data?.icon ?? "";
    if (icon.startsWith("data:")) return <img className="ui-icon img" src={icon} alt="" />;
    const mark = navIconGlyph(icon);
    return mark ? <span className="ui-icon mark" aria-hidden>{mark}</span> : <span className="ui-icon" aria-hidden />;
  };

  const searchBox = (el: ElementNode, className = "") =>
    elBox(
      el,
      `ui-input search ${className}`.trim(),
      <>
        <SearchIcon />
        {elTok(el, "ui-placeholder")}
      </>,
    );

  // ── Datasets and dropdown behaviour ──────────────────────────────────────

  /** The dataset an element bound via `data.dataset`, if it still exists. */
  const datasetOf = (el: ElementNode): Dataset | null => {
    const id = el.data?.dataset;
    return id ? datasets.find((ds) => ds.id === id) ?? null : null;
  };
  /** What a dropdown's menu lists: the bound dataset's values, else its
   *  manual options. */
  const dropdownOptions = (el: ElementNode): string[] => {
    const ds = datasetOf(el);
    return ds?.values.length ? ds.values : splitList(el.data?.options);
  };
  /** A dropdown's current value: what was picked from its expanded menu —
   *  persisted as `data.selected` in the editor, ephemeral for viewers. It
   *  reads as unselected ("Select…") until then. */
  const selectedValue = (el: ElementNode): string | null => chosen[el.id] ?? el.data?.selected ?? null;
  const pickOption = (el: ElementNode, value: string) => {
    if (edit) edit.setElementData(el.id, "selected", value);
    else setChosen((c) => ({ ...c, [el.id]: value }));
    setOpenSelect(null);
  };
  /** The chevron as a real affordance: clicking it expands the menu, in the
   *  editor and for viewers alike. */
  const selectToggle = (el: ElementNode) => (
    <button
      type="button"
      className="ui-select-toggle"
      data-select-ui
      aria-label="Toggle options"
      aria-expanded={openSelect === el.id}
      onClick={(e: ReactMouseEvent) => {
        e.stopPropagation();
        setOpenSelect((cur) => (cur === el.id ? null : el.id));
      }}
    >
      <Chevron />
    </button>
  );
  const selectMenu = (el: ElementNode): ReactNode => {
    const options = dropdownOptions(el);
    const current = selectedValue(el);
    return (
      <div className="ui-select-menu" role="listbox" data-select-ui>
        {options.length === 0 ? (
          <span className="ui-select-option none">No options</span>
        ) : (
          options.map((opt, i) => (
            <button
              type="button"
              key={i}
              role="option"
              aria-selected={opt === current}
              className={`ui-select-option${opt === current ? " on" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                pickOption(el, opt);
              }}
            >
              {opt}
            </button>
          ))
        )}
      </div>
    );
  };

  /** The calendar button of a date picker: opens its month calendar, in the
   *  editor and for viewers alike (same open/close machinery as a dropdown). */
  const dateToggle = (el: ElementNode) => (
    <button
      type="button"
      className="ui-select-toggle ui-date-toggle"
      data-select-ui
      aria-label="Choose date"
      aria-expanded={openSelect === el.id}
      onClick={(e: ReactMouseEvent) => {
        e.stopPropagation();
        if (openSelect === el.id) {
          setOpenSelect(null);
          return;
        }
        const at = parseIsoDate(selectedValue(el));
        const now = new Date();
        setCalView(at ? { y: at.y, m: at.m } : { y: now.getFullYear(), m: now.getMonth() });
        setOpenSelect(el.id);
      }}
    >
      <CalendarIcon />
    </button>
  );
  /** The open picker's month grid: weeks start on Monday, today is ringed,
   *  the chosen day filled. Picking a day behaves like picking a dropdown
   *  option — persisted as data.selected in the editor, ephemeral for
   *  viewers (preview). */
  const datePopover = (el: ElementNode): ReactNode => {
    const now = new Date();
    const view = calView ?? { y: now.getFullYear(), m: now.getMonth() };
    const picked = parseIsoDate(selectedValue(el));
    const lead = (new Date(view.y, view.m, 1).getDay() + 6) % 7;
    const days = new Date(view.y, view.m + 1, 0).getDate();
    const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
    while (cells.length % 7) cells.push(null);
    const step = (delta: number) => (e: ReactMouseEvent) => {
      e.stopPropagation();
      const d = new Date(view.y, view.m + delta, 1);
      setCalView({ y: d.getFullYear(), m: d.getMonth() });
    };
    const isToday = (d: number) => d === now.getDate() && view.m === now.getMonth() && view.y === now.getFullYear();
    return (
      <div className="ui-select-menu ui-datepicker" role="dialog" aria-label="Choose date" data-select-ui onClick={(e) => e.stopPropagation()}>
        <div className="ui-dp-head">
          <button type="button" className="ui-dp-nav" aria-label="Previous month" onClick={step(-1)}>‹</button>
          <span className="ui-dp-month">{MONTH_NAMES[view.m]} {view.y}</span>
          <button type="button" className="ui-dp-nav" aria-label="Next month" onClick={step(1)}>›</button>
        </div>
        <div className="ui-dp-grid">
          {WEEKDAYS.map((w) => <span key={w} className="ui-dp-dow">{w}</span>)}
          {cells.map((d, i) =>
            d == null ? (
              <span key={i} />
            ) : (
              <button
                type="button"
                key={i}
                className={`ui-dp-day${picked && picked.y === view.y && picked.m === view.m && picked.d === d ? " on" : ""}${isToday(d) ? " today" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  pickOption(el, isoDate(view.y, view.m, d));
                }}
              >
                {d}
              </button>
            ),
          )}
        </div>
      </div>
    );
  };

  /** A multi-select filter's picks, in the order its options list them. */
  const selectedValues = (el: ElementNode): string[] => splitList(chosen[el.id] ?? el.data?.selected);
  /** Tick or untick one option of a multi-select. The menu stays open, as a
   *  real one does, so several can be picked in a row. */
  const toggleOption = (el: ElementNode, value: string) => {
    const current = selectedValues(el);
    const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
    const options = dropdownOptions(el);
    const ordered = [...options.filter((o) => next.includes(o)), ...next.filter((v) => !options.includes(v))];
    const joined = ordered.join(", ");
    if (edit) edit.setElementData(el.id, "selected", joined);
    else setChosen((c) => ({ ...c, [el.id]: joined }));
  };
  /** A multi-select's menu: a tick box per option, optionally led by a search
   *  box that narrows the list as you type. */
  const multiMenu = (el: ElementNode, searchable: boolean): ReactNode => {
    const options = dropdownOptions(el);
    const picked = selectedValues(el);
    const q = menuQuery.trim().toLowerCase();
    const shown = searchable && q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
    return (
      <div className="ui-select-menu ui-multi-menu" role="listbox" aria-multiselectable data-select-ui onClick={(e) => e.stopPropagation()}>
        {searchable && (
          <input
            className="ui-select-search"
            placeholder="Search…"
            aria-label="Search options"
            autoFocus
            value={menuQuery}
            onChange={(e) => setMenuQuery(e.target.value)}
            onPointerDown={(e) => e.stopPropagation()}
          />
        )}
        {shown.length === 0 ? (
          <span className="ui-select-option none">{options.length ? "No matches" : "No options"}</span>
        ) : (
          shown.map((opt, i) => {
            const on = picked.includes(opt);
            return (
              <button
                type="button"
                key={i}
                role="option"
                aria-selected={on}
                className={`ui-select-option ui-multi-option${on ? " on" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleOption(el, opt);
                }}
              >
                <i className="ui-checkbox" aria-hidden>{on && <CheckIcon />}</i>
                {opt}
              </button>
            );
          })
        )}
      </div>
    );
  };

  /** A list's filter chip, in one of three kinds (FS-REQ-40). Given values —
   *  a bound dataset, or options typed by hand — it behaves as a real
   *  dropdown, showing what is picked beside its field name: one value, or
   *  for a multi-select "All" / the one pick / the first pick and a count.
   *  With no values it stays the plain label chip it has always been, so no
   *  existing wireframe changes appearance. `ui-filter` rather than `ui-chip`
   *  because the chip's static ::after chevron would collide with the
   *  interactive toggle (and with the annotation marker's own ::after). */
  const filterChip = (el: ElementNode): ReactNode => {
    const options = dropdownOptions(el);
    if (options.length === 0) return elTok(el, "ui-chip");
    const multi = isMultiPick(el.type);
    const picked = multi ? selectedValues(el) : [];
    const summary = multi
      ? picked.length === 0 ? "All" : picked.length === 1 ? picked[0] : `${picked[0]} +${picked.length - 1}`
      : selectedValue(el) ?? options[0];
    return elBox(
      el,
      `ui-filter${multi ? " multi" : ""}${openSelect === el.id ? " open" : ""}`,
      <>
        {elTok(el, "ui-filter-label")}
        <span className="ui-value">{summary}</span>
        {selectToggle(el)}
        {openSelect === el.id && (multi ? multiMenu(el, el.type === "filter-multi-search") : selectMenu(el))}
      </>,
    );
  };

  // ── Shared field/widget rendering (form, canvas, kept components) ─────────

  const inputPlaceholder = (el: ElementNode): string => {
    if (el.data?.placeholder) return el.data.placeholder;
    const n = el.label.trim().toLowerCase();
    switch (el.type === "text-input" ? el.data?.kind ?? "text" : el.type) {
      case "email": return "name@company.com";
      case "number": return "0";
      case "password": return "••••••••";
      case "phone": return "+44 20 7946 0000";
      case "url": return "https://";
      case "select":
      case "multi-select": return `Select ${n}…`;
      case "text-area": return `Add ${n}…`;
      case "file-upload": return "Drop a file here or browse";
      case "date-picker":
      case "date-time": return "DD/MM/YYYY";
      default: return `Enter ${n}`;
    }
  };

  /** Label + input body for a form-ish element. */
  const fieldWidget = (el: ElementNode): ReactNode => {
    const body = (cls: string, content?: ReactNode) => (
      <div className={`ui-input ${cls}`.trim()}>{content ?? <span className="ui-placeholder">{inputPlaceholder(el)}</span>}</div>
    );
    switch (el.type) {
      case "text-input": return body(el.data?.kind ?? "text");
      case "text-area": return body("tall");
      case "date-picker": {
        const value = selectedValue(el);
        return body(
          `date${openSelect === el.id ? " open" : ""}`,
          <>
            {value ? <span className="ui-value">{formatDate(value)}</span> : <span className="ui-placeholder">{inputPlaceholder(el)}</span>}
            {dateToggle(el)}
            {openSelect === el.id && datePopover(el)}
          </>,
        );
      }
      // A date picker with the time beside the day (FS-REQ-84).
      case "date-time": {
        const value = selectedValue(el);
        return body(
          `date${openSelect === el.id ? " open" : ""}`,
          <>
            {value ? <span className="ui-value">{formatDate(value)}</span> : <span className="ui-placeholder">{inputPlaceholder(el)}</span>}
            <span className="ui-time">{dataTok(el, "time", "09:00")}</span>
            {dateToggle(el)}
            {openSelect === el.id && datePopover(el)}
          </>,
        );
      }
      // A value along a range: the track fills to it, the number reads it.
      case "slider": {
        const min = numberOf(el.data?.min, 0);
        const max = numberOf(el.data?.max, 100);
        const v = numberOf(el.data?.value, min);
        const pct = max > min ? Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100)) : 0;
        return (
          <div className="ui-slider">
            <span className="ui-slider-track" aria-hidden>
              <span className="ui-slider-fill" style={{ width: `${pct}%` }} />
              <span className="ui-slider-thumb" style={{ left: `${pct}%` }} />
            </span>
            {dataTok(el, "value", String(v), "ui-slider-value")}
          </div>
        );
      }
      case "file-upload": return body("file");
      // Shown, not editable: the value reads as plain text on a quiet ground,
      // with no input frame to suggest it can be typed into (FS-REQ-45).
      case "read-only": {
        // A bound dataset supersedes the typed value: show its first entry.
        const ds = datasetOf(el);
        if (ds?.values.length) return <div className="ui-readonly">{ds.values[0]}</div>;
        return <div className="ui-readonly">{dataTok(el, "value", "REF-00421")}</div>;
      }
      case "select": {
        const value = selectedValue(el);
        return body(
          `dropdown${openSelect === el.id ? " open" : ""}`,
          <>
            {value ? <span className="ui-value">{value}</span> : <span className="ui-placeholder">{inputPlaceholder(el)}</span>}
            {selectToggle(el)}
            {openSelect === el.id && selectMenu(el)}
          </>,
        );
      }
      case "multi-select": {
        const picked = selectedValues(el);
        return body(
          `dropdown multi${openSelect === el.id ? " open" : ""}`,
          <>
            {picked.length ? (
              <span className="ui-multi-picks">
                {picked.map((v) => <span key={v} className="ui-multi-pick">{v}</span>)}
              </span>
            ) : (
              <span className="ui-placeholder">{inputPlaceholder(el)}</span>
            )}
            {selectToggle(el)}
            {openSelect === el.id && multiMenu(el, false)}
          </>,
        );
      }
      case "radio-group": {
        const options = splitList(el.data?.options);
        return (
          <div className="ui-choice-list">
            {(options.length ? options : ["Option A", "Option B"]).map((opt, i) => (
              <span key={i} className={`ui-choice${i === 0 ? " on" : ""}`}><i className="ui-radio" aria-hidden />{opt}</span>
            ))}
          </div>
        );
      }
      case "checkbox": return <span className="ui-choice on"><i className="ui-checkbox" aria-hidden><CheckIcon /></i>{elTok(el, "")}</span>;
      case "toggle": return <span className="ui-choice"><i className="ui-toggle on" aria-hidden />{elTok(el, "")}</span>;
      default: return null;
    }
  };

  const wideField = (el: ElementNode) => el.type === "text-area" || el.type === "file-upload";

  /** A blank field (FS-REQ-93): an empty slot that keeps its place. Only the
   *  editor outlines it, so it can be found, selected and removed. */
  const spacer = (el: ElementNode, extraStyle?: CSSProperties): ReactNode =>
    elBox(el, `ui-field ui-spacer${edit ? " editing" : ""}`, null, extraStyle);

  /** One element as a standalone widget (canvas children, hero, modal…). */
  const widget = (el: ElementNode, context: "flow" | "canvas" = "flow"): ReactNode => {
    switch (el.type) {
      case "heading": return <div className="ui-h2">{elTok(el, "")}</div>;
      // Body text runs over several lines: its line breaks are kept, and in
      // a resized box it wraps to the box's width.
      case "text": return <p className="ui-p">{elTok(el, "multi", undefined, undefined, true)}</p>;
      case "label": return elTok(el, "ui-label");
      case "badge": return elTok(el, `ui-badge${statusTone(el.label)}`);
      case "button": return context === "canvas" ? elTok(el, btnClass(el)) : btnTok(el);
      case "link": return elTok(el, "ui-link");
      case "help-text": return <p className="ui-p ui-help">{elTok(el, "")}</p>;
      case "section-heading": return <div className="ui-h3">{elTok(el, "")}</div>;
      case "step": return elTok(el, "ui-chip");
      case "search": return searchBox(el, context === "canvas" ? "" : "sm");
      case "filter":
      case "filter-multi":
      case "filter-multi-search":
        return filterChip(el);
      case "row-action": return elTok(el, "ui-btn sm");
      case "image":
        // With an uploaded picture the placeholder chrome (dashed outline,
        // icon, caption) disappears — just the image shows.
        return el.data?.src
          ? elBox(el, "ui-image", <img src={el.data.src} alt={el.label} draggable={false} />)
          : elBox(
              el,
              "ui-image-ph",
              <>
                <ImageIcon />
                {elTok(el, "ui-image-cap")}
              </>,
            );
      case "box": return elBox(el, "ui-box", elTok(el, "ui-box-cap"));
      // An icon from the nav-icon library, or an uploaded mark (FS-REQ-84).
      case "icon": {
        const icon = el.data?.icon ?? "";
        const mark = icon.startsWith("data:") ? <img src={icon} alt="" draggable={false} /> : navIconGlyph(icon);
        return elBox(el, `ui-icon-el${mark ? "" : " empty"}`, mark);
      }
      // Basic shapes: plain solid geometry with no outline, filled with the
      // background colour (grey until one is set); a square, circle or triangle may carry text.
      case "line": return elBox(el, "ui-shape line", <span className="ui-shape-line" aria-hidden />, rotation(el));
      case "square":
      case "circle":
        return elBox(el, `ui-shape ${el.type}`, el.label ? elTok(el, "ui-shape-text") : null, rotation(el));
      case "triangle":
        // The fill goes to the polygon, not the box (which would paint a
        // rectangle behind it).
        return elBox(
          el,
          "ui-shape triangle",
          <>
            <svg className="ui-shape-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
              <polygon
                points="50,3 97,97 3,97"
                fill={typeof el.data?.bg === "string" && el.data.bg ? el.data.bg : "var(--border-strong)"}
                {...(borderShown(elementMeta(cmp.type, el.type), el.data)
                  ? { stroke: el.data?.borderColour || "var(--text-dim)", strokeWidth: 1.5, vectorEffect: "non-scaling-stroke" as const }
                  : {})}
              />
            </svg>
            {el.label ? elTok(el, "ui-shape-text") : null}
          </>,
          { background: "transparent", ...rotation(el) },
        );
      case "divider": return elBox(el, "divider-box", <hr className="ui-divider" />);
      case "checkbox":
      case "toggle":
      case "radio-group":
        return elBox(
          el,
          "ui-field",
          <>
            {el.type === "radio-group" && fieldLabel(el)}
            {fieldWidget(el)}
          </>,
        );
      case "text-input":
      case "text-area":
      case "select":
      case "multi-select":
      case "date-picker":
      case "date-time":
      case "slider":
      case "read-only":
      case "file-upload":
        return elBox(
          el,
          "ui-field",
          <>
            {fieldLabel(el)}
            {fieldWidget(el)}
          </>,
        );
      case "column":
        return elBox(
          el,
          "ui-field",
          <>
            <label className="ui-label">{elTok(el, "")}</label>
            <span className="ui-chip sm">{el.data?.kind ?? "text"}</span>
          </>,
        );
      case "pagination": return pagination(el);
      case "column-header": return <div className="ui-box sm">{edit ? "Column header" : null}</div>;
      case "select-column": return <span className="ui-choice"><i className="ui-checkbox" aria-hidden /></span>;
      default: return elTok(el, "ui-chip");
    }
  };

  const pagination = (el: ElementNode) =>
    elBox(
      el,
      "ui-pager",
      <>
        <span className="ui-pager-btn" aria-hidden>‹</span>
        <span className="ui-pager-btn on">1</span>
        <span className="ui-pager-btn">2</span>
        <span className="ui-pager-btn">3</span>
        <span className="ui-pager-btn" aria-hidden>›</span>
        {dataTok(el, "pageSize", "10", "ui-pager-size")} <span className="ui-pager-label">/ page</span>
      </>,
    );

  // ── Nav bar ───────────────────────────────────────────────────────────────

  const renderNavbar = (): ReactNode => {
    const brandEl = first("brand");
    const searchEl = first("search");
    const avatarEl = first("avatar");
    const workspaceEl = first("workspace-switcher");
    const buttons = byType("button");
    const selects = byType("select");
    // Sub-items draw under their parent (accordion on a rail, dropdown on a
    // bar), so the flow holds only top-level entries (FS-REQ-64).
    const subs = navSubItems(els);
    const nested = new Set([...subs.values()].flat().map((e) => e.id));
    const flow = els.filter(
      (e) => (e.type === "nav-item" || e.type === "nav-sub-item" || e.type === "group-heading" || e.type === "divider") && !nested.has(e.id),
    );

    /** A dropdown in the bar. No label text: it reads "Select" until an
     *  option is picked from its expanded menu (chevron click). */
    const navSelect = (el: ElementNode, vert = false) => {
      const value = selectedValue(el);
      return elBox(
        el,
        `ui-nav-select${vert ? " vert" : ""}${openSelect === el.id ? " open" : ""}`,
        <>
          {value ? <span className="ui-nav-value">{value}</span> : <span className="ui-nav-placeholder">Select</span>}
          {selectToggle(el)}
          {openSelect === el.id && selectMenu(el)}
        </>,
      );
    };

    // The item drawn as current: the one whose link target is the open page
    // (or one of its ancestor shells). With no such link, the first item
    // stays active as representative styling, as before.
    const navItems = els.filter((e) => e.type === "nav-item" || e.type === "nav-sub-item");
    const linkedHere = (e: ElementNode) => {
      const link = chrome?.linkOf(elKey(e.id), null);
      return !!link && !!chrome?.activePageIds?.includes(link.pageId);
    };
    // A parent borrows its first sub-item's link, so prefer the leaf: the
    // parent then reads active through its child.
    const activeNav =
      navItems.find((e) => !subs.has(e.id) && linkedHere(e)) ?? navItems.find(linkedHere) ?? navItems.find((e) => !nested.has(e.id));
    /** Drawn as current: the active item, or the parent of an active sub-item. */
    const isActive = (el: ElementNode) => activeNav === el || (!!activeNav && navDescendants(subs, el.id).includes(activeNav));
    /** The parent's chevron: expands its sub-items (rail) or opens its menu (bar). */
    const subToggle = (open: boolean, onToggle: () => void) => (
      <button
        type="button"
        className="ui-nav-toggle"
        data-select-ui
        aria-label={open ? "Collapse" : "Expand"}
        aria-expanded={open}
        onClick={(e: ReactMouseEvent) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        <Chevron />
      </button>
    );
    const selectedNav = navItems.some(isSelected);

    if (layout === "vertical") {
      // Side rail: group headings start sections; chrome sits top and bottom.
      // The shape applies here just as it does horizontally: plain labels,
      // tabs (left indicator), icon items, or a stacked crumb trail.
      const railLeaf = (el: ElementNode): ReactNode => {
        const active = isActive(el);
        if (shape === "tabs") return elTok(el, `ui-tab vert${active ? " active" : ""}`);
        if (shape === "breadcrumb") return elTok(el, `ui-crumb vert${navItems[navItems.length - 1] === el ? " current" : ""}`);
        return elTok(
          el,
          `ui-side-item${active ? " active" : ""}`,
          <>
            {shape === "icons" && navIconMark(el)}
            <span className="ui-side-label">{el.label}</span>
          </>,
        );
      };
      /** A parent item draws as an accordion over its sub-items. */
      const railItem = (el: ElementNode): ReactNode => {
        const kids = subs.get(el.id);
        if (!kids?.length) return railLeaf(el);
        const forced = !!edit && (isSelected(el) || navDescendants(subs, el.id).some(isSelected));
        const open = forced || (railOpen[el.id] ?? (edit ? true : isActive(el)));
        return (
          <div className={`ui-side-group${open ? " open" : ""}`}>
            <div className="ui-side-parent">
              {railLeaf(el)}
              {subToggle(open, () => setRailOpen((o) => ({ ...o, [el.id]: !open })))}
            </div>
            {open && (
              <div className="ui-side-sub">
                {kids.map((k) => (
                  <Fragment key={k.id}>{railItem(k)}</Fragment>
                ))}
              </div>
            )}
          </div>
        );
      };
      const sections: ReactNode[][] = [[]];
      for (const el of flow) {
        if (el.type === "group-heading" && sections[sections.length - 1].length) sections.push([]);
        if (el.type === "group-heading") {
          sections[sections.length - 1].push(<div key={el.id} className="ui-side-title">{elTok(el, "")}</div>);
        } else if (el.type === "divider") {
          sections[sections.length - 1].push(elBox(el, "divider-box", <hr className="ui-divider" />));
        } else {
          sections[sections.length - 1].push(<Fragment key={el.id}>{railItem(el)}</Fragment>);
        }
      }
      return (
        <aside className="ui-sidenav">
          {workspaceEl &&
            elBox(
              workspaceEl,
              "ui-workspace",
              <>
                <span className="ui-avatar sq sm" aria-hidden>{workspaceEl.label.slice(0, 1).toUpperCase()}</span>
                {elTok(workspaceEl, "ui-workspace-name")}
                <Chevron />
              </>,
            )}
          {brandEl && <div className="ui-side-section">{brandTok(brandEl)}</div>}
          {searchEl && <div className="ui-side-section">{searchBox(searchEl)}</div>}
          {selects.length > 0 && <div className="ui-side-section">{selects.map((s) => navSelect(s, true))}</div>}
          {sections.map((section, i) => (
            <div key={i} className="ui-side-section">
              {section}
            </div>
          ))}
          {buttons.length > 0 && <div className="ui-side-section"><div className="ui-row">{buttons.map((b) => <Fragment key={b.id}>{btnTok(b, "sm")}</Fragment>)}</div></div>}
          {avatarEl && (
            <div className="ui-side-section foot">
              {elBox(
                avatarEl,
                "ui-side-user",
                <>
                  {elTok(avatarEl, "ui-avatar sm")}
                  <div className="ui-side-user-text">
                    <div className="ui-side-user-name">{dataTok(avatarEl, "name", "Ada Lovelace")}</div>
                    <div className="ui-side-user-role">{dataTok(avatarEl, "role", "Administrator")}</div>
                  </div>
                </>,
              )}
            </div>
          )}
          {addCluster(
            <>
              {addEl("nav-item", "Add navigation item", "+ Item", "text")}
              {selectedNav && addEl("nav-sub-item", "Add a sub-item under the selected item", "+ Sub-item", "text")}
            </>,
          )}
        </aside>
      );
    }

    // ── Horizontal: three zones (left / centre / right), each in pos order ──
    // An element's zone is its data.align, defaulting by type (navAlign), so
    // dragging and the Inspector's Alignment control genuinely rearrange the
    // bar rather than fighting a fixed brand → items → chrome order.
    const flowTypes = new Set(["nav-item", "nav-sub-item", "group-heading", "divider"]);
    const crumbCurrent = flow[flow.length - 1];

    const navItem = (el: ElementNode, sepBefore: boolean) => {
      if (el.type === "divider") return elBox(el, "divider-box", <span className="ui-nav-divider" aria-hidden />);
      if (el.type === "group-heading") return <Fragment key={el.id}>{elTok(el, "ui-side-title inline")}</Fragment>;
      const cls =
        shape === "tabs" ? `ui-tab${isActive(el) ? " active" : ""}` :
        shape === "breadcrumb" ? `ui-crumb${el === crumbCurrent ? " current" : ""}` :
        `ui-nav-link${isActive(el) ? " active" : ""}`;
      const label = elTok(el, cls, shape === "icons" ? <>{navIconMark(el)}{el.label}</> : undefined);
      const kids = subs.get(el.id);
      // A parent opens its sub-items as a dropdown under it; editing keeps
      // the menu open while the parent or one of its items is selected.
      const below = navDescendants(subs, el.id);
      const open = below.length > 0 && (openSelect === el.id || (!!edit && (isSelected(el) || below.some(isSelected))));
      return (
        <Fragment key={el.id}>
          {shape === "breadcrumb" && sepBefore && <span className="ui-crumb-sep" aria-hidden>/</span>}
          {kids?.length ? (
            <span className={`ui-nav-parent${open ? " open" : ""}`}>
              {label}
              {subToggle(open, () => setOpenSelect((cur) => (cur === el.id ? null : el.id)))}
              {open && (
                <div className="ui-select-menu ui-nav-menu" data-select-ui>
                  {/* Deeper levels indent under their parents in the one menu. */}
                  {below.map((k) => (
                    <span key={k.id} className="ui-nav-menu-row" style={{ paddingLeft: (navLevel(k) - 2) * 14 }}>
                      {elTok(k, `ui-select-option${activeNav === k ? " on" : ""}`)}
                    </span>
                  ))}
                </div>
              )}
            </span>
          ) : (
            label
          )}
        </Fragment>
      );
    };

    /** A run of consecutive nav items keeps its shape container (link row,
     *  tab strip, crumb trail). */
    const itemRun = (run: ElementNode[], key: string) => {
      const items = run.map((el, i) => navItem(el, i > 0));
      if (shape === "breadcrumb") return <nav key={key} className="ui-crumbs" aria-label="Breadcrumb">{items}</nav>;
      if (shape === "tabs") return <div key={key} className="ui-tabs" role="tablist">{items}</div>;
      return <nav key={key} className="ui-nav-links" aria-label="Primary">{items}</nav>;
    };

    const piece = (el: ElementNode): ReactNode => {
      switch (el.type) {
        case "brand": return <Fragment key={el.id}>{brandTok(el)}</Fragment>;
        case "search": return <Fragment key={el.id}>{searchBox(el, "ui-nav-search")}</Fragment>;
        case "select": return <Fragment key={el.id}>{navSelect(el)}</Fragment>;
        case "avatar": return <Fragment key={el.id}>{elTok(el, "ui-avatar")}</Fragment>;
        case "workspace-switcher":
          return elBox(
            el,
            "ui-workspace bar",
            <>
              <span className="ui-avatar sq sm" aria-hidden>{el.label.slice(0, 1).toUpperCase()}</span>
              {elTok(el, "ui-workspace-name")}
              <Chevron />
            </>,
          );
        default: return <Fragment key={el.id}>{btnTok(el, "sm")}</Fragment>;
      }
    };

    const zones: Record<NavAlign, ElementNode[]> = { left: [], centre: [], right: [] };
    for (const el of els) zones[navAlign(el)].push(el);

    const zoneBody = (list: ElementNode[]): ReactNode[] => {
      const out: ReactNode[] = [];
      let run: ElementNode[] = [];
      const flush = () => {
        if (!run.length) return;
        out.push(itemRun(run, `run-${run[0].id}`));
        run = [];
      };
      for (const el of list) {
        if (nested.has(el.id)) continue; // drawn in its parent's menu
        if (flowTypes.has(el.type)) run.push(el);
        else {
          flush();
          out.push(piece(el));
        }
      }
      flush();
      return out;
    };

    return (
      <header className={`ui-nav${shape === "tabs" || shape === "breadcrumb" ? " bare" : ""}`}>
        <div className="ui-nav-zone left">{zoneBody(zones.left)}</div>
        {zones.centre.length > 0 && <div className="ui-nav-zone centre">{zoneBody(zones.centre)}</div>}
        <div className="ui-nav-zone right">{zoneBody(zones.right)}</div>
        {addCluster(
          <>
            {addEl(
              "nav-item",
              shape === "breadcrumb" ? "Add crumb" : shape === "tabs" ? "Add tab" : "Add link",
              shape === "breadcrumb" ? "+ Crumb" : shape === "tabs" ? "+ Tab" : "+ Link",
              "text",
            )}
            {selectedNav && shape !== "breadcrumb" && addEl("nav-sub-item", "Add a sub-item under the selected item", "+ Sub-item", "text")}
          </>,
        )}
      </header>
    );
  };

  // ── List ──────────────────────────────────────────────────────────────────

  /** One element of a list's chrome line: a filter, the search box or a
   *  list button. */
  const listControl = (e: ElementNode): ReactNode => {
    if (e.type === "search") return searchBox(e, "sm");
    if (e.type === "button") return <Fragment key={e.id}>{btnTok(e, "sm")}</Fragment>;
    if (e.type === "spacer") return spacer(e);
    // Dropdowns keep the filter chip's look (label, value, chevron) — the
    // chips they replaced; any other input draws as itself, label beside it.
    if (e.type === "select" || e.type === "multi-select" || isFilterType(e.type)) return <Fragment key={e.id}>{filterChip(e)}</Fragment>;
    return <Fragment key={e.id}>{widget(e)}</Fragment>;
  };
  /** A line's elements split into its left and right groups (pos order
   *  within each); the right group is pushed to the far end. */
  const listSides = (line: ElementNode[], besideTitle: boolean): ReactNode => {
    const left = line.filter((e) => listAlign(e, besideTitle) === "left");
    const right = line.filter((e) => listAlign(e, besideTitle) === "right");
    return (
      <>
        {left.length > 0 && <div className="ui-row ui-head-left">{left.map(listControl)}</div>}
        {right.length > 0 && <div className="ui-row ui-head-right">{right.map(listControl)}</div>}
      </>
    );
  };

  /** Follow one pointer gesture on window until release. Deltas come back in
   *  layout pixels: the stage may be fitted (scaled), and `scaleOf` turns the
   *  screen distance the pointer travelled into the size it means. Movement
   *  under `threshold` px is not a drag, so clicks still select. */
  const trackDrag = (
    e: ReactPointerEvent,
    scale: number,
    move: (dx: number, dy: number) => void,
    end: (moved: boolean) => void,
    threshold = 0,
  ) => {
    const startX = e.clientX;
    const startY = e.clientY;
    let started = threshold === 0;
    const prevUserSelect = document.body.style.userSelect;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!started) {
        if (Math.abs(dx) < threshold && Math.abs(dy) < threshold) return;
        started = true;
      }
      document.body.style.userSelect = "none";
      move(dx / scale, dy / scale);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = prevUserSelect;
      if (started) {
        // The click this release fires must not reselect anything.
        suppressClick.current = true;
        window.setTimeout(() => {
          suppressClick.current = false;
        });
      }
      end(started);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
  };
  /** Swallows the click a list grip/drag gesture ends with. */
  const swallowDragClick = (e: ReactMouseEvent) => {
    if (!suppressClick.current) return;
    e.preventDefault();
    e.stopPropagation();
  };

  /** A column's set width (FS-REQ-59), live while its grip is dragged. */
  const colWidth = (col: ElementNode): number | null =>
    liveColW[col.id] ?? (col.data?.w ? numberOf(col.data.w, 0) || null : null);
  const colStyle = (col: ElementNode): CSSProperties | undefined => {
    const w = colWidth(col);
    return w ? { width: w, maxWidth: w } : undefined;
  };
  /** A sized column's cell content in a box of exactly that width: a table
   *  cell grows to fit unbreakable content, so the clipping box is what lets
   *  a column go narrower than its text (which then ends in an ellipsis). */
  const fitCol = (col: ElementNode, content: ReactNode): ReactNode => {
    const w = colWidth(col);
    return w ? <div className="ui-col-fit" style={{ width: w }}>{content}</div> : content;
  };
  /** Drag a header cell's trailing edge to set its column's width; one
   *  commit (one undo step) on release. A double click goes back to auto. */
  const startColResize = (col: ElementNode) => (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const th = (e.currentTarget as HTMLElement).closest("th");
    const from = Math.round(th?.offsetWidth ?? 120);
    let latest = from;
    trackDrag(
      e,
      scaleOf(th),
      (dx) => {
        latest = Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(from + dx)));
        setLiveColW((s) => ({ ...s, [col.id]: latest }));
      },
      (moved) => {
        setLiveColW((s) => {
          const next = { ...s };
          delete next[col.id];
          return next;
        });
        if (moved && latest !== from) edit.setElementData(col.id, "w", String(latest));
      },
    );
  };
  const colGrip = (col: ElementNode): ReactNode =>
    edit ? (
      <span
        className="ui-col-resize"
        title="Drag to resize"
        aria-label={`Resize ${col.label || "column"}`}
        onPointerDown={startColResize(col)}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (col.data?.w) edit.setElementData(col.id, "w", "");
        }}
      />
    ) : null;

  /** An image column's picture size (FS-REQ-70), live while dragged. */
  const imageSize = (col: ElementNode): { w: number; h: number } => liveImg[col.id] ?? parseImageSize(col.data?.imageSize);
  /** Corner drag on a cell image: sets the whole column's picture size, one
   *  commit on release (stored as "WxH" so it is one data key, one step). */
  const startImgResize = (col: ElementNode) => (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const box = (e.currentTarget as HTMLElement).closest(".ui-cell-img");
    const from = parseImageSize(col.data?.imageSize);
    let latest = from;
    trackDrag(
      e,
      scaleOf(box),
      (dx, dy) => {
        latest = {
          w: Math.max(MIN_IMG, Math.min(MAX_IMG, Math.round(from.w + dx))),
          h: Math.max(MIN_IMG, Math.min(MAX_IMG, Math.round(from.h + dy))),
        };
        setLiveImg((s) => ({ ...s, [col.id]: latest }));
      },
      (moved) => {
        setLiveImg((s) => {
          const next = { ...s };
          delete next[col.id];
          return next;
        });
        if (moved && (latest.w !== from.w || latest.h !== from.h)) {
          edit.setElementData(col.id, "imageSize", `${latest.w}x${latest.h}`);
        }
      },
    );
  };
  /** One cell of an image column: row i shows the column's image i mod n,
   *  or a placeholder until any are uploaded. */
  const imageCell = (col: ElementNode, ri: number): ReactNode => {
    const images = imageList(col.data?.images);
    const src = images.length ? images[ri % images.length] : null;
    const { w, h } = imageSize(col);
    return (
      <span
        className={`ui-cell-img${src ? "" : " empty"}${liveImg[col.id] ? " resizing" : ""}${isSelected(col) ? " sel" : ""}`}
        style={{ width: w, height: h }}
        onClick={selectClick(col)}
        onDoubleClick={followDouble(chrome?.linkOf(elKey(col.id), null) ?? null)}
        onClickCapture={swallowDragClick}
      >
        {src ? <img src={src} alt="" draggable={false} /> : <ImageIcon />}
        {edit && (
          <span
            className="ui-cell-img-resize"
            title="Drag to resize"
            aria-label={`Resize ${col.label || "column"} images`}
            onPointerDown={startImgResize(col)}
          />
        )}
      </span>
    );
  };

  const renderList = (): ReactNode => {
    const columns = byType("column");
    const headerEl = first("column-header");
    const selectEl = first("select-column");
    const rowActions = byType("row-action");
    const pagerEl = first("pagination");
    const rows: Record<string, string>[] = Array.isArray(cmp.props?.rows) ? (cmp.props.rows as Record<string, string>[]) : [{}, {}, {}];

    /** A cell's sample text — by row position, so deleting a row has to
     *  freeze the rows after it (see shownRows). A bound dataset wins, then
     *  the column's own sample values, then the per-kind pool, offset per
     *  column so twins differ. */
    const sampleAt = (col: ElementNode, ri: number): string => {
      const ds = datasetOf(col);
      const samples = ds?.values.length ? ds.values : splitList(col.data?.samples);
      return samples.length ? samples[ri % samples.length] : sampleFor(col.data?.kind, ri + hashOf(col.id));
    };
    shownRows.current = () =>
      rows.map((r, ri) =>
        Object.fromEntries(columns.filter((c) => c.data?.kind !== "image").map((c) => [c.id, r?.[c.id] ?? sampleAt(c, ri)])),
      );
    const cell = (col: ElementNode, ri: number, className?: string) => {
      if (col.data?.kind === "image") return imageCell(col, ri);
      const own = rows[ri]?.[col.id];
      const ds = datasetOf(col);
      if (col.data?.input === "button") {
        // A button per row (FS-REQ-88): the label is the cell's value, so a
        // double click relabels just that row; with no samples every row
        // reads the same stock label rather than a made-up name.
        const hasSamples = !!datasetOf(col)?.values.length || splitList(col.data?.samples).length > 0;
        const label = own != null ? "" : hasSamples ? sampleAt(col, ri) : COLUMN_BUTTON_LABEL;
        const linkCls = chrome?.linkOf(elKey(col.id), null) ? " ui-cell-link" : "";
        return tok(`ui-btn sm ui-cell-btn${linkCls}`, own ?? null, label, (t) => edit?.setListCell(ri, col.id, t), undefined, { key: elKey(col.id), index: null }, true, fsStyle(col));
      }
      const sample = own != null ? "" : sampleAt(col, ri);
      if (col.data?.input && isInputType(col.data.input)) {
        const valueTok = tok("", own ?? null, sample, (t) => edit?.setListCell(ri, col.id, t), undefined, { key: elKey(col.id), index: null }, true, fsStyle(col));
        return cellInput(col.data.input, ri, valueTok);
      }
      const value = own ?? null;
      const shown = own ?? sample;
      const kind = ds?.kind ?? col.data?.kind;
      // A linked column's values are what a user would click to open the
      // record, so they answer the pointer like links do (FS-REQ-49).
      const linkCls = chrome?.linkOf(elKey(col.id), null) ? " ui-cell-link" : "";
      const cls =
        (className ??
          // A badge column colours each value as the Inspector
          // set it; elsewhere a status word still reads as a badge.
          (kind === "status" ? `ui-badge${badgeTone(col.data?.badgeColours, shown)}` : isStatus(shown) ? `ui-badge${statusTone(shown)}` : "")) + linkCls;
      // Cells carry their column's identity as secondary tokens: a click on
      // sample data selects the column (a headerless table still reaches the
      // Inspector), a double click edits the cell value as before.
      return tok(cls, value, sample, (t) => edit?.setListCell(ri, col.id, t), undefined, { key: elKey(col.id), index: null }, true, fsStyle(col));
    };
    /** A column whose cells are inputs (data.input): each row draws that
     *  control, compact, carrying the row's value where it shows one. On/off
     *  controls alternate down the rows so the column reads as data. */
    const cellInput = (input: string, ri: number, value: ReactNode): ReactNode => {
      const on = ri % 2 === 0;
      switch (input) {
        case "checkbox":
          return <span className={`ui-choice${on ? " on" : ""}`}><i className="ui-checkbox" aria-hidden>{on && <CheckIcon />}</i></span>;
        case "toggle":
          return <span className="ui-choice"><i className={`ui-toggle${on ? " on" : ""}`} aria-hidden /></span>;
        case "radio-group":
          return <span className={`ui-choice${on ? " on" : ""}`}><i className="ui-radio" aria-hidden />{value}</span>;
        case "slider": {
          const pct = [70, 35, 55, 85, 20][ri % 5];
          return (
            <span className="ui-slider ui-cell-input" aria-hidden>
              <span className="ui-slider-track">
                <span className="ui-slider-fill" style={{ width: `${pct}%` }} />
                <span className="ui-slider-thumb" style={{ left: `${pct}%` }} />
              </span>
            </span>
          );
        }
        case "select":
        case "multi-select":
          return <span className="ui-input sm ui-cell-input dropdown">{value}<Chevron /></span>;
        case "date-picker":
        case "date-time":
          return <span className="ui-input sm ui-cell-input">{value}<span className="ui-cell-icon"><CalendarIcon /></span></span>;
        case "file-upload":
          return <span className="ui-input sm ui-cell-input file">{value}</span>;
        case "read-only":
          return <span className="ui-readonly ui-cell-input">{value}</span>;
        default:
          return <span className="ui-input sm ui-cell-input">{value}</span>;
      }
    };
    const colOfKind = (...kinds: string[]) => columns.find((c) => kinds.includes(c.data?.kind ?? ""));

    // The controls row: filters, search and inline buttons, in pos order,
    // each on the side it chose (listAlign — FS-REQ-41). Buttons placed
    // "above" ride the title line instead (see the wrap at the end).
    const besideTitle = !!headerInline;
    const controls = els.filter(
      (e) =>
        e.type === "search" || e.type === "spacer" || isFilterType(e.type) || isInputType(e.type) ||
        (e.type === "button" && e.data?.placement !== "above"),
    );
    const head = headerInline || controls.length > 0 ? (
      <div className="ui-card-head ui-list-head">
        {headerInline && elTok(headerInline, "ui-card-title")}
        {listSides(controls, besideTitle)}
      </div>
    ) : null;
    const addBar = addCluster(
      <>
        {shape !== "feed" && addEl("column", "Add column", "+ Column", "text")}
        {add((e) => e.addRow(), shape === "feed" ? "Add event" : "Add row", "+ Row", "text")}
      </>,
    );
    const foot = pagerEl ? <div className="ui-card-foot">{pagination(pagerEl)}</div> : null;
    /** Marks a sample record as deletable. The delete control itself is drawn
     *  on the mat beside the list (see rowHover), at the hovered row. */
    const rowDel = (ri: number): ReactNode =>
      addHost ? <span className="ui-row-probe" data-ri={ri} data-noun={shape === "feed" ? "event" : "row"} hidden /> : null;

    if (shape === "table" || columns.length === 0) {
      return (
        <div className="ui-card ui-table-card">
          {head}
          <div className="ui-table-scroll">
            <table className="ui-table">
              {headerEl && (
                <thead>
                  {/* Clicking the row background selects the header element
                      itself (so it can be removed); th tokens select columns.
                      Bespoke render path, so the row and the select cell carry
                      their own annotation marker classes (see markCls). */}
                  <tr
                    className={`${isSelected(headerEl) ? "el-sel-row" : ""}${markCls(headerEl)}`.trim() || undefined}
                    onClick={selectClick(headerEl)}
                    onClickCapture={swallowDragClick}
                    {...markHoverProps(headerEl)}
                  >
                    {selectEl && (
                      <th
                        className={`ui-td-select${isSelected(selectEl) ? " el-sel-cell" : ""}${markCls(selectEl)}`}
                        onClick={selectClick(selectEl)}
                        {...markHoverProps(selectEl)}
                      >
                        <i className="ui-checkbox" aria-hidden />
                      </th>
                    )}
                    {columns.map((col) => (
                      <th
                        key={col.id}
                        className={`${isSelected(col) ? "el-sel-cell" : ""}${colWidth(col) ? " sized" : ""}`.trim() || undefined}
                        style={colStyle(col)}
                      >
                        {fitCol(col, elTok(col, ""))}
                        {colGrip(col)}
                      </th>
                    ))}
                    {rowActions.length > 0 && <th />}
                    {edit && <th className="ui-td-del" aria-hidden />}
                  </tr>
                </thead>
              )}
              <tbody>
                {rows.map((_, ri) => (
                  <tr key={ri}>
                    {selectEl && (
                      <td className={`ui-td-select${isSelected(selectEl) ? " el-sel-cell" : ""}`} onClick={selectClick(selectEl)}>
                        <i className="ui-checkbox" aria-hidden />
                      </td>
                    )}
                    {columns.map((col) => (
                      <td
                        key={col.id}
                        className={`${isSelected(col) ? "el-sel-cell" : ""}${colWidth(col) ? " sized" : ""}`.trim() || undefined}
                        style={colStyle(col)}
                        onClick={selectClick(col)}
                      >
                        {fitCol(col, cell(col, ri))}
                      </td>
                    ))}
                    {rowActions.length > 0 && (
                      <td className="ui-td-actions">{rowActions.map((a) => <Fragment key={a.id}>{elTok(a, "ui-btn sm")}</Fragment>)}</td>
                    )}
                    {edit && <td className="ui-td-del">{rowDel(ri)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {foot}
          {addBar}
        </div>
      );
    }

    if (shape === "feed") {
      const personCol = colOfKind("person");
      const whenCol = colOfKind("time", "date");
      const textCols = columns.filter((c) => c !== personCol && c !== whenCol);
      return (
        <div className="ui-card">
          {head}
          <ul className="ui-feed">
            {rows.map((_, ri) => (
              <li key={ri}>
                <span className="ui-avatar sm">{initialsOf(personCol ? String(rows[ri]?.[personCol.id] ?? sampleFor("person", ri)) : INITIALS[ri % INITIALS.length])}</span>
                <div className="ui-feed-body">
                  <div className="ui-feed-text">{textCols[0] ? cell(textCols[0], ri, "") : null}</div>
                  <div className="ui-feed-time">{whenCol ? cell(whenCol, ri, "") : null}</div>
                </div>
                {rowActions.length > 0 && (
                  <div className="ui-row end ui-feed-actions">{rowActions.map((a) => <Fragment key={a.id}>{elTok(a, "ui-btn sm")}</Fragment>)}</div>
                )}
                {rowDel(ri)}
              </li>
            ))}
          </ul>
          {foot}
          {addBar}
        </div>
      );
    }

    const titleCol = columns[0];
    const statusCol = colOfKind("status");
    const rest = columns.filter((c) => c !== titleCol && c !== statusCol);

    if (shape === "cards" && cmp.props?.cardLayout === "free") {
      // FS-REQ-69: the card is a small freeform canvas. Every card is the
      // same template, so a field dragged in any card moves in all of them;
      // positions live on the column element (data.x / data.y).
      const fields = [titleCol, statusCol, ...rest].filter(
        (c, i, all): c is ElementNode => !!c && all.indexOf(c) === i,
      );
      const spot = (col: ElementNode, i: number): { x: number; y: number } => {
        const live = dragPos[col.id];
        if (live) return live;
        const dflt = freeCardSpot(i);
        return { x: numberOf(col.data?.x ?? "", dflt.x), y: numberOf(col.data?.y ?? "", dflt.y) };
      };
      const spots = fields.map(spot);
      const actionsH = rowActions.length ? 40 : 0;
      // Tall enough for the lowest field (and the actions under it); a
      // dragged height (props.cardH) only ever adds room.
      const need = Math.max(12, ...spots.map((p) => p.y)) + FREE_CARD_STEP + actionsH + 4;
      const height = liveCardH ?? Math.max(numberOf(scalarOf("cardH") ?? "", 0), need);

      const startFieldDrag = (col: ElementNode) => (e: ReactPointerEvent) => {
        if (!edit || e.button !== 0) return;
        if ((e.target as HTMLElement).closest(".inline-edit-input, .ui-cell-img-resize, .ui-select-menu")) return;
        // Cancelling pointerdown keeps the draggable ancestors (the .cmp,
        // the label token) from starting a native HTML5 drag midway.
        e.preventDefault();
        const card = (e.currentTarget as HTMLElement).closest(".ui-card-item") as HTMLElement | null;
        const maxX = Math.max(0, (card?.offsetWidth ?? 220) - 24);
        const from = new Map(fields.map((c, i) => [c.id, spot(c, i)] as const));
        const p0 = from.get(col.id) ?? freeCardSpot(0);
        let latest = p0;
        trackDrag(
          e,
          scaleOf(card),
          (dx, dy) => {
            latest = { x: Math.round(Math.max(0, Math.min(maxX, p0.x + dx))), y: Math.round(Math.max(0, p0.y + dy)) };
            setDragPos((s) => ({ ...s, [col.id]: latest }));
          },
          (moved) => {
            setDragPos((s) => {
              const next = { ...s };
              delete next[col.id];
              return next;
            });
            if (!moved || (latest.x === p0.x && latest.y === p0.y)) return;
            // Fields still on their default spot are stamped in the same
            // commit, so adding or removing a column later cannot shuffle
            // the ones arranged around them. One commit, one undo step.
            const stamps = fields
              .filter((c) => c.id !== col.id && (c.data?.x == null || c.data?.y == null))
              .map((c) => ({ id: c.id, ...(from.get(c.id) ?? freeCardSpot(0)) }));
            edit.moveElementsTo([...stamps, { id: col.id, ...latest }]);
          },
          4,
        );
      };

      /** The card's bottom edge: drag for more (or less) room. */
      const startCardResize = (e: ReactPointerEvent) => {
        if (!edit || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const card = (e.currentTarget as HTMLElement).closest(".ui-card-item") as HTMLElement | null;
        const from = Math.round(card?.offsetHeight ?? height);
        let latest = from;
        trackDrag(
          e,
          scaleOf(card),
          (_dx, dy) => {
            latest = Math.max(need, Math.min(2000, Math.round(from + dy)));
            setLiveCardH(latest);
          },
          (moved) => {
            setLiveCardH(null);
            if (moved && latest !== from) edit.setPropValue("cardH", String(latest));
          },
        );
      };

      return (
        <div className="ui-listwrap">
          {head}
          <div className={`ui-cards${layout === "horizontal" ? " scroll" : layout === "vertical" ? " one-col" : ""}`}>
            {rows.map((_, ri) => (
              <div key={ri} className="ui-card ui-card-item free" style={{ height }}>
                {fields.map((col, i) => {
                  const p = spots[i];
                  const body =
                    col === titleCol ? (
                      <span className="ui-card-item-title">{cell(col, ri, "")}</span>
                    ) : col === statusCol ? (
                      cell(col, ri)
                    ) : (
                      <>
                        <span className="ui-card-line-label">{elTok(col, "")}</span>
                        {cell(col, ri)}
                      </>
                    );
                  const cls = [
                    "ui-card-free-el",
                    edit ? "movable" : "",
                    dragPos[col.id] ? "dragging" : "",
                    isSelected(col) ? "sel" : "",
                  ].filter(Boolean).join(" ");
                  return (
                    <div
                      key={col.id}
                      className={cls}
                      style={{ left: p.x, top: p.y }}
                      onPointerDown={edit ? startFieldDrag(col) : undefined}
                      onClickCapture={swallowDragClick}
                      onClick={selectClick(col)}
                    >
                      {body}
                    </div>
                  );
                })}
                {rowActions.length > 0 && (
                  <div className="ui-row end ui-card-free-actions">{rowActions.map((a) => <Fragment key={a.id}>{elTok(a, "ui-btn sm")}</Fragment>)}</div>
                )}
                {edit && (
                  <div className="ui-card-free-resize" title="Drag to resize" onPointerDown={startCardResize} onClick={(e) => e.stopPropagation()}>
                    <span aria-hidden />
                  </div>
                )}
                {rowDel(ri)}
              </div>
            ))}
          </div>
          {foot}
          {addBar}
        </div>
      );
    }

    if (shape === "cards") {
      /** A stacked card's fields drag too (FS-REQ-69): the first drop turns
       *  the card into a free layout, every field stamped where it sits now
       *  and the dragged one where it was dropped — one commit, so the card
       *  never jumps and the switch undoes as one step. */
      const startStackedDrag = (col: ElementNode) => (e: ReactPointerEvent) => {
        if (!edit || e.button !== 0) return;
        if ((e.target as HTMLElement).closest(".inline-edit-input, .ui-cell-img-resize, .ui-select-menu")) return;
        e.preventDefault();
        const node = e.currentTarget as HTMLElement;
        const card = node.closest(".ui-card-item") as HTMLElement | null;
        if (!card) return;
        const scale = scaleOf(card);
        let delta = { x: 0, y: 0 };
        trackDrag(
          e,
          scale,
          (dx, dy) => {
            delta = { x: dx, y: dy };
            node.style.transform = `translate(${dx}px, ${dy}px)`;
          },
          (moved) => {
            node.style.transform = "";
            if (!moved) return;
            const box = card.getBoundingClientRect();
            const stamps = [...card.querySelectorAll<HTMLElement>("[data-card-field]")].map((f) => {
              const r = f.getBoundingClientRect();
              const id = f.dataset.cardField!;
              const shift = id === col.id ? delta : { x: 0, y: 0 };
              return {
                id,
                x: Math.max(0, Math.round((r.left - box.left) / scale - card.clientLeft + shift.x)),
                y: Math.max(0, Math.round((r.top - box.top) / scale - card.clientTop + shift.y)),
              };
            });
            edit.moveElementsTo(stamps, { cardLayout: "free" });
          },
          4,
        );
      };
      /** Drag wiring for one stacked field (editor only). */
      const stackedField = (col: ElementNode) =>
        edit ? { "data-card-field": col.id, onPointerDown: startStackedDrag(col), onClickCapture: swallowDragClick } : {};
      return (
        <div className="ui-listwrap">
          {head}
          <div className={`ui-cards${layout === "horizontal" ? " scroll" : layout === "vertical" ? " one-col" : ""}`}>
            {rows.map((_, ri) => (
              <div key={ri} className="ui-card ui-card-item">
                <div className="ui-card-item-head">
                  {titleCol ? (
                    <span {...stackedField(titleCol)}>
                      <span className="ui-card-item-title">{cell(titleCol, ri, "")}</span>
                    </span>
                  ) : (
                    <span className="ui-card-item-title" />
                  )}
                  {statusCol && <span {...stackedField(statusCol)}>{cell(statusCol, ri)}</span>}
                </div>
                {rest.map((col) => (
                  <div key={col.id} className="ui-card-line" {...stackedField(col)}>
                    <span className="ui-card-line-label">{elTok(col, "")}</span>
                    {cell(col, ri)}
                  </div>
                ))}
                {rowActions.length > 0 && <div className="ui-row end">{rowActions.map((a) => <Fragment key={a.id}>{elTok(a, "ui-btn sm")}</Fragment>)}</div>}
                {rowDel(ri)}
              </div>
            ))}
          </div>
          {foot}
          {addBar}
        </div>
      );
    }

    // shape === "rows": simple stacked rows.
    return (
      <div className="ui-card">
        {head}
        <ul className={`ui-rows${layout === "horizontal" ? " scroll" : ""}`}>
          {rows.map((_, ri) => (
            <li key={ri} className="ui-rowitem">
              <span className="ui-rowitem-title">{titleCol ? cell(titleCol, ri, "") : null}</span>
              {rest[0] && <span className="ui-rowitem-sub">{cell(rest[0], ri, "")}</span>}
              <span className="spacer" />
              {statusCol && cell(statusCol, ri)}
              {rowActions.map((a) => <Fragment key={a.id}>{elTok(a, "ui-btn sm")}</Fragment>)}
              {rowDel(ri)}
            </li>
          ))}
        </ul>
        {foot}
        {addBar}
      </div>
    );
  };

  // ── Form ──────────────────────────────────────────────────────────────────

  const renderForm = (): ReactNode => {
    const buttons = byType("button");
    const flow = els.filter((e) => e.type !== "button" && e.type !== "header");

    if (shape === "inline") {
      return (
        <div className="ui-filters">
          {headerInline && elTok(headerInline, "ui-card-title")}
          {flow.map((el) => {
            const fw = el.type === "section-heading" || el.type === "help-text" ? null : fieldWidget(el);
            return <Fragment key={el.id}>{fw ? elBox(el, "", fw) : widget(el)}</Fragment>;
          })}
          {buttons.map((b) => <Fragment key={b.id}>{btnTok(b, "sm")}</Fragment>)}
          {addCluster(addEl("text-input", "Add field", "+ Field", "text"))}
        </div>
      );
    }

    return (
      <div className="ui-card ui-form">
        {headerInline && <div className="ui-card-head">{elTok(headerInline, "ui-card-title")}</div>}
        {fieldGrid(flow)}
        {buttons.length > 0 && (
          <div className="ui-form-actions">
            {buttons.map((b) => <Fragment key={b.id}>{btnTok(b)}</Fragment>)}
          </div>
        )}
        {addCluster(
          <>
            {addEl("text-input", "Add field", "+ Field", "text")}
            {addEl("button", "Add button", "+ Button", "text")}
          </>,
        )}
      </div>
    );
  };

  /** A form's (or a wizard step's) fields on twelve tracks: each row takes
   *  the component's column count or its own (data.rowCols on its first
   *  field), and a field's width (data.span, FS-REQ-74) overrides its
   *  one-column share. A row that sets its own count restarts at the first
   *  track. */
  const fieldGrid = (flow: ElementNode[]): ReactNode => {
    const cells = formRows(flow, formColumns(cmp));
    const spanStyle = (i: number): CSSProperties => {
      const { span, rowStart } = cells[i];
      return { gridColumn: rowStart ? `1 / span ${span}` : `span ${span}` };
    };
    return (
      <div className={`ui-form-grid spans${layout === "horizontal" ? " labels-beside" : ""}`}>
        {flow.map((el, i) => {
          if (el.type === "section-heading") return <div key={el.id} className="ui-field ui-form-section" style={spanStyle(i)}>{elTok(el, "ui-h3")}</div>;
          if (el.type === "help-text") return <div key={el.id} className="ui-field" style={spanStyle(i)}>{widget(el)}</div>;
          if (el.type === "spacer") return spacer(el, spanStyle(i));
          return elBox(
            el,
            `ui-field${wideField(el) ? " wide" : ""}`,
            <>
              {el.type !== "checkbox" && el.type !== "toggle" && fieldLabel(el)}
              {fieldWidget(el) ?? widget(el)}
            </>,
            spanStyle(i),
          );
        })}
      </div>
    );
  };

  // -- Wizard -----------------------------------------------------------------

  /** Steps, each owning the fields after it (FS-REQ-89; see wizardSteps).
   *  One step shows at a time: the step holding the selected element while
   *  editing, else the one last clicked (steps switch on a click, in the
   *  editor and in preview alike). */
  const renderWizard = (): ReactNode => {
    const buttons = byType("button");
    const flow = els.filter((e) => e.type !== "button" && e.type !== "header");
    const groups = wizardSteps(flow);
    const selKey = chrome?.selected?.key ?? "";
    const selId = selKey.startsWith("el:") ? selKey.slice(3) : null;
    const holding = selId ? groups.findIndex((g) => g.step?.id === selId || g.fields.some((f) => f.id === selId)) : -1;
    const at = Math.min(holding >= 0 ? holding : wizStep, groups.length - 1);
    const current = groups[at];
    const stepped = groups.length > 1 || !!current.step;
    // "+ Field" lands at the end of the step on screen, not the wizard's end.
    const lastOfStep = current.fields[current.fields.length - 1] ?? current.step;
    const addField = add((e) => e.addElement("text-input", lastOfStep?.id ?? null), "Add field", "+ Field", "text");
    const go = (i: number) => () => setWizStep(i);
    const stepTok = (g: WizardStep<ElementNode>) => (g.step ? elTok(g.step, "") : null);
    const nav = !stepped ? null : shape === "progress" ? (
      <div className="ui-wizard-progress">
        <div className="ui-wizard-progress-meta">
          <span className="ui-muted">Step {at + 1} of {groups.length}</span>
          {stepTok(current)}
        </div>
        <span className="ui-wizard-progress-track" aria-hidden>
          <span style={{ width: `${((at + 1) / groups.length) * 100}%` }} />
        </span>
      </div>
    ) : (
      <ol className={`ui-stepper${shape === "side" ? " side" : ""}`}>
        {groups.map((g, i) => (
          <li key={g.step?.id ?? i} className={`ui-step${i === at ? " active" : i < at ? " done" : ""}`} onClickCapture={go(i)}>
            <span className="ui-step-dot">{i < at ? <CheckIcon /> : i + 1}</span>
            {stepTok(g)}
            {shape !== "side" && i < groups.length - 1 && <span className="ui-step-line" aria-hidden />}
          </li>
        ))}
      </ol>
    );
    const body = (
      <>
        {fieldGrid(current.fields)}
        {buttons.length > 0 && (
          <div className="ui-form-actions">
            {buttons.map((b) => <Fragment key={b.id}>{btnTok(b)}</Fragment>)}
          </div>
        )}
      </>
    );
    return (
      <div className="ui-card ui-form ui-wizard">
        {headerInline && <div className="ui-card-head">{elTok(headerInline, "ui-card-title")}</div>}
        {shape === "side" ? (
          <div className="ui-wizard-side">
            {nav}
            <div className="ui-wizard-body">{body}</div>
          </div>
        ) : (
          <>
            {nav}
            {body}
          </>
        )}
        {addCluster(
          <>
            {addEl("step", "Add step", "+ Step", "text")}
            {addField}
            {addEl("button", "Add button", "+ Button", "text")}
          </>,
        )}
      </div>
    );
  };

  // ── Graph ─────────────────────────────────────────────────────────────────

  const renderGraph = (): ReactNode => {
    const series = byType("series");
    const catAxis = first("category-axis");
    const valueAxis = first("value-axis");
    const legendEl = first("legend");
    const rangeEl = first("range-selector");
    const stats = byType("stat");
    // Each part of the chart exists only while its element does (FS-REQ-66):
    // no header band unless something visible sits in it, and no category
    // labels without a category axis. A pie has no value axis to show.
    const radial = shape === "pie" || shape === "donut";
    // The value axis draws on the plot (ticks + title), not in the header.
    const yAxisEl = !radial ? valueAxis : undefined;

    const head = headerInline || rangeEl ? (
      <div className="ui-card-head">
        {headerInline && elTok(headerInline, "ui-card-title")}
        <div className="ui-row">
          {rangeEl && elTok(rangeEl, "ui-chip sm")}
        </div>
      </div>
    ) : null;

    // Stat tiles: the whole of the "Stat tiles" shape, and a row of tiles
    // above the plot in every other shape — a stat added to a chart must
    // show up, not sit invisibly in the document.
    const kpis =
      stats.length > 0 ? (
        <div className="ui-kpis" style={{ gridTemplateColumns: `repeat(${Math.max(1, stats.length)}, minmax(0, 1fr))` }}>
          {stats.map((el) => {
            const delta = el.data?.delta ?? "";
            return elBox(
              el,
              "ui-card ui-kpi",
              <>
                <div className="ui-kpi-label">{elTok(el, "")}</div>
                <div className="ui-kpi-value">{dataTok(el, "value", "12,408")}</div>
                <div className={`ui-kpi-delta${delta.startsWith("−") || delta.startsWith("-") ? " down" : ""}`}>{dataTok(el, "delta", "+4.2%")}</div>
              </>,
            );
          })}
        </div>
      ) : null;

    if (shape === "stats") {
      return (
        <div className="ui-listwrap">
          {head}
          {kpis ?? <div className="ui-kpis" />}
          {addCluster(addEl("stat", "Add metric", "+ Metric", "text"))}
        </div>
      );
    }

    const categories = splitList(catAxis?.data?.categories);
    const primary = series[0];
    const rawValues = splitList(primary?.data?.values);
    const n = Math.max(categories.length, rawValues.length, 4);
    const values = Array.from({ length: n }, (_, i) => numberOf(rawValues[i] ?? "", CHART_VALUES[i % CHART_VALUES.length]));
    const dataMax = Math.max(1, ...values);
    // With a value axis the plot scales to the axis's rounded top, so the
    // marks line up with its ticks; without one the tallest mark fills it.
    const max = yAxisEl ? niceAxisTop(dataMax) : dataMax;
    const unit = yAxisEl?.data?.unit?.trim() ?? "";
    const yAxis = yAxisEl ? (
      <>
        <div className="ui-chart-y" aria-hidden>
          {[3, 2, 1, 0].map((k) => (
            <span key={k}>{formatTick((max * k) / 3, unit)}</span>
          ))}
        </div>
        <div className="ui-chart-ytitle">
          {elTok(yAxisEl, "")}
          {unit && <> ({dataTok(yAxisEl, "unit", "")})</>}
        </div>
      </>
    ) : null;
    const setSeriesValue = (i: number, t: string) => {
      if (!primary) return;
      const next = Array.from({ length: n }, (_, j) => (j === i ? t.trim() : rawValues[j] ?? String(values[j])));
      edit?.setElementData(primary.id, "values", next.join(", "));
    };
    const setCategory = (i: number, t: string) => {
      if (!catAxis) return;
      const next = Array.from({ length: n }, (_, j) => (j === i ? t.trim() : categories[j] ?? "")).filter((v, j) => v || j < n);
      edit?.setElementData(catAxis.id, "categories", next.join(", "));
    };

    // Tokens inside the plot belong to their axis/series element, so clicking
    // a value or category label selects something the Inspector can act on.
    const seriesTok = (value: Val, sample: string, commit?: (t: string) => void) =>
      tok("", value, sample, commit, undefined, primary ? { key: elKey(primary.id), index: null } : undefined, true);
    const categoryTok = (i: number, sample = `C${i + 1}`) =>
      tok("", categories[i] ?? null, sample, catAxis ? (t) => setCategory(i, t) : undefined, undefined, catAxis ? { key: elKey(catAxis.id), index: null } : undefined, true);

    let plot: ReactNode;
    // No series, no data (FS-REQ-66): the plot keeps its frame — gridlines,
    // and the category labels while that axis exists — but draws no marks,
    // values or slices.
    if (series.length === 0) {
      plot = radial ? (
        <div className="ui-pie-wrap">
          <div className={`ui-pie empty${shape === "donut" ? " donut" : ""}`} />
        </div>
      ) : (
        <div className={`ui-chart${yAxis ? " has-y" : ""}`}>
          <div className="ui-chart-plot">
            <div className="ui-chart-grid" aria-hidden><i /><i /><i /><i /></div>
            {yAxis}
          </div>
          {catAxis && (
            <div className="ui-chart-x">
              {Array.from({ length: n }, (_, i) => (
                <Fragment key={i}>{categoryTok(i)}</Fragment>
              ))}
            </div>
          )}
        </div>
      );
    } else if (shape === "pie" || shape === "donut") {
      const total = values.reduce((a, b) => a + b, 0) || 1;
      let acc = 0;
      const stops = values.map((v, i) => {
        const from = (acc / total) * 100;
        acc += v;
        return `${PIE_COLOURS[i % PIE_COLOURS.length]} ${from}% ${(acc / total) * 100}%`;
      });
      plot = (
        <div className="ui-pie-wrap">
          <div className={`ui-pie${shape === "donut" ? " donut" : ""}`} style={{ background: `conic-gradient(${stops.join(", ")})` }} />
          <div className="ui-pie-legend">
            {values.map((_, i) => (
              <span key={i} className="ui-pie-key">
                <i style={{ background: PIE_COLOURS[i % PIE_COLOURS.length] }} aria-hidden />
                {catAxis && categoryTok(i, `Slice ${i + 1}`)}
                <b>{seriesTok(rawValues[i] ?? null, String(values[i]), primary ? (t) => setSeriesValue(i, t) : undefined)}</b>
              </span>
            ))}
          </div>
        </div>
      );
    } else if (shape === "line" || shape === "area" || shape === "scatter") {
      const pts = (vals: number[]) => vals.map((v, i) => `${(i / Math.max(1, vals.length - 1)) * 100},${40 - (v / max) * 36}`);
      plot = (
        <div className={`ui-chart${yAxis ? " has-y" : ""}`}>
          <div className="ui-chart-plot">
            <div className="ui-chart-grid" aria-hidden><i /><i /><i /><i /></div>
            {yAxis}
            <svg className="ui-chart-svg" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden>
              {series.map((sr, si) => {
                const vals = Array.from({ length: n }, (_, i) => numberOf(splitList(sr.data?.values)[i] ?? "", CHART_VALUES[(i + si * 3) % CHART_VALUES.length]));
                const colour = PIE_COLOURS[si % PIE_COLOURS.length];
                if (shape === "scatter") {
                  return pts(vals).map((p, i) => {
                    const [x, y] = p.split(",");
                    return <circle key={`${sr.id}-${i}`} cx={x} cy={y} r="1.6" fill={colour} />;
                  });
                }
                return (
                  <Fragment key={sr.id}>
                    {shape === "area" && <polygon points={`0,40 ${pts(vals).join(" ")} 100,40`} fill={colour} opacity="0.18" />}
                    <polyline points={pts(vals).join(" ")} fill="none" stroke={colour} strokeWidth="2" vectorEffect="non-scaling-stroke" />
                  </Fragment>
                );
              })}
            </svg>
          </div>
          {catAxis && (
            // Points sit at i/(n-1) across the plot, so each label is placed
            // under its own point rather than in an equal slot.
            <div className="ui-chart-x pts">
              {Array.from({ length: n }, (_, i) => (
                <span key={i} style={{ left: `${(i / Math.max(1, n - 1)) * 100}%` }}>{categoryTok(i)}</span>
              ))}
            </div>
          )}
        </div>
      );
    } else {
      // bar (default). Horizontal bars grow the plot with the number of
      // points, each row carrying its category at the start and its value
      // at the bar's end; vertical bars keep the category row underneath.
      const horiz = layout === "horizontal";
      const longestCategory = Math.max(...Array.from({ length: n }, (_, i) => (categories[i] || `C${i + 1}`).length));
      plot = (
        <div
          className={`ui-chart${horiz ? " horiz" : ""}${horiz && catAxis ? " has-cat" : ""}${yAxis ? " has-y" : ""}`}
          // The category column fits its longest label (11px text, ~6.2px a
          // character, plus the gap before the bars), so short labels like
          // "Jan" don't leave a wide margin. Set as a width rather than left
          // to the layout because the gridlines and value ticks start there too.
          style={horiz && catAxis ? ({ "--cat-w": `${Math.min(160, Math.max(24, Math.ceil(longestCategory * 6.2) + 12))}px` } as CSSProperties) : undefined}
        >
          <div className="ui-chart-plot" style={horiz ? ({ "--rows-h": `${Math.max(170, n * 30)}px` } as CSSProperties) : undefined}>
            <div className="ui-chart-grid" aria-hidden><i /><i /><i /><i /></div>
            {yAxis}
            <div className="ui-chart-bars">
              {values.map((v, i) => {
                const pct = Math.max(2, (v / max) * 100);
                const value = <div className="ui-chart-value">{seriesTok(rawValues[i] ?? null, String(v), primary ? (t) => setSeriesValue(i, t) : undefined)}</div>;
                return horiz ? (
                  <div key={i} className="ui-chart-col">
                    {catAxis && <div className="ui-chart-cat">{categoryTok(i)}</div>}
                    <div className="ui-chart-track" style={{ "--w": `${pct}%` } as CSSProperties}>
                      <div className="ui-chart-bar" style={{ width: `${pct}%` }} />
                      {value}
                    </div>
                  </div>
                ) : (
                  // The value floats just above its bar, so the bar's height
                  // is a true share of the plot (sharing the column squashed
                  // the tallest bars).
                  <div key={i} className="ui-chart-col" style={{ "--h": `${pct}%` } as CSSProperties}>
                    {value}
                    <div className="ui-chart-bar" style={{ height: `${pct}%` }} />
                  </div>
                );
              })}
            </div>
          </div>
          {catAxis && !horiz && (
            <div className="ui-chart-x">
              {Array.from({ length: n }, (_, i) => (
                <Fragment key={i}>{categoryTok(i)}</Fragment>
              ))}
            </div>
          )}
        </div>
      );
    }

    // The legend is a small key inside the plot's top-right corner: one row
    // per series, its colour beside its name (each name edits the series'
    // label). A pie colours its slices, not its series, so its key has no
    // swatches — the slice key beside the pie carries the colours.
    // Lines, areas and dots colour each series; bars draw the first series only.
    const swatch = (si: number): string | null => {
      if (radial) return null;
      if (shape === "line" || shape === "area" || shape === "scatter") return PIE_COLOURS[si % PIE_COLOURS.length];
      return si === 0 ? "var(--wf-fill)" : null;
    };
    const legend =
      legendEl && series.length > 0
        ? elBox(
            legendEl,
            "ui-legend-table",
            <table>
              <tbody>
                {series.map((sr, si) => {
                  const c = swatch(si);
                  return (
                    <tr key={sr.id}>
                      <td className="ui-legend-swatch">{c && <i style={{ background: c }} aria-hidden />}</td>
                      <td>{elTok(sr, "")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>,
          )
        : null;

    return (
      <div className="ui-card ui-graph">
        {head}
        {kpis && <div className="ui-graph-kpis">{kpis}</div>}
        <div className="ui-plot-area">
          {plot}
          {legend}
        </div>
      </div>
    );
  };

  // ── Calendar ──────────────────────────────────────────────────────────────

  const DAY_COLS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const dayIndexOf = (when: string | undefined, fallback: number): number => {
    const m = /mon|tue|wed|thu|fri|sat|sun/i.exec(when ?? "");
    return m ? DAY_COLS.findIndex((d2) => d2.toLowerCase() === m[0].toLowerCase()) : fallback % 7;
  };

  const renderCalendar = (): ReactNode => {
    const events = byType("event");
    const navEl = first("calendar-nav");
    const viewsEl = first("view-switcher");
    const legendEl = first("calendar-legend");
    const compact = layout === "compact";

    const evChip = (ev: ElementNode, withWhen = false) => (
      <Fragment key={ev.id}>
        <span className={`ui-cal-ev ${ev.data?.kind ?? "meeting"}`}>
          {elTok(ev, "")}
          {withWhen && dataTok(ev, "when", "Tue 10:00", "ui-cal-when")}
        </span>
      </Fragment>
    );

    const head = (
      <div className="ui-card-head">
        {headerInline && elTok(headerInline, "ui-card-title")}
        <div className="ui-row">
          {navEl &&
            elBox(
              navEl,
              "ui-cal-nav",
              <>
                <span className="ui-pager-btn" aria-hidden>‹</span>
                <span className="ui-pager-btn" aria-hidden>Today</span>
                <span className="ui-pager-btn" aria-hidden>›</span>
              </>,
            )}
          {text("period", str("period", "March 2026"), "ui-cal-period")}
        </div>
        {viewsEl && (
          <div className="ui-row">
            {elBox(
              viewsEl,
              "ui-tabs sm",
              splitList(viewsEl.data?.views).map((v, i) => (
                <span key={i} className={`ui-tab${sameView(v, shape) ? " active" : ""}`}>{v}</span>
              )),
            )}
          </div>
        )}
      </div>
    );
    const legend = legendEl
      ? elBox(
          legendEl,
          "ui-cal-legend",
          splitList(legendEl.data?.kinds).map((k, i) => (
            <span key={i} className="ui-pie-key"><i className={`ui-cal-dot ${k.toLowerCase()}`} aria-hidden />{k}</span>
          )),
        )
      : null;

    let body: ReactNode;
    if (shape === "day") {
      body = (
        <ul className="ui-agenda">
          {events.map((ev) => (
            <li key={ev.id}>
              {dataTok(ev, "when", "Tue 10:00", "ui-agenda-when")}
              {elTok(ev, "ui-agenda-title")}
              <span className={`ui-cal-dot ${ev.data?.kind ?? "meeting"}`} aria-hidden />
            </li>
          ))}
        </ul>
      );
    } else if (shape === "schedule") {
      const lanes = byType("resource-row");
      const laneList = lanes.length ? lanes : [null];
      body = (
        <div className="ui-schedule">
          {laneList.map((lane, li) => (
            <div key={lane?.id ?? li} className="ui-schedule-lane">
              <span className="ui-schedule-name">{lane ? elTok(lane, "") : null}</span>
              <div className="ui-schedule-track">
                {events.filter((_, i) => i % laneList.length === li).map((ev, i) => (
                  <span key={ev.id} className={`ui-cal-ev bar ${ev.data?.kind ?? "meeting"}`} style={{ marginLeft: `${(i * 18 + dayIndexOf(ev.data?.when, i) * 8) % 45}%` }}>
                    {elTok(ev, "")}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      );
    } else if (shape === "week") {
      body = (
        <div className="ui-cal-week">
          {DAY_COLS.map((d2, ci) => (
            <div key={d2} className="ui-cal-daycol">
              <div className="ui-cal-dayhead">{d2}</div>
              <div className="ui-cal-daybody">
                {events.filter((ev, i) => dayIndexOf(ev.data?.when, i) === ci).map((ev) => evChip(ev, !compact))}
              </div>
            </div>
          ))}
        </div>
      );
    } else {
      // month (default) and mini
      const mini = shape === "mini";
      const cells = Array.from({ length: 35 }, (_, i) => i);
      const byCell = new Map<number, ElementNode[]>();
      events.forEach((ev, i) => {
        const cellIdx = dayIndexOf(ev.data?.when, i) + 7 * (1 + (i % 3));
        byCell.set(cellIdx, [...(byCell.get(cellIdx) ?? []), ev]);
      });
      body = (
        <div className={`ui-cal-grid${mini ? " mini" : ""}`}>
          {DAY_COLS.map((d2) => <div key={d2} className="ui-cal-dayhead">{mini ? d2.slice(0, 1) : d2}</div>)}
          {cells.map((i) => (
            <div key={i} className="ui-cal-cell">
              <span className="ui-cal-date">{i + 1 <= 31 ? i + 1 : ""}</span>
              {mini
                ? byCell.get(i) && <span className="ui-cal-dot meeting" aria-hidden />
                : (byCell.get(i) ?? []).map((ev) => evChip(ev))}
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className={`ui-card ui-cal${compact ? " compact" : ""}${shape === "mini" ? " as-mini" : ""}`}>
        {head}
        {body}
        {legend}
        {addCluster(
          <>
            {addEl("event", "Add event", "+ Event", "text")}
            {shape === "schedule" && addEl("resource-row", "Add resource", "+ Resource", "text")}
          </>,
        )}
      </div>
    );
  };

  // ── Canvas ────────────────────────────────────────────────────────────────

  /** Ctrl/⌘+click on a canvas child: grow or shrink the drag group. The
   *  clicked element becomes the single selection either way; a group of one
   *  collapses back to a plain selection. */
  const toggleCanvasSel = (el: ElementNode) => {
    if (!chrome?.onSelectElement) return;
    if (multi.includes(el.id)) {
      const rest = multi.filter((id) => id !== el.id);
      setMulti(rest.length > 1 ? rest : []);
      if (selectedElKey === elKey(el.id) && rest.length) chrome.onSelectElement(elKey(rest[rest.length - 1]), null);
    } else {
      // Seed the group with whichever canvas child is already selected, so
      // the first Ctrl+click extends rather than replaces.
      const seed = multi.length ? multi : els.filter((x) => elKey(x.id) === selectedElKey).map((x) => x.id);
      if (seed.length) setMulti([...seed, el.id]);
      chrome.onSelectElement(elKey(el.id), null);
    }
  };

  /** Pointer drag anywhere on a canvas child moves it — and, when it belongs
   *  to the Ctrl/⌘ group, every member, rigidly (the delta is clamped so no
   *  member crosses the canvas edge). Movement only begins past a small
   *  threshold, so clicks still select and double-clicks still edit text. */
  const startCanvasDrag = (el: ElementNode) => (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    // Text editing, the toolbar, the resize grip and open menus own their
    // own pointer gestures.
    if ((e.target as HTMLElement).closest(".inline-edit-input, .ui-canvas-tools, .ui-canvas-el-resize, .ui-canvas-el-rotate, .ui-select-menu")) return;
    // Cancelling pointerdown stops the draggable .cmp ancestor from starting
    // a native HTML5 drag (which would pointercancel this gesture midway).
    // click and dblclick still fire, so select and edit are unaffected.
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const group = multi.includes(el.id) ? multi : [el.id];
    const from = new Map<string, { x: number; y: number }>();
    for (const id of group) {
      const member = els.find((x) => x.id === id);
      if (member) from.set(id, { x: numberOf(member.data?.x ?? "16", 16), y: numberOf(member.data?.y ?? "16", 16) });
    }
    if (!from.size) return;
    const minX = Math.min(...[...from.values()].map((p) => p.x));
    const minY = Math.min(...[...from.values()].map((p) => p.y));
    // Screen px per layer px: the stage fit and the canvas's own fit.
    const k = scaleOf(canvasLayer.current);
    let started = false;
    let latest: Record<string, { x: number; y: number }> = {};
    const prevUserSelect = document.body.style.userSelect;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!started) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        started = true;
        // From here the gesture is a drag, not a text selection.
        document.body.style.userSelect = "none";
        window.getSelection()?.removeAllRanges();
        // Dragging an element outside the group selects it alone (the sync
        // effect then clears the group).
        if (!multi.includes(el.id)) chrome?.onSelectElement?.(elKey(el.id), null);
      }
      const cdx = Math.max(Math.round(dx / k), -minX);
      const cdy = Math.max(Math.round(dy / k), -minY);
      latest = {};
      from.forEach((p, id) => {
        latest[id] = { x: p.x + cdx, y: p.y + cdy };
      });
      setDragPos((prev) => ({ ...prev, ...latest }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!started) return;
      document.body.style.userSelect = prevUserSelect;
      // The click this release fires must not reselect or toggle; the flag
      // outlives it by one task at most.
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      });
      setDragPos((prev) => {
        const next = { ...prev };
        from.forEach((_, id) => delete next[id]);
        return next;
      });
      const moves = [...from]
        .filter(([id, p]) => latest[id] && (latest[id].x !== p.x || latest[id].y !== p.y))
        .map(([id]) => ({ id, x: latest[id].x, y: latest[id].y }));
      if (moves.length) edit.moveElementsTo(moves);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
  };

  /** Corner drag on a canvas child or a flow button: sets its width and
   *  height; one commit on release. The starting size is the rendered box,
   *  so the first resize of an auto-sized element feels continuous. */
  /** Turn a canvas element about its centre (FS-REQ-90): the angle follows
   *  the pointer around the centre, snapping to 15 degrees unless Shift is
   *  held; one commit (data.rotate) on release. */
  const startElRotate = (el: ElementNode) => (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const box = (e.currentTarget as HTMLElement).closest(".ui-canvas-el") as HTMLElement | null;
    if (!box) return;
    // The screen rect of a rotated box is its bounding box, whose centre is
    // still the element's centre -- rotation is about the centre.
    const r = box.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const from = rotationOf(el);
    let latest = from;
    const move = (ev: PointerEvent) => {
      // 0 degrees = the handle straight above the centre, clockwise positive.
      const raw = (Math.atan2(ev.clientX - cx, cy - ev.clientY) * 180) / Math.PI;
      const snapped = ev.shiftKey ? Math.round(raw) : Math.round(raw / 15) * 15;
      latest = ((snapped % 360) + 360) % 360;
      setDragRot((s) => ({ ...s, [el.id]: latest }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDragRot((s) => {
        const next = { ...s };
        delete next[el.id];
        return next;
      });
      if (latest !== from) {
        edit.setElementData(el.id, "rotate", latest ? String(latest) : "");
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
  };

  const startElResize = (el: ElementNode) => (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const box = (e.currentTarget as HTMLElement).closest(".ui-canvas-el, .ui-btn") as HTMLElement | null;
    // Layout size (offset*), not the screen rect: a fitted canvas or stage
    // renders the box scaled, and the pointer delta is unscaled by `k` below.
    const fromW = numberOf(el.data?.w ?? "", box?.offsetWidth || 120);
    const fromH = numberOf(el.data?.h ?? "", box?.offsetHeight || 40);
    const k = scaleOf(box);
    const startX = e.clientX;
    const startY = e.clientY;
    let latest = { w: fromW, h: fromH };
    const move = (ev: PointerEvent) => {
      latest = {
        w: Math.max(40, Math.min(2000, Math.round(fromW + (ev.clientX - startX) / k))),
        h: Math.max(24, Math.min(2000, Math.round(fromH + (ev.clientY - startY) / k))),
      };
      setDragSize((s) => ({ ...s, [el.id]: latest }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDragSize((s) => {
        const next = { ...s };
        delete next[el.id];
        return next;
      });
      if (latest.w !== fromW || latest.h !== fromH) {
        edit.resizeElementTo(el.id, latest.w, latest.h);
        // The click that ends a drag lands on whatever is under the pointer
        // (the component, for a flow button) and would select that instead
        // of the element just resized; swallow it.
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
  };

  /** Drag the canvas's bottom edge to set its height; one commit on release. */
  const startCanvasResize = (e: ReactPointerEvent) => {
    if (!edit || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const from = numberOf(scalarOf("height") ?? "", 280);
    // The stored height is in layer px; the box shows it at the fit factor.
    const k = scaleOf(canvasLayer.current);
    let latest = from;
    const move = (ev: PointerEvent) => {
      latest = Math.max(0, Math.min(2000, Math.round(from + (ev.clientY - startY) / k)));
      setLiveHeight(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setLiveHeight(null);
      if (latest !== from) edit.setPropValue("height", String(latest));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
  };

  // Fit the canvas layer to its box. Children are measured in layer space
  // (offset* ignores transforms), so the extent is the design width whatever
  // the current factor; the margin mirrors the leftmost child's, up to 16px.
  useLayoutEffect(() => {
    const box = canvasBox.current;
    const layer = canvasLayer.current;
    if (!box || !layer || canvasGesture || typeof ResizeObserver === "undefined") return;
    const kids = () => [...layer.children].filter((c): c is HTMLElement => c instanceof HTMLElement && c.classList.contains("ui-canvas-el"));
    const measure = () => {
      let right = 0;
      let left = Infinity;
      for (const c of kids()) {
        right = Math.max(right, c.offsetLeft + c.offsetWidth);
        left = Math.min(left, c.offsetLeft);
      }
      const need = right + (Number.isFinite(left) ? Math.min(left, 16) : 0);
      const avail = box.clientWidth;
      const next = avail > 0 && need > avail ? Math.floor((avail / need) * 1000) / 1000 : 1;
      setCanvasFit((prev) => (Math.abs(prev - next) < 0.002 ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    for (const c of kids()) ro.observe(c);
    return () => ro.disconnect();
  }, [cmp.type, cmp.elements, canvasGesture]);

  const renderCanvas = (): ReactNode => {
    // "float" sizes like "fill" (the .cmp wrapper overlays the region; see
    // .cmp.float in the stylesheet) — no fixed height, no resize bar. A
    // generic box height (props.h, set by the component's resize grips)
    // sizes the wrapper instead, so the drawing area turns elastic inside
    // it the same way.
    const fill = layout === "fill" || layout === "float" || numberOf(scalarOf("h") ?? "", 0) > 0;
    const height = liveHeight ?? numberOf(scalarOf("height") ?? "", 280);
    // The drawing area's own background would otherwise sit over the cmp
    // wrapper's user-set colour; backgroundColor (not the shorthand) keeps
    // the grid shape's dot pattern.
    const bg = scalarOf("bg");
    // A fixed-height canvas shrinks with its fit, so a scaled-down drawing
    // leaves no empty band beneath it; the layer keeps the design height.
    const fit = canvasFit;
    return (
      <div className={`ui-canvas-wrap${fill ? " fill" : ""}`}>
        <div
          ref={canvasBox}
          className={`ui-canvas ${shape}${fill ? " fill" : ""}`}
          style={{ ...(fill ? undefined : { height: Math.round(height * fit) }), ...(bg ? { backgroundColor: bg } : undefined) }}
        >
          <div
            ref={canvasLayer}
            className="ui-canvas-layer"
            style={fit < 1 ? { width: `${100 / fit}%`, height: `${100 / fit}%`, transform: `scale(${fit})` } : undefined}
          >
          {els.map((el) => {
            const live = dragPos[el.id];
            const liveSize = dragSize[el.id];
            const x = live?.x ?? numberOf(el.data?.x ?? "16", 16);
            const y = live?.y ?? numberOf(el.data?.y ?? "16", 16);
            const w = liveSize?.w ?? (el.data?.w ? numberOf(el.data.w, 0) : null);
            const h = liveSize?.h ?? (el.data?.h ? numberOf(el.data.h, 0) : null);
            const selected = chrome?.selected?.key === elKey(el.id);
            // Basic shapes turn their own geometry and keep their text
            // upright (see rotation); every other element turns whole.
            const turn = ELEMENT_GROUP_OF[el.type] === "basic" ? 0 : dragRot[el.id] ?? rotationOf(el);
            const cls = [
              "ui-canvas-el",
              edit ? "movable" : "",
              selected ? "selected" : "",
              multi.includes(el.id) && !selected ? "grouped" : "",
              live || liveSize ? "dragging" : "",
              w || h ? "sized" : "",
              // The toolbar sits above the element; near the canvas top that
              // would be clipped (overflow: hidden), so it flips below.
              y < 30 ? "tools-below" : "",
            ].filter(Boolean).join(" ");
            return (
              <div
                key={el.id}
                className={cls}
                style={{ left: x, top: y, width: w ?? undefined, height: h ?? undefined, transform: turn ? `rotate(${turn}deg)` : undefined }}
                onPointerDown={edit ? startCanvasDrag(el) : undefined}
                // Capture phase: it must run before the text tokens' own
                // click handlers (which stop propagation), so Ctrl+click on
                // a label still reaches the group logic.
                onClickCapture={
                  chrome?.onSelectElement
                    ? (e) => {
                        if (suppressClick.current) {
                          e.preventDefault();
                          e.stopPropagation();
                          return;
                        }
                        if ((e.target as HTMLElement).closest(".ui-canvas-tools, .ui-canvas-el-resize, .ui-canvas-el-rotate")) return;
                        if (e.ctrlKey || e.metaKey) {
                          e.preventDefault();
                          e.stopPropagation();
                          toggleCanvasSel(el);
                        } else if (multi.length) {
                          // A plain click collapses the group to the clicked
                          // element; the bubble handlers do the selecting.
                          setMulti([]);
                        }
                      }
                    : undefined
                }
                onClick={
                  chrome?.onSelectElement
                    ? (e) => {
                        e.stopPropagation();
                        chrome.onSelectElement!(elKey(el.id), null);
                      }
                    : undefined
                }
              >
                {edit && (
                  <span className="ui-canvas-tools">
                    <button
                      type="button"
                      className="ui-canvas-x"
                      title="Remove"
                      aria-label={`Remove ${el.label || el.type}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        edit.removeElement(el.id);
                      }}
                    >
                      ×
                    </button>
                  </span>
                )}
                {widget(el, "canvas")}
                {edit && (
                  <button
                    type="button"
                    className="ui-canvas-el-rotate"
                    title="Drag to rotate (Shift: free angle)"
                    aria-label={`Rotate ${el.label || el.type}`}
                    onPointerDown={startElRotate(el)}
                  />
                )}
                {edit && (
                  <button
                    type="button"
                    className="ui-canvas-el-resize"
                    title="Drag to resize"
                    aria-label={`Resize ${el.label || el.type}`}
                    onPointerDown={startElResize(el)}
                  />
                )}
              </div>
            );
          })}
          {els.length === 0 && <div className="ui-canvas-hint">{edit ? "Add elements from the library's Elements tab" : null}</div>}
          </div>
        </div>
        {edit && !fill && (
          <div className="ui-canvas-resize" title="Drag to resize" onPointerDown={startCanvasResize}>
            <span aria-hidden />
          </div>
        )}
      </div>
    );
  };

  const body = ((): ReactNode => {
    switch (cmp.type) {
      case "navbar": return renderNavbar();
      case "list": return renderList();
      case "form": return renderForm();
      case "wizard": return renderWizard();
      case "graph": return renderGraph();
      case "canvas": return renderCanvas();
      case "calendar": return renderCalendar();

      case "custom":
      case "editable-component": {
        const def = defs.find((x) => x.id === cmp.customId);
        if (def) return <CustomSchematic def={def} />;
        return (
          <div className="ui-card ui-custom-empty">
            <div className="ui-h3">{title}</div>
            <p className="ui-p">
              {cmp.type === "custom"
                ? `The component definition "${cmp.customId ?? "?"}" no longer exists.`
                : edit
                  ? "This component has no structure yet. Double-click it, or use the pencil control, to build one."
                  : "This component has no structure yet."}
            </p>
          </div>
        );
      }
      default:
        return (
          <div className="ui-card ui-custom-empty">
            <div className="ui-h3">{title}</div>
            <p className="ui-p">No renderer for “{cmp.type}” yet.</p>
          </div>
        );
    }
  })();

  // A header placed "above" sits on its own line over the component — and a
  // list's buttons placed "above" share that line, on their chosen side.
  const aboveTitle = headerEl && !headerInline ? headerEl : null;
  const aboveButtons = cmp.type === "list" ? byType("button").filter((b) => b.data?.placement === "above") : [];
  const rowDelControl =
    rowHover && addHost && edit
      ? createPortal(
          <div
            className="ui-row-del"
            style={{ top: rowHover.top }}
            onPointerEnter={() => {
              window.clearTimeout(rowHideTimer.current);
              rowHoverEl.current?.setAttribute("data-row-del-hot", "");
            }}
            onPointerLeave={() => {
              rowHoverEl.current?.removeAttribute("data-row-del-hot");
              rowHideTimer.current = window.setTimeout(() => setRowHover(null), 300);
            }}
          >
            <button
              type="button"
              className="ui-add"
              title={`Delete ${rowHover.noun}`}
              aria-label={`Delete ${rowHover.noun} ${rowHover.ri + 1}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                rowHoverEl.current?.removeAttribute("data-row-del-hot");
                rowHoverEl.current = null;
                setRowHover(null);
                edit.removeRow(rowHover.ri, shownRows.current());
              }}
            >
              ×
            </button>
          </div>,
          addHost,
        )
      : null;
  if (aboveTitle || aboveButtons.length) {
    return (
      <div className="ui-headed">
        <div className="ui-headed-bar">
          {aboveTitle && elTok(aboveTitle, "ui-card-title")}
          {listSides(aboveButtons, true)}
        </div>
        {body}
        {rowDelControl}
      </div>
    );
  }
  // Always the same wrapper, so the control coming and going never remounts the body.
  return (
    <>
      {body}
      {rowDelControl}
    </>
  );
}

const sameView = (view: string, shape: string): boolean => view.trim().toLowerCase().startsWith(shape === "day" ? "day" : shape);

const initialsOf = (name: string): string => {
  const trimmed = name.trim();
  if (/^[A-Z]{2}$/.test(trimmed)) return trimmed;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.length ? parts.slice(0, 2).map((p) => p[0]!.toUpperCase()).join("") : "?";
};

/** Inline style from freeform style keys (element `data`, component/region
 *  `props`): background, text colour, web-safe font, capitalisation. The
 *  background also overrides the --panel token so carded UI inside follows
 *  the colour; the text colour likewise overrides the text tokens so dim and
 *  muted spans (labels, placeholders, captions) follow rather than keeping
 *  their own greys; the font overrides --font-display so headings and
 *  buttons follow too. */
export function styleData(d: Record<string, unknown> | undefined): CSSProperties | undefined {
  if (!d) return undefined;
  const s: Record<string, unknown> = {};
  if (typeof d.bg === "string" && d.bg) {
    s.background = d.bg;
    s["--panel"] = d.bg;
    s["--panel-2"] = d.bg;
  }
  if (typeof d.fg === "string" && d.fg) {
    s.color = d.fg;
    s["--text"] = d.fg;
    s["--text-dim"] = d.fg;
    s["--text-mute"] = d.fg;
  }
  const stack = typeof d.font === "string" ? fontStack(d.font) : undefined;
  if (stack) {
    s.fontFamily = stack;
    s["--font-display"] = stack;
  }
  if (d.caps === "caps") s.textTransform = "uppercase";
  else if (d.caps === "lower") s.textTransform = "none";
  // Text emphasis toggles: each key is "1" while on.
  if (d.bold === "1") s.fontWeight = 700;
  if (d.italic === "1") s.fontStyle = "italic";
  const deco = [d.underline === "1" && "underline", d.strike === "1" && "line-through"].filter(Boolean).join(" ");
  if (deco) s.textDecoration = deco;
  return Object.keys(s).length ? (s as CSSProperties) : undefined;
}

/** A value axis's top: the data maximum rounded up so three equal steps land
 *  on round numbers (1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 × a power of ten each,
 *  fine enough that the top stays close to the data). */
export function niceAxisTop(dataMax: number): number {
  const raw = Math.max(dataMax, 1e-9) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  const step = ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8].find((k) => n <= k + 1e-9) ?? 10) * mag;
  return Number((step * 3).toPrecision(12));
}

const formatTick = (v: number, unit: string): string => {
  const n = v.toLocaleString("en-GB", { maximumFractionDigits: 2 });
  if (!unit) return n;
  // A short currency-style unit leads (£1,200); anything else follows (40 ms).
  return /^[£$€¥]$/.test(unit) ? `${unit}${n}` : unit === "%" ? `${n}%` : `${n} ${unit}`;
};

/** Small deterministic hash so two same-kind columns show different samples. */
function hashOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff;
  return h % 4;
}
