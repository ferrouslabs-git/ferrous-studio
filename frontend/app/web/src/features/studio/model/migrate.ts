// Read-time migration of pre-restructure components to the Components +
// Elements model. Runs inside normalizePage on an immer draft; idempotent —
// a component with a `shape` is already migrated and is left alone. Nothing
// is persisted here: the converted form reaches the server lazily, the next
// time the user edits that component (the diff then emits whole-key sets).
//
// The fold (user decision): tabs & breadcrumb → nav bar shapes; stepper &
// action rows → form; KPI row → graph stat tiles; filters & activity feed →
// list; the sidenavs → nav bar layout "vertical". Hero, detail, empty, main,
// modal and footer were withdrawn from the vocabulary altogether
// (2026-09-03), so nothing migrates to them — normalizePage drops any
// instance still stored (see RETIRED_TYPES).
import { anyElementMeta, COMPONENTS, elementMeta, ElementSeed, ElementTypeMeta, RENAMED_ELEMENT_DATA, RETIRED_ELEMENTS } from "../catalog";
import type { LinksProp } from "./actions";
import { byPos, posAtIndex, reposition } from "./positions";
import { makeElement } from "./regions";
import { ComponentNode, ElementNode, LinkTarget } from "./types";

const s = (v: unknown, fallback = ""): string => (v == null ? fallback : String(v));
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (x == null ? "" : String(x))) : []);

/** Column-kind guessing for migrated lists. Conservative: `text` unless the
 *  header or every sample clearly says otherwise. */
export function guessColumnKind(header: string, samples: string[]): string {
  const h = header.trim().toLowerCase();
  const filled = samples.map((v) => v.trim()).filter(Boolean);
  const every = (re: RegExp) => filled.length > 0 && filled.every((v) => re.test(v));
  if (/e-?mail/.test(h) || every(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)) return "email";
  if (/^(status|state)$/.test(h) || every(/^(active|inactive|pending|invited|disabled|enabled|archived)$/i)) return "status";
  if (/date|joined|created|updated|birth/.test(h) || every(/^\d{1,2} \w{3} \d{4}$|^\w{3} \d{1,2}, \d{4}$|^\d{4}-\d{2}-\d{2}$/)) return "date";
  if (/time|when/.test(h) || every(/\b(ago|am|pm)\b|^\d{1,2}:\d{2}/i)) return "time";
  if (every(/^[£$€]/)) return "currency";
  if (every(/^-?[\d,.]+%$/)) return "percentage";
  if (filled.length > 0 && every(/^-?[\d,.]+$/)) return "number";
  return "text";
}

/** Form-field kind guessing, ported from the old renderer's heuristics. */
function fieldSeed(label: string): ElementSeed {
  const k = label.toLowerCase();
  if (/e-?mail/.test(k)) return { type: "text-input", label, data: { kind: "email" } };
  if (/note|desc|bio|comment|message|summary/.test(k)) return { type: "text-area", label };
  if (/avatar|image|photo|logo|file|upload|attachment/.test(k)) return { type: "file-upload", label };
  if (/role|team|status|type|plan|country|region|category|owner|assign|department/.test(k)) return { type: "select", label };
  return { type: "text-input", label };
}

interface Ctx {
  cmp: ComponentNode;
  props: Record<string, unknown>;
  oldLinks: LinksProp;
  newLinks: Record<string, LinkTarget>;
  elements: ElementNode[];
}

/** Append one element (dropping seeds the new vocabulary rejects) and carry
 *  a legacy link across to the element's `el:` key. */
function put(ctx: Ctx, seed: ElementSeed, link?: LinkTarget | null): ElementNode | null {
  const node = makeElement(ctx.cmp.type, seed, false);
  if (!node) return null;
  ctx.elements.push(node);
  if (link) ctx.newLinks[`el:${node.id}`] = link;
  return node;
}

