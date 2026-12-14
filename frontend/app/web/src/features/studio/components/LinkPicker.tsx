// The element link control, chosen in two stages:
//
//   1. Target — where following the element opens its content: any region of
//      the composition on the canvas (the open page's AND its ancestor
//      shells', parent and child regions alike), the whole screen, or over
//      the page as a modal or drawer. Hovering a region row outlines it on
//      the canvas.
//   2. Content — what opens there: a new blank page (placed in the target
//      region, the outlet model), or an existing page or region, searchable
//      by name or number (P12, P12.3). An existing page not placed in the
//      target region opens there through the link's `into`.
//
// Back (previous page) and None sit beside the targets. The menu expands in
// flow: the inspector body scrolls, so an absolutely positioned dropdown
// would be clipped by its overflow.
import { Fragment, KeyboardEvent, useEffect, useMemo, useState } from "react";
import type { ProjectPageSummary } from "../../project/wireframes/wireframesApi";
import type { PageSummary } from "../../projects/projectsApi";
import { ComposedRegions, RegionOption } from "../model/linkRegions";
import { ContentChoice, contentChoices, LinkWhere, linkFor, matchesQuery, pageRef, regionRef, sameWhere, whereOf } from "../model/linkTarget";
import { regionLinkName } from "../model/regionFocus";
import { pathName, sharedPageName } from "../model/sharedPages";
import { BACK_PAGE_ID, LinkTarget, PagePresentation, PRESENTATION_LABELS } from "../model/types";
import { pageDisplayName } from "./PageSelect";

/** Pages that root a placement tree: no parent, or a parent that no longer
 *  exists (an orphan lists as a root rather than vanish). */
export function rootPages(pages: readonly PageSummary[]): PageSummary[] {
  const ids = new Set(pages.map((p) => p.id));
  return pages.filter((p) => {
    const parent = p.placement?.page_id;
    return !parent || parent === p.id || !ids.has(parent);
  });
}

/** Every page a link may point at, top-level pages first, each with the name
 *  the picker shows: a placed page is named by its path ("Home ▸ Edit"). */
export function linkChoices(pages: readonly PageSummary[]): { page: PageSummary; label: string }[] {
  const roots = rootPages(pages);
  const rootIds = new Set(roots.map((p) => p.id));
  const placed = pages.filter((p) => !rootIds.has(p.id));
  return [...roots, ...placed].map((p) => ({ page: p, label: rootIds.has(p.id) ? p.name : pageDisplayName(p, pages) }));
}

const OVERLAYS: { presentation: PagePresentation; label: string }[] = [
  { presentation: "modal", label: "Modal" },
  { presentation: "drawer", label: "Right drawer" },
  { presentation: "drawer-left", label: "Left drawer" },
];

/** The project's pages as the content list reads them; until the project
 *  listing loads, this wireframe's own pages stand in (without regions). */
function asProjectPages(pages: readonly PageSummary[], projectPages: readonly ProjectPageSummary[], wireframeId: string): ProjectPageSummary[] {
  if (projectPages.length) return [...projectPages];
  return pages.map((p) => ({ ...p, wireframe_id: wireframeId, wireframe_name: "", wireframe_status: "active", regions: [] }));
}

