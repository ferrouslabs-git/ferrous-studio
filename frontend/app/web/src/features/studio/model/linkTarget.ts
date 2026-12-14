// The two-stage link: an element's link is chosen as WHERE it opens (the
// target — a region of the composition on the canvas, the whole screen, or
// an overlay) and then WHAT opens there (a new blank page, or an existing
// page or region). Stored, it is still one LinkTarget: an existing page that
// is not already placed in the chosen region carries the region as `into`
// (model/linkHost.ts), so nothing about the page itself moves.
//
// Pages and regions are numbered so they can be found and searched: a page
// is P12 (unique in the project), a region P12.3 (region 3 of page 12).
import type { ProjectPageSummary } from "../../project/wireframes/wireframesApi";
import type { PageSummary } from "../../projects/projectsApi";
import { pathName, shellIdsByWireframe } from "./sharedPages";
import { BACK_PAGE_ID, LinkTarget, PagePresentation } from "./types";

/** "P12" — empty when the number is unknown (a page not listed yet). */
export const pageRef = (number: number | null | undefined): string => (number ? `P${number}` : "");

/** "P12.3" — empty unless both numbers are known. */
export const regionRef = (pageNumber: number | null | undefined, num: number | null | undefined): string =>
  pageNumber && num ? `P${pageNumber}.${num}` : "";

/** Stage one: where the link's content opens. */
export type LinkWhere =
  | { kind: "region"; pageId: string; regionId: string }
  | { kind: "screen" }
  | { kind: "overlay"; presentation: PagePresentation };

export const sameWhere = (a: LinkWhere | null, b: LinkWhere | null): boolean => {
  if (!a || !b) return a === b;
  if (a.kind === "region" && b.kind === "region") return a.pageId === b.pageId && a.regionId === b.regionId;
  if (a.kind === "overlay" && b.kind === "overlay") return a.presentation === b.presentation;
  return a.kind === b.kind;
};

/** Where a stored link opens: its `into`, else where its page is placed,
 *  else as an overlay or over the whole screen. Null for no link, Back, or a
 *  page that no longer exists. */
export function whereOf(link: LinkTarget | null, pages: readonly PageSummary[]): LinkWhere | null {
  if (!link || link.pageId === BACK_PAGE_ID) return null;
  const linked = pages.find((p) => p.id === link.pageId);
  if (!linked) return null;
  if (linked.presentation) return { kind: "overlay", presentation: linked.presentation };
  if (link.into && link.into.pageId !== link.pageId) return { kind: "region", ...link.into };
  if (linked.placement) return { kind: "region", pageId: linked.placement.page_id, regionId: linked.placement.region_id };
  return { kind: "screen" };
}

/** Stage two, an existing page or one region of it. */
export interface ContentChoice {
  pageId: string;
  regionId?: string;
  /** "P12" or "P12.3". */
  ref: string;
  /** "Home ▸ Users", or "Home ▸ Users ▸ Filters" for a region. */
  label: string;
  route: string | null;
  presentation: PagePresentation | null;
  /** The other wireframe it lives in; absent for this one's. */
  wireframe?: string;
}

/** The link that shows `content` at `where`. An existing page opens where it
 *  is placed unless told otherwise, so `into` is added only when the chosen
 *  region is not already its home. */
export function linkFor(where: LinkWhere, content: { pageId: string; regionId?: string }, pages: readonly PageSummary[]): LinkTarget {
  const base: LinkTarget = content.regionId ? { pageId: content.pageId, regionId: content.regionId } : { pageId: content.pageId };
  if (where.kind !== "region") return base;
  const placement = pages.find((p) => p.id === content.pageId)?.placement;
  const home = !!placement && placement.page_id === where.pageId && placement.region_id === where.regionId;
  return home ? base : { ...base, into: { pageId: where.pageId, regionId: where.regionId } };
}

/** The pages `pageId` is placed under (its parent, its parent's parent…). */
function ancestorIds(pageId: string, byId: Map<string, PageSummary>): Set<string> {
  const out = new Set<string>();
  let parent = byId.get(pageId)?.placement?.page_id;
  while (parent && !out.has(parent) && out.size < 16) {
    out.add(parent);
    parent = byId.get(parent)?.placement?.page_id;
  }
  return out;
}

/** What may open at `where`, this wireframe's pages first (top-level ones,
 *  then placed ones), each page followed by its regions; then other
 *  wireframes' pages. Left out:
 *  - for a region: overlays, and the region's own page and the pages it sits
 *    in (a page cannot open inside itself);
 *  - over the whole screen: overlays and placed pages (they open in their
 *    region, not over the screen);
 *  - for an overlay: everything but overlays;
 *  - as everywhere else in the picker: archived wireframes and other
 *    wireframes' shells. */
export function contentChoices(where: LinkWhere, pages: readonly ProjectPageSummary[], wireframeId: string): ContentChoice[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const shells = new Set(shellIdsByWireframe(pages).values());
  const blocked = where.kind === "region" ? new Set([where.pageId, ...ancestorIds(where.pageId, byId)]) : new Set<string>();
  const fits = (p: ProjectPageSummary): boolean => {
    if (blocked.has(p.id)) return false;
    if (where.kind === "overlay") return !!p.presentation;
    if (p.presentation) return false;
    return where.kind === "region" || !p.placement || !byId.has(p.placement.page_id);
  };
  const isRoot = (p: ProjectPageSummary) => !p.placement || p.placement.page_id === p.id || !byId.has(p.placement.page_id);
  const own = pages.filter((p) => p.wireframe_id === wireframeId);
  const ordered = [
    ...own.filter(isRoot),
    ...own.filter((p) => !isRoot(p)),
    ...pages.filter((p) => p.wireframe_id !== wireframeId && p.wireframe_status !== "archived" && !shells.has(p.id)),
  ];
  const out: ContentChoice[] = [];
  for (const p of ordered) {
    if (!fits(p)) continue;
    const path = pathName(p, byId);
    const wireframe = p.wireframe_id === wireframeId ? undefined : p.wireframe_name;
    const common = { pageId: p.id, route: p.route, presentation: p.presentation, wireframe };
    out.push({ ...common, ref: pageRef(p.number), label: path });
    // A page that is one region is the page: no separate row for it.
    const regions = p.regions ?? [];
    if (regions.length < 2) continue;
    for (const r of regions) out.push({ ...common, regionId: r.id, ref: regionRef(p.number, r.num), label: `${path} ▸ ${r.label}` });
  }
  return out;
}

/** Whether a row matches the picker's search box. A number ("12", "P12",
 *  "p12.3") finds by number: "12" is page 12 and its regions — not P120 —
 *  and "12.3" that one region. Anything else matches the name, route or
 *  wireframe. */
export function matchesQuery(choice: Pick<ContentChoice, "ref" | "label" | "route" | "wireframe">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const ref = choice.ref.toLowerCase();
  const num = /^p?(\d+(?:\.\d*)?)$/.exec(q);
  if (num && ref) {
    const wanted = `p${num[1]}`;
    return ref === wanted || ref.startsWith(wanted.endsWith(".") ? wanted : `${wanted}.`);
  }
  return [choice.label, choice.route ?? "", choice.wireframe ?? "", ref].some((s) => s.toLowerCase().includes(q));
}