const linkAt = (ctx: Ctx, key: string, index: number): LinkTarget | null => {
  const entry = ctx.oldLinks[key];
  return Array.isArray(entry) ? (entry[index] ?? null) : null;
};
const scalarLink = (ctx: Ctx, key: string): LinkTarget | null => {
  const entry = ctx.oldLinks[key];
  return entry && !Array.isArray(entry) ? entry : null;
};

/** items[] → one element per entry via `seedFor`, links carried by index. */
function putItems(ctx: Ctx, key: string, items: string[], seedFor: (label: string, i: number) => ElementSeed): void {
  items.forEach((label, i) => {
    if (label) put(ctx, seedFor(label, i), linkAt(ctx, key, i));
  });
}

function navChrome(ctx: Ctx): void {
  if (ctx.props.searchPlaceholder != null) put(ctx, { type: "search", label: s(ctx.props.searchPlaceholder, "Search…") });
  if (ctx.props.ctaText != null) put(ctx, { type: "button", label: s(ctx.props.ctaText, "Get started") }, scalarLink(ctx, "ctaText"));
  if (ctx.props.avatar != null || ctx.props.userName != null) {
    put(ctx, {
      type: "avatar",
      label: s(ctx.props.avatar, "AL"),
      data: { name: s(ctx.props.userName, "Ada Lovelace"), role: s(ctx.props.userRole, "Administrator") },
    });
  }
}

const asNavbar = (shape: string, layout: string) => (ctx: Ctx) => {
  ctx.cmp.type = "navbar";
  ctx.cmp.shape = shape;
  ctx.cmp.layout = layout;
  if (ctx.props.brand != null) put(ctx, { type: "brand", label: s(ctx.props.brand, "Acme") }, scalarLink(ctx, "brand"));
  if (ctx.props.workspace != null) put(ctx, { type: "workspace-switcher", label: s(ctx.props.workspace) });
  if (layout === "vertical" && ctx.props.sectionTitle != null) put(ctx, { type: "group-heading", label: s(ctx.props.sectionTitle) });
  const groups = ctx.props.groups;
  if (Array.isArray(groups)) {
    ctx.cmp.shape = "grouped";
    groups.forEach((g, gi) => {
      const group = g as { title?: string; items?: unknown };
      if (group.title) put(ctx, { type: "group-heading", label: s(group.title) });
      arr(group.items).forEach((label, i) => {
        if (label) put(ctx, { type: "nav-item", label }, linkAt(ctx, `groups.${gi}.items`, i));
      });
    });
  }
  putItems(ctx, "items", arr(ctx.props.items), (label) => ({ type: "nav-item", label }));
  navChrome(ctx);
  consume(ctx, ["brand", "items", "groups", "searchPlaceholder", "ctaText", "avatar", "userName", "userRole", "sectionTitle", "workspaceTitle", "workspace", "accountTitle"]);
};

function consume(ctx: Ctx, keys: string[]): void {
  for (const key of keys) delete ctx.props[key];
}

const asForm = (shape: string) => (ctx: Ctx) => {
  // A legacy stepper is a wizard, a component of its own (FS-REQ-89).
  ctx.cmp.type = shape === "wizard" ? "wizard" : "form";
  ctx.cmp.shape = shape === "wizard" ? "steps" : shape;
  // Old forms rendered two columns; keep the look after migration.
  ctx.cmp.layout = shape === "simple" ? "two-column" : "one-column";
  const items = arr(ctx.props.items);
  if (shape === "wizard") putItems(ctx, "items", items, (label) => ({ type: "step", label }));
  else if (shape === "inline") putItems(ctx, "items", items, (label, i) => ({ type: "button", label, data: { style: i === items.length - 1 ? "primary" : "secondary" } }));
  else putItems(ctx, "items", items, (label) => fieldSeed(label));
  if (ctx.props.cancelText != null) put(ctx, { type: "button", label: s(ctx.props.cancelText, "Cancel"), data: { style: "secondary" } }, scalarLink(ctx, "cancelText"));
  if (ctx.props.submitText != null) put(ctx, { type: "button", label: s(ctx.props.submitText, "Save"), data: { style: "primary" } }, scalarLink(ctx, "submitText"));
  consume(ctx, ["items", "cancelText", "submitText"]);
};

