// Searchable page picker in the top bar: replaces the old tab strip. Child
// pages (rendered inside a parent's region) show their ancestry: "Home ▸ Users".
import { KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { PageSummary } from "../../projects/projectsApi";
import { matchesQuery, pageRef } from "../model/linkTarget";
import { PRESENTATION_LABELS } from "../model/types";

export function pageDisplayName(page: PageSummary, all: readonly PageSummary[]): string {
  const byId = new Map(all.map((p) => [p.id, p]));
  const names = [page.name];
  const seen = new Set([page.id]);
  let cur = page;
  while (cur.placement && byId.has(cur.placement.page_id) && !seen.has(cur.placement.page_id)) {
    cur = byId.get(cur.placement.page_id)!;
    seen.add(cur.id);
    names.unshift(cur.name);
  }
  return names.join(" ▸ ");
}

export function PageSelect({
  pages, activeId, activeName, canWrite, landingId, landingPinned, onSelect, onAdd, onDelete, onSetLanding,
}: {
  pages: PageSummary[]; activeId: string | null; canWrite: boolean;
  /** Name for an open page that is not in `pages` — one shared from another
   *  wireframe ("Users · Persona A"). */
  activeName?: string;
  /** The page the wireframe opens on — the pinned choice, or the nav-derived one. */
  landingId: string | null;
  /** Whether ``landingId`` is an explicit choice rather than nav-derived. */
  landingPinned: boolean;
  onSelect(id: string): void; onAdd(): void; onDelete(id: string): void;
  /** Pin a page as the landing; null reverts to the nav-derived one. */
  onSetLanding(id: string | null): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const active = pages.find((p) => p.id === activeId) ?? null;

  const filtered = useMemo(() => {
    // By name, route or number ("12", "P12"), as the link menu searches.
    return pages.filter((p) => matchesQuery({ ref: pageRef(p.number), label: pageDisplayName(p, pages), route: p.route }, query));
  }, [pages, query]);

  // Any pointer press outside the control closes it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setQuery("");
    setHighlight(Math.max(0, pages.findIndex((p) => p.id === activeId)));
    setOpen(true);
  };

  const choose = (id: string) => {
    setOpen(false);
    onSelect(id);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") { setHighlight((h) => Math.min(h + 1, filtered.length - 1)); e.preventDefault(); }
    else if (e.key === "ArrowUp") { setHighlight((h) => Math.max(h - 1, 0)); e.preventDefault(); }
    else if (e.key === "Enter") { if (filtered[highlight]) choose(filtered[highlight].id); e.preventDefault(); }
    else if (e.key === "Escape") setOpen(false);
  };

  return (
    <div className="page-select" ref={rootRef}>
      <button type="button" className="btn ghost page-select-trigger" title="Switch page" onClick={toggle}>
        {pageRef(active?.number) && <span className="link-ref">{pageRef(active?.number)}</span>}
        <span className="name">{active ? pageDisplayName(active, pages) : activeName ?? "Pages"}</span>
        {active?.route && <span className="route">{active.route}</span>}
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="page-select-menu">
          <input
            autoFocus
            className="input page-select-search"
            placeholder="Search by name or number…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setHighlight(0); }}
            onKeyDown={onKey}
          />
          <div className="page-select-list">
            {filtered.map((p, i) => (
              <div
                key={p.id}
                className={`page-select-item${p.id === activeId ? " active" : ""}${i === highlight ? " highlight" : ""}`}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => choose(p.id)}
              >
                {pageRef(p.number) && <span className="link-ref">{pageRef(p.number)}</span>}
                <span className="name">{pageDisplayName(p, pages)}</span>
                {p.presentation && <span className="kind">{PRESENTATION_LABELS[p.presentation]}</span>}
                {p.route && <span className="route">{p.route}</span>}
                {canWrite ? (
                  <span
                    className={`home${p.id === landingId ? (landingPinned ? " pinned" : " auto") : ""}`}
                    role="button"
                    title={
                      p.id === landingId
                        ? landingPinned
                          ? "Opens first — click to follow the nav again"
                          : "Opens first (from the nav) — click to pin"
                        : "Open the wireframe on this page first"
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      onSetLanding(p.id === landingId && landingPinned ? null : p.id);
                    }}
                  >
                    ⌂
                  </span>
                ) : (
                  p.id === landingId && (
                    <span className={`home${landingPinned ? " pinned" : " auto"}`} title="Opens first">⌂</span>
                  )
                )}
                {canWrite && pages.length > 1 && (
                  <span
                    className="close"
                    title="Delete page"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(false);
                      onDelete(p.id);
                    }}
                  >
                    ×
                  </span>
                )}
              </div>
            ))}
            {filtered.length === 0 && <div className="page-select-empty">No pages match “{query}”</div>}
          </div>
          {canWrite && (
            <button type="button" className="page-select-add" onClick={() => { setOpen(false); onAdd(); }}>
              ＋ Add page
            </button>
          )}
        </div>
      )}
    </div>
  );
}