export function LinkPicker({
  pages, projectPages = [], wireframeId = "", regions, ownRegionId, link, disabled, onSet, onCreatePage, onHoverRegion,
}: {
  pages: PageSummary[];
  /** Every page of the project; other wireframes' pages are offered as
   *  shared pages. */
  projectPages?: ProjectPageSummary[];
  /** The open wireframe — which of `projectPages` are its own. */
  wireframeId?: string;
  /** The visible composition's regions, in visual order, plus the aliases
   *  that map a bare placed page's root to the row that hosts it. */
  regions: ComposedRegions;
  /** The region holding the linked element's component ("this region") —
   *  raw from its owning document; aliases resolve it to a listed row. */
  ownRegionId: string | null;
  link: LinkTarget | null;
  disabled: boolean;
  onSet(target: LinkTarget | null): void;
  /** Create a page placed in `regionId` (null = a stand-alone page) and link
   *  it; with a `presentation` the page opens over this one as an overlay. */
  onCreatePage(regionId: string | null, presentation?: PagePresentation): void;
  /** A region row is being hovered: the canvas outlines that region. */
  onHoverRegion?(regionId: string | null): void;
}) {
  const [open, setOpen] = useState(false);
  /** Null on stage one; the chosen target on stage two. */
  const [where, setWhere] = useState<LinkWhere | null>(null);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);

  const all = useMemo(() => asProjectPages(pages, projectPages, wireframeId), [pages, projectPages, wireframeId]);
  const numberOf = useMemo(() => new Map(all.map((p) => [p.id, p.number])), [all]);
  const optionRef = (o: RegionOption) => regionRef(numberOf.get(o.pageId), o.num);

  const isBack = link?.pageId === BACK_PAGE_ID;
  const current = useMemo(() => whereOf(link, all), [link, all]);

  /** Name of a target: a listed region's number and label, else the region
   *  looked up project-wide (set from another view). */
  const whereName = (w: LinkWhere): string => {
    if (w.kind === "screen") return "Whole screen";
    if (w.kind === "overlay") return OVERLAYS.find((o) => o.presentation === w.presentation)?.label ?? "Overlay";
    const listed = regions.options.find((o) => o.pageId === w.pageId && o.id === w.regionId);
    if (listed) return [optionRef(listed), listed.label, listed.note && `· ${listed.note}`].filter(Boolean).join(" ");
    const page = all.find((p) => p.id === w.pageId);
    const r = page?.regions?.find((x) => x.id === w.regionId);
    const name = regionLinkName({ pageId: w.pageId, regionId: w.regionId }, all, wireframeId);
    return name ? [regionRef(page?.number, r?.num), name].filter(Boolean).join(" ") : "Missing region";
  };

  /** Name of the linked content: "P14 Home ▸ Edit" / "P14.2 Home ▸ Edit ▸ Form". */
  const contentName = (target: LinkTarget): string => {
    const page = all.find((p) => p.id === target.pageId);
    if (!page) return "Missing page";
    const byId = new Map(all.map((p) => [p.id, p]));
    const path = page.wireframe_id === wireframeId || !page.wireframe_name ? pathName(page, byId) : sharedPageName(page, all);
    if (!target.regionId) return [pageRef(page.number), path].filter(Boolean).join(" ");
    const r = page.regions?.find((x) => x.id === target.regionId);
    if (!r && page.regions?.length) return "Missing region";
    return [regionRef(page.number, r?.num), r ? `${path} ▸ ${r.label}` : path].filter(Boolean).join(" ");
  };

  const choices = useMemo<ContentChoice[]>(() => (where ? contentChoices(where, all, wireframeId) : []), [where, all, wireframeId]);
  const filtered = useMemo(() => choices.filter((c) => matchesQuery(c, query)), [choices, query]);

  const hover = (regionId: string | null) => onHoverRegion?.(regionId);
  // The picker can unmount mid-hover (selection change, page switch): never
  // leave a stale outline on the canvas.
  useEffect(() => () => onHoverRegion?.(null), [onHoverRegion]);

  const close = () => {
    setOpen(false);
    setWhere(null);
    setQuery("");
    hover(null);
  };
  const toStage = (next: LinkWhere | null) => {
    setWhere(next);
    setQuery("");
    setHighlight(0);
    hover(next?.kind === "region" ? next.regionId : null);
  };
  const pick = (target: LinkTarget | null) => {
    onSet(target);
    close();
  };
  const createBlank = (w: LinkWhere) => {
    onCreatePage(w.kind === "region" ? w.regionId : null, w.kind === "overlay" ? w.presentation : undefined);
    close();
  };
  const pickContent = (c: ContentChoice) => {
    if (where) pick(linkFor(where, c, all));
  };

  const own = ownRegionId ? regions.alias[ownRegionId] ?? ownRegionId : null;
  const isCurrentContent = (c: ContentChoice) =>
    !!link && sameWhere(where, current) && c.pageId === link.pageId && (c.regionId ?? null) === (link.regionId ?? null);

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") { setHighlight((h) => Math.min(h + 1, filtered.length - 1)); e.preventDefault(); }
    else if (e.key === "ArrowUp") { setHighlight((h) => Math.max(h - 1, 0)); e.preventDefault(); }
    else if (e.key === "Enter") { if (filtered[highlight]) pickContent(filtered[highlight]); e.preventDefault(); }
    else if (e.key === "Escape") close();
  };

  return (
    <div className="link-picker" onKeyDown={(e) => { if (e.key === "Escape") close(); }}>
      <button type="button" className="link-trigger" disabled={disabled} onClick={() => (open ? close() : setOpen(true))}>
        {!link ? (
          <span className="name">None</span>
        ) : isBack ? (
          <span className="name">‹ Back (previous page)</span>
        ) : (
          <span className="link-summary">
            <span className="name"><span className="link-stage">Target</span>{current ? whereName(current) : "—"}</span>
            <span className="name"><span className="link-stage">Content</span>{contentName(link)}</span>
          </span>
        )}
        <span className="caret">▾</span>
      </button>

      {open && !where && (
        <div className="link-menu" onMouseLeave={() => hover(null)}>
          <div className="link-step">1 · Choose the target</div>
          <div className={`link-opt${!link ? " active" : ""}`} onMouseEnter={() => hover(null)} onClick={() => pick(null)}>None</div>
          <div className="link-group">Region</div>
          {regions.options.map((o) => {
            const w: LinkWhere = { kind: "region", pageId: o.pageId, regionId: o.id };
            return (
              <div
                key={`${o.pageId}:${o.id}`}
                className={`link-opt${sameWhere(w, current) ? " active" : ""}`}
                onMouseEnter={() => hover(o.id)}
                onClick={() => toStage(w)}
              >
                {optionRef(o) && <span className="link-ref">{optionRef(o)}</span>}
                <span className="name">{o.label}</span>
                {o.id === own ? <span className="link-note">this region</span> : o.note && <span className="link-note">{o.note}</span>}
                <span className="caret">›</span>
              </div>
            );
          })}
          <div className="link-group">Page</div>
          <div
            className={`link-opt${current?.kind === "screen" ? " active" : ""}`}
            onMouseEnter={() => hover(null)}
            onClick={() => toStage({ kind: "screen" })}
          >
            <span className="name">Whole screen</span>
            <span className="caret">›</span>
          </div>
          {OVERLAYS.map((o) => {
            const w: LinkWhere = { kind: "overlay", presentation: o.presentation };
            return (
              <div key={o.presentation} className={`link-opt${sameWhere(w, current) ? " active" : ""}`} onMouseEnter={() => hover(null)} onClick={() => toStage(w)}>
                <span className="name">{o.label}</span>
                <span className="caret">›</span>
              </div>
            );
          })}
          <div className={`link-opt${isBack ? " active" : ""}`} onMouseEnter={() => hover(null)} onClick={() => pick({ pageId: BACK_PAGE_ID })}>
            ‹ Back (previous page)
          </div>
        </div>
      )}

      {open && where && (
        <div className="link-menu">
          <div className="link-opt back" onClick={() => toStage(null)}>
            <span className="name">‹ {whereName(where)}</span>
          </div>
          <div className="link-step">2 · Choose the content</div>
          <div className="link-opt" onClick={() => createBlank(where)}>
            {where.kind === "overlay" ? `New blank ${PRESENTATION_LABELS[where.presentation]}…` : "New blank page…"}
          </div>
          <div className="link-group">Existing</div>
          <input
            autoFocus
            className="link-search"
            placeholder="Search by name or number…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setHighlight(0); }}
            onKeyDown={onSearchKey}
          />
          <div className="link-pages">
            {filtered.map((c, i) => {
              const heading = c.wireframe && c.wireframe !== filtered[i - 1]?.wireframe ? c.wireframe : null;
              return (
                <Fragment key={`${c.pageId}:${c.regionId ?? ""}`}>
                  {heading && <div className="link-group">{heading}</div>}
                  <div
                    className={`link-opt${c.regionId ? " sub" : ""}${isCurrentContent(c) ? " active" : ""}${i === highlight ? " highlight" : ""}`}
                    onMouseEnter={() => setHighlight(i)}
                    onClick={() => pickContent(c)}
                  >
                    {c.ref && <span className="link-ref">{c.ref}</span>}
                    <span className="name">{c.label}</span>
                    {c.presentation && <span className="link-note">{PRESENTATION_LABELS[c.presentation]}</span>}
                  </div>
                </Fragment>
              );
            })}
            {filtered.length === 0 && (
              <div className="link-empty">{query ? `Nothing matches “${query}”` : "Nothing to open here yet"}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