/** Legacy filter panel: selects + buttons, closest to a simple form. */
function asFilterPanel(ctx: Ctx): void {
  ctx.cmp.type = "form";
  ctx.cmp.shape = "simple";
  ctx.cmp.layout = "one-column";
  putItems(ctx, "items", arr(ctx.props.items), (label) => ({ type: "select", label, data: { options: `Any ${label.toLowerCase()}` } }));
  const buttons = arr(ctx.props.buttons);
  buttons.forEach((label, i) => {
    if (label) put(ctx, { type: "button", label, data: { style: i === buttons.length - 1 ? "primary" : "secondary" } }, linkAt(ctx, "buttons", i));
  });
  consume(ctx, ["items", "buttons", "resetText"]);
}

const MIGRATIONS: Record<string, (ctx: Ctx) => void> = {
  navbar: asNavbar("plain", "horizontal"),
  "nav-basic": asNavbar("plain", "horizontal"),
  "nav-search": asNavbar("plain", "horizontal"),
  "nav-cta": asNavbar("plain", "horizontal"),
  // Old sidenavs drew icon + label; "icons" keeps that look.
  sidebar: asNavbar("icons", "vertical"),
  "sidenav-simple": asNavbar("icons", "vertical"),
  "sidenav-grouped": asNavbar("grouped", "vertical"),
  "sidenav-workspace": asNavbar("icons", "vertical"),
  tabs: asNavbar("tabs", "horizontal"),
  breadcrumb: asNavbar("breadcrumb", "horizontal"),

  list(ctx) {
    ctx.cmp.shape = "table";
    ctx.cmp.layout = "vertical";
    const columns = arr(ctx.props.columns);
    const oldRows = Array.isArray(ctx.props.rows) ? (ctx.props.rows as unknown[][]) : [];
    put(ctx, { type: "column-header" });
    const colIds: (string | null)[] = columns.map((header, ci) => {
      const samples = oldRows.map((row) => s(Array.isArray(row) ? row[ci] : ""));
      const node = put(ctx, { type: "column", label: header || `Column ${ci + 1}`, data: { kind: guessColumnKind(header, samples) } });
      return node?.id ?? null;
    });
    ctx.props.rows = oldRows.map((row) => {
      const record: Record<string, string> = {};
      colIds.forEach((id, ci) => {
        const v = s(Array.isArray(row) ? row[ci] : "");
        if (id && v) record[id] = v;
      });
      return record;
    });
    if (ctx.props.searchPlaceholder != null) put(ctx, { type: "search", label: s(ctx.props.searchPlaceholder, "Search…") });
    consume(ctx, ["columns", "searchPlaceholder"]);
  },

  filters(ctx) {
    ctx.cmp.type = "list";
    ctx.cmp.shape = "rows";
    ctx.cmp.layout = "vertical";
    if (ctx.props.searchPlaceholder != null) put(ctx, { type: "search", label: s(ctx.props.searchPlaceholder, "Search…") });
    putItems(ctx, "items", arr(ctx.props.items).filter((v) => !/^(clear|reset)$/i.test(v.trim())), (label) => ({ type: "select", label }));
    delete ctx.props.rows;
    consume(ctx, ["items", "searchPlaceholder"]);
  },

  "rightpanel-activity"(ctx) {
    ctx.cmp.type = "list";
    ctx.cmp.shape = "feed";
    ctx.cmp.layout = "vertical";
    const events = arr(ctx.props.items);
    const times = arr(ctx.props.times);
    const people = arr(ctx.props.avatars);
    const eventCol = put(ctx, { type: "column", label: "Event", data: { kind: "text" } });
    const personCol = people.length ? put(ctx, { type: "column", label: "Who", data: { kind: "person" } }) : null;
    const whenCol = put(ctx, { type: "column", label: "When", data: { kind: "time" } });
    ctx.props.rows = events.map((event, i) => {
      const record: Record<string, string> = {};
      if (eventCol && event) record[eventCol.id] = event;
      if (personCol && people[i]) record[personCol.id] = people[i];
      if (whenCol && times[i]) record[whenCol.id] = times[i];
      return record;
    });
    consume(ctx, ["items", "times", "avatars"]);
  },

  chart(ctx) {
    ctx.cmp.type = "graph";
    ctx.cmp.shape = "bar";
    ctx.cmp.layout = "vertical";
    const categories = arr(ctx.props.items);
    const values = arr(ctx.props.values);
    put(ctx, { type: "series", label: "Series", data: { values: values.join(", ") } });
    if (categories.length) put(ctx, { type: "category-axis", data: { categories: categories.join(", ") } });
    if (ctx.props.rangeText != null) put(ctx, { type: "range-selector", label: s(ctx.props.rangeText, "Last 12 months") });
    consume(ctx, ["items", "values", "rangeText"]);
  },

  kpi(ctx) {
    ctx.cmp.type = "graph";
    ctx.cmp.shape = "stats";
    ctx.cmp.layout = "vertical";
    const values = arr(ctx.props.values);
    const deltas = arr(ctx.props.deltas);
    putItems(ctx, "items", arr(ctx.props.items), (label, i) => ({
      type: "stat",
      label,
      data: { value: values[i] ?? "", delta: deltas[i] ?? "" },
    }));
    consume(ctx, ["items", "values", "deltas"]);
  },

  form: asForm("simple"),
  stepper: asForm("wizard"),
  actions: asForm("inline"),
  "rightpanel-filters": asFilterPanel,
};

/** Component types whose header moved from the `title` prop to an element. */
const HEADER_HOSTS = new Set(["list", "form", "wizard", "graph", "calendar"]);

/** Header prop → element (2026-09): the title of a list/form/graph/calendar
 *  became a max-1 `header` element so it styles and places like any other
 *  element. An unset `props.title` becomes a header from the label (the old
 *  render-time fallback); a set one keeps its text and carries its link to
 *  the element key. `props.title === ""` is the tombstone removeElement
 *  leaves — the header was deliberately removed, so nothing is resurrected.
 *  Runs on every read (already-migrated docs pass through); idempotent. */
function migrateHeader(cmp: ComponentNode): void {
  if (!HEADER_HOSTS.has(cmp.type)) return;
  if (cmp.elements?.some((e) => e.type === "header")) {
    // The element is authoritative; a stale scalar title just goes.
    if (cmp.props && "title" in cmp.props) delete cmp.props.title;
    return;
  }
  const raw = cmp.props?.title;
  if (raw === "") return; // tombstone: the header was removed (or hidden)
  const node = makeElement(cmp.type, { type: "header", label: raw == null ? cmp.label : String(raw) }, false);
  if (!node) return;
  const list = (cmp.elements ??= []);
  node.pos = posAtIndex(byPos(list), 0);
  list.push(node);
  if (cmp.props) {
    delete cmp.props.title;
    // A link set on the old scalar token follows the header to its element key.
    const links = cmp.props.links as LinksProp | undefined;
    const entry = links?.title;
    if (links && entry && !Array.isArray(entry)) {
      links[`el:${node.id}`] = entry;
      delete links.title;
    }
  }
}

/** Drop `el:` links whose element is no longer on the component. Nothing can
 *  address such a link again (its key is the element's id), so it is dead
 *  weight — and a stale-record commit once managed to persist the link while
 *  losing its element, so stored documents do carry them. Catalogue
 *  components only: custom blocks keep their element model in their
 *  definition, not on the instance. */
function pruneDanglingLinks(cmp: ComponentNode): void {
  if (!COMPONENTS[cmp.type]) return;
  const links = cmp.props?.links as LinksProp | undefined;
  if (!links) return;
  for (const key of Object.keys(links)) {
    if (!key.startsWith("el:")) continue;
    const id = key.slice("el:".length);
    if (!cmp.elements?.some((e) => e.id === id)) delete links[key];
  }
  if (!Object.keys(links).length) delete cmp.props!.links;
}

/** The data keys a shape owns: its fields, plus variant/fill where offered.
 *  Placement and styling keys (x, y, w, h, bg, font…) belong to no shape and
 *  always travel with the element. */
const ownDataKeys = (meta: ElementTypeMeta | null): Set<string> =>
  new Set([
    ...(meta?.dataFields.map((f) => f.key) ?? []),
    ...(meta?.variantable ? ["variant"] : []),
    ...(meta?.fillable ? ["fill"] : []),
  ]);

/** A comma list's first entry (or an imported array's): a renamed list value
 *  lands in a single-value field. */
const firstOfList = (v: unknown): string =>
  Array.isArray(v) ? String(v[0] ?? "").trim() : String(v ?? "").split(",")[0].trim();

/** FS-REQ-84, on every read (idempotent; mirrored by the backend importer
 *  from catalog.json): the corner treatment moves from `data.shape` to
 *  `data.variant`, and an element of a shape its host withdrew becomes the
 *  shape RETIRED_ELEMENTS maps it to — keeping its id, label, position,
 *  styling and links. Mutates `el`; false means drop it (no sensible
 *  mapping). */
export function remapElement(hostType: string, el: ElementNode): boolean {
  if (el.data) {
    for (const [from, to] of Object.entries(RENAMED_ELEMENT_DATA)) {
      if (!(from in el.data)) continue;
      if (!(to in el.data)) el.data[to] = el.data[from];
      delete el.data[from];
    }
  }
  const retired = RETIRED_ELEMENTS[hostType];
  if (!retired || !Object.prototype.hasOwnProperty.call(retired, el.type)) return true;
  const remap = retired[el.type];
  const to = remap ? elementMeta(hostType, remap.type) : null;
  if (!remap || !to) return false;
  const fromKeys = ownDataKeys(anyElementMeta(el.type));
  const toKeys = ownDataKeys(to);
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(el.data ?? {})) {
    const renamed = remap.rename?.[key];
    if (renamed) data[renamed] = firstOfList(value);
    else if (!fromKeys.has(key) || toKeys.has(key)) data[key] = value;
  }
  Object.assign(data, remap.data);
  for (const [key, value] of Object.entries(data)) if (value === "") delete data[key];
  el.type = remap.type;
  if (Object.keys(data).length) el.data = data;
  else delete el.data;
  return true;
}

function migrateElements(cmp: ComponentNode): void {
  if (!COMPONENTS[cmp.type] || !cmp.elements?.length) return;
  const kept = cmp.elements.filter((el) => remapElement(cmp.type, el));
  if (kept.length !== cmp.elements.length) cmp.elements = kept;
}

/** Convert one component in place. Safe to call on anything: already-migrated
 *  components (shape set), custom blocks and unknown types are left alone. */
export function migrateComponent(cmp: ComponentNode): void {
  // Shape rename (2026-09): the navbar's "links" shape became the
  // orientation-neutral "plain"; vertical rails rendered icons back then, so
  // they map to "icons" to keep their look. Runs even on migrated docs.
  if (cmp.type === "navbar" && cmp.shape === "links") {
    cmp.shape = cmp.layout === "vertical" ? "icons" : "plain";
  }
  if (cmp.shape === undefined) migrateShapeless(cmp);
  // A Fill canvas once kept a box height from its resize grips (2026-12),
  // which pinned it while the Inspector still said "Fill region". Fill wins.
  if (cmp.type === "canvas" && cmp.layout === "fill" && cmp.props) {
    delete cmp.props.h;
    if (!Object.keys(cmp.props).length) delete cmp.props;
  }
  // A wizard was a form shape until it became its own component (FS-REQ-89):
  // the type changes and its steps, fields and buttons carry straight over.
  // Before migrateElements, which drops steps from any form.
  if (cmp.type === "form" && cmp.shape === "wizard") {
    cmp.type = "wizard";
    cmp.shape = "steps";
    // The retired two-column layout carries over as the Columns control.
    if (cmp.layout === "two-column") {
      const props = (cmp.props ??= {});
      if (props.columns == null) props.columns = "2";
    }
    if (cmp.layout !== "horizontal") cmp.layout = "one-column";
    gatherLegacySteps(cmp);
  }
  // The form's "two-column" layout became the Columns control (2026-11):
  // labels sit above again and the column count moves to props.columns.
  if (cmp.type === "form" && cmp.layout === "two-column") {
    cmp.layout = "one-column";
    const props = (cmp.props ??= {});
    if (props.columns == null) props.columns = "2";
  }
  migrateHeader(cmp);
  migrateElements(cmp);
  // After the header and element migrations: a header element minted above
  // must exist, and a dropped element must be gone, before links are judged.
  pruneDanglingLinks(cmp);
}

/** A wizard-shaped form listed all its steps first and every field after
 *  them, all on show under the first step. Steps now own the fields that
 *  follow them, which would leave every field under the last step and the
 *  first one empty; so when the steps run together ahead of the fields, the
 *  later steps move after the fields. The first step then holds what the
 *  form showed, and the others start empty. */
function gatherLegacySteps(cmp: ComponentNode): void {
  const sorted = byPos(cmp.elements ?? []);
  const flow = sorted.filter((e) => e.type !== "header" && e.type !== "button");
  const firstStep = flow.findIndex((e) => e.type === "step");
  if (firstStep < 0) return;
  let end = firstStep;
  while (end < flow.length && flow[end].type === "step") end += 1;
  const later = flow.slice(firstStep + 1, end);
  const stepsAfterFields = flow.slice(end).some((e) => e.type === "step");
  if (!later.length || end === flow.length || stepsAfterFields) return;
  const moved = new Set(later);
  const lastField = flow[flow.length - 1];
  const ordered: ElementNode[] = [];
  for (const el of sorted) {
    if (moved.has(el)) continue;
    ordered.push(el);
    if (el === lastField) ordered.push(...later);
  }
  reposition(ordered);
  cmp.elements = ordered;
}

function migrateShapeless(cmp: ComponentNode): void {
  const migrate = MIGRATIONS[cmp.type];
  const meta = COMPONENTS[cmp.type];
  if (!migrate && !meta) return;

  const props = (cmp.props ??= {});
  const oldLinks = (props.links as LinksProp | undefined) ?? {};
  const ctx: Ctx = { cmp, props, oldLinks, newLinks: {}, elements: [] };

  if (migrate) migrate(ctx);
  else {
    // A new-model type stored without shape: mint the defaults.
    cmp.shape = meta!.defaultShape;
    if (meta!.defaultLayout) cmp.layout = meta!.defaultLayout;
  }
  if (COMPONENTS[cmp.type] && !cmp.layout && COMPONENTS[cmp.type].defaultLayout) {
    cmp.layout = COMPONENTS[cmp.type].defaultLayout;
  }

  if (ctx.elements.length) {
    reposition(ctx.elements);
    cmp.elements = ctx.elements;
  }
  // Only scalar link targets survive on prop keys; index-aligned arrays were
  // re-keyed to `el:` addresses above.
  const survivors: Record<string, LinkTarget> = { ...ctx.newLinks };
  for (const [key, entry] of Object.entries(oldLinks)) {
    if (entry && !Array.isArray(entry) && key in props) survivors[key] = entry;
  }
  if (Object.keys(survivors).length) props.links = survivors;
  else delete props.links;
  if (!Object.keys(props).length) delete cmp.props;
}
