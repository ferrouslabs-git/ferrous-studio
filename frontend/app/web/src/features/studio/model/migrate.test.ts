import { describe, expect, it } from "vitest";
import { PageLike } from "./applyOps";
import { guessColumnKind, migrateComponent } from "./migrate";
import { normalizePage } from "./positions";
import { ComponentNode, LinkTarget } from "./types";

const cmp = (type: string, props?: Record<string, unknown>): ComponentNode => ({
  id: "c1", type, label: "X", pos: "a0", ...(props ? { props } : {}),
});

const types = (c: ComponentNode) => c.elements?.map((e) => e.type) ?? [];
const labels = (c: ComponentNode) => c.elements?.map((e) => e.label) ?? [];
const linkOf = (c: ComponentNode, elementId: string): LinkTarget | undefined =>
  (c.props?.links as Record<string, LinkTarget> | undefined)?.[`el:${elementId}`];

describe("migrateComponent: nav family", () => {
  it("nav-cta becomes navbar plain/horizontal with brand, items, button and avatar", () => {
    const c = cmp("nav-cta", {
      brand: "Acme",
      items: ["Overview", "Users"],
      ctaText: "Get started",
      avatar: "AL",
      links: { items: [null, { pageId: "p1" }], ctaText: { pageId: "p2" } },
    });
    migrateComponent(c);
    expect(c.type).toBe("navbar");
    expect(c.shape).toBe("plain");
    expect(c.layout).toBe("horizontal");
    expect(types(c)).toEqual(["brand", "nav-item", "nav-item", "button", "avatar"]);
    const users = c.elements!.find((e) => e.label === "Users")!;
    const button = c.elements!.find((e) => e.type === "button")!;
    expect(linkOf(c, users.id)).toEqual({ pageId: "p1" });
    expect(linkOf(c, button.id)).toEqual({ pageId: "p2" });
    expect(c.props?.items).toBeUndefined();
  });

  it("sidenav-grouped becomes vertical grouped with heading + item elements", () => {
    const c = cmp("sidenav-grouped", {
      groups: [
        { title: "Main", items: ["Overview", "Reports"] },
        { title: "Admin", items: ["Users"] },
      ],
      links: { "groups.0.items": [null, { pageId: "p9" }] },
    });
    migrateComponent(c);
    expect(c.type).toBe("navbar");
    expect(c.shape).toBe("grouped");
    expect(c.layout).toBe("vertical");
    expect(labels(c)).toEqual(["Main", "Overview", "Reports", "Admin", "Users"]);
    const reports = c.elements!.find((e) => e.label === "Reports")!;
    expect(linkOf(c, reports.id)).toEqual({ pageId: "p9" });
  });

  it("tabs and breadcrumb become navbar shapes", () => {
    const t = cmp("tabs", { items: ["All", "Active"] });
    migrateComponent(t);
    expect([t.type, t.shape]).toEqual(["navbar", "tabs"]);
    const b = cmp("breadcrumb", { items: ["Home", "Detail"] });
    migrateComponent(b);
    expect([b.type, b.shape]).toEqual(["navbar", "breadcrumb"]);
  });

  it("renames the retired links shape on already-migrated navbars", () => {
    const horizontal: ComponentNode = { ...cmp("navbar"), shape: "links", layout: "horizontal", elements: [] };
    migrateComponent(horizontal);
    expect(horizontal.shape).toBe("plain");
    // Vertical rails drew icons under the old shape; keep the look.
    const vertical: ComponentNode = { ...cmp("navbar"), shape: "links", layout: "vertical", elements: [] };
    migrateComponent(vertical);
    expect(vertical.shape).toBe("icons");
    expect(vertical.elements).toEqual([]); // rename only — no re-migration
  });
});

describe("migrateComponent: list family", () => {
  it("list becomes table with kind-guessed columns and id-keyed rows", () => {
    const c = cmp("list", {
      columns: ["Name", "Email", "Status", "Joined"],
      rows: [
        ["Ada Lovelace", "ada@acme.io", "Active", "Mar 4, 2025"],
        ["Grace Hopper", "grace@acme.io", "Inactive", "Aug 22, 2023"],
      ],
      searchPlaceholder: "Search…",
    });
    migrateComponent(c);
    expect(c.shape).toBe("table");
    // The trailing header comes from the header migration (label fallback);
    // it sorts first by pos despite its array position.
    expect(types(c)).toEqual(["column-header", "column", "column", "column", "column", "search", "header"]);
    const cols = c.elements!.filter((e) => e.type === "column");
    expect(cols.map((e) => e.data!.kind)).toEqual(["text", "email", "status", "date"]);
    const rows = c.props!.rows as Record<string, string>[];
    expect(rows[0][cols[1].id]).toBe("ada@acme.io");
    expect(c.props!.columns).toBeUndefined();
  });

  it("rightpanel-activity becomes a feed list with real row values", () => {
    const c = cmp("rightpanel-activity", {
      items: ["Created record", "Updated status"],
      times: ["2 min ago", "1 hr ago"],
      avatars: ["AL", "GH"],
    });
    migrateComponent(c);
    expect(c.type).toBe("list");
    expect(c.shape).toBe("feed");
    const rows = c.props!.rows as Record<string, string>[];
    expect(Object.values(rows[0])).toEqual(["Created record", "AL", "2 min ago"]);
  });

  it("filters becomes a rows list of search + filter chips", () => {
    const c = cmp("filters", { items: ["Role", "Joined", "Clear"], searchPlaceholder: "Search…" });
    migrateComponent(c);
    expect(c.type).toBe("list");
    expect(c.shape).toBe("rows");
    expect(types(c)).toEqual(["search", "select", "select", "header"]);
  });
});

describe("migrateComponent: graph and form families", () => {
  it("chart becomes a bar graph with one series and a category axis", () => {
    const c = cmp("chart", { items: ["Jan", "Feb"], values: ["42", "58"], rangeText: "Last 12 months" });
    migrateComponent(c);
    expect(c.type).toBe("graph");
    expect(c.shape).toBe("bar");
    const series = c.elements!.find((e) => e.type === "series")!;
    expect(series.data!.values).toBe("42, 58");
    expect(c.elements!.find((e) => e.type === "category-axis")!.data!.categories).toBe("Jan, Feb");
  });

  it("kpi becomes stat tiles", () => {
    const c = cmp("kpi", { items: ["Users", "Churn"], values: ["12,408", "1.4%"], deltas: ["+4.2%", "−0.2%"] });
    migrateComponent(c);
    expect(c.shape).toBe("stats");
    expect(c.elements![1]).toMatchObject({ type: "stat", label: "Churn", data: { value: "1.4%", delta: "−0.2%" } });
  });

  it("turns a wizard-shaped form into a wizard, keeping its steps (FS-REQ-89)", () => {
    const w = {
      id: "w", type: "form", label: "Sign up", pos: "a0", shape: "wizard", layout: "two-column",
      elements: [
        { id: "s1", type: "step", label: "Account", pos: "a0" },
        { id: "f1", type: "text-input", label: "Name", pos: "a1" },
        { id: "s2", type: "step", label: "Review", pos: "a2" },
      ],
    } as ComponentNode;
    migrateComponent(w);
    expect([w.type, w.shape, w.layout, w.props?.columns]).toEqual(["wizard", "steps", "one-column", "2"]);
    expect(w.elements!.filter((e) => e.type !== "header").map((e) => e.id)).toEqual(["s1", "f1", "s2"]);
  });

  it("keeps a legacy wizard's fields under its first step, where they showed", () => {
    const el = (id: string, type: string, pos: string) => ({ id, type, label: id, pos });
    const w = {
      id: "w", type: "form", label: "Book", pos: "a0", shape: "wizard", layout: "one-column",
      elements: [el("h", "header", "a0"), el("s1", "step", "a1"), el("s2", "step", "a2"), el("s3", "step", "a3"),
        el("f1", "select", "a4"), el("f2", "text-input", "a5"), el("b", "button", "a6")],
    } as ComponentNode;
    migrateComponent(w);
    const order = [...w.elements!].sort((a, b) => (a.pos < b.pos ? -1 : 1)).map((e) => e.id);
    expect(order).toEqual(["h", "s1", "f1", "f2", "s2", "s3", "b"]);
  });

  it("form fields keep their kind heuristics; stepper and actions fold in", () => {
    const f = cmp("form", { items: ["Name", "Email", "Role"], cancelText: "Cancel", submitText: "Save" });
    migrateComponent(f);
    expect(types(f)).toEqual(["text-input", "text-input", "select", "button", "button", "header"]);
    expect(f.elements![1].data!.kind).toBe("email");
    const st = cmp("stepper", { items: ["Account", "Review"] });
    migrateComponent(st);
    expect([st.type, st.shape, types(st)[0]]).toEqual(["wizard", "steps", "step"]);
    const a = cmp("actions", { items: ["Cancel", "Save changes"] });
    migrateComponent(a);
    expect([a.type, a.shape]).toEqual(["form", "inline"]);
    expect(a.elements![1].data!.style).toBe("primary");
  });
});

describe("retired component types", () => {
  const pageWith = (components: ComponentNode[]): PageLike => ({
    name: "Users", route: "/users", pos: "a0",
    document: { root: { kind: "region", id: "r1", size: { fr: 1 } }, regions: { r1: components } },
  });

  it("normalizePage drops every withdrawn type, its legacy ids included", () => {
    const p = normalizePage(pageWith([
      { id: "c1", type: "hero", label: "Hero", pos: "a0" },
      { id: "c2", type: "list", label: "Users", pos: "a1" },
      { id: "c3", type: "detail", label: "Detail", pos: "a2" },
      { id: "c4", type: "rightpanel-detail", label: "Detail Panel", pos: "a3" },
      { id: "c5", type: "footer", label: "Footer", pos: "a4" },
    ]));
    expect(p.document.regions.r1.map((c) => c.id)).toEqual(["c2"]);
  });

  it("leaves a document with no retired components alone", () => {
    const p = normalizePage(pageWith([{ id: "c1", type: "form", label: "Form", pos: "a0" }]));
    expect(p.document.regions.r1).toHaveLength(1);
  });
});

describe("idempotence and safety", () => {
  it("migrating twice equals migrating once", () => {
    const c = cmp("nav-basic", { brand: "Acme", items: ["Overview"] });
    migrateComponent(c);
    const snapshot = JSON.parse(JSON.stringify(c));
    migrateComponent(c);
    expect(c).toEqual(snapshot);
  });

  it("leaves custom blocks and unknown types alone", () => {
    const c = cmp("editable-component");
    migrateComponent(c);
    expect(c.shape).toBeUndefined();
    const u = cmp("mystery-type", { items: ["x"] });
    migrateComponent(u);
    expect(u.elements).toBeUndefined();
  });

  it("mints defaults for a new-model type stored without shape", () => {
    const c = cmp("calendar");
    migrateComponent(c);
    expect(c.shape).toBe("month");
    expect(c.layout).toBe("full");
  });
});

describe("migrateComponent: header prop → element", () => {
  const modern = (type: string, shape: string, props?: Record<string, unknown>): ComponentNode => ({
    id: "c1", type, label: "X", pos: "a0", shape, elements: [], ...(props ? { props } : {}),
  });

  it("materialises a header element from props.title and carries its link", () => {
    const c = modern("list", "table", { title: "Team", links: { title: { pageId: "p1" } } });
    migrateComponent(c);
    const header = c.elements!.find((e) => e.type === "header")!;
    expect(header.label).toBe("Team");
    expect(header.data?.placement).toBe("inline");
    expect(linkOf(c, header.id)).toEqual({ pageId: "p1" });
    expect(c.props?.title).toBeUndefined();
    expect((c.props?.links as Record<string, unknown>).title).toBeUndefined();
  });

  it("falls back to the component label when no title was set", () => {
    const c = modern("graph", "bar");
    migrateComponent(c);
    expect(c.elements!.find((e) => e.type === "header")!.label).toBe("X");
  });

  it("sorts the materialised header before existing elements", () => {
    const c = modern("list", "table");
    c.elements = [{ id: "e1", type: "column", label: "Name", pos: "a0" }];
    migrateComponent(c);
    const header = c.elements.find((e) => e.type === "header")!;
    expect(header.pos < "a0").toBe(true);
  });

  it("honours the removal tombstone and never duplicates an existing header", () => {
    const removed = modern("form", "simple", { title: "" });
    migrateComponent(removed);
    expect(removed.elements!.some((e) => e.type === "header")).toBe(false);
    expect(removed.props?.title).toBe(""); // the tombstone survives the read

    const existing = modern("calendar", "month", { title: "Stale" });
    existing.elements = [{ id: "e1", type: "header", label: "Kept", pos: "a0" }];
    migrateComponent(existing);
    expect(existing.elements.filter((e) => e.type === "header")).toHaveLength(1);
    expect(existing.elements[0].label).toBe("Kept");
    expect(existing.props?.title).toBeUndefined();
  });

  it("leaves non-host types alone", () => {
    const c = modern("navbar", "plain", { title: "Stray" });
    migrateComponent(c);
    expect(c.elements).toEqual([]);
    expect(c.props?.title).toBe("Stray");
  });
});

describe("migrateComponent: dangling element links", () => {
  const navbar = (links: Record<string, unknown>): ComponentNode => ({
    id: "c1", type: "navbar", label: "Nav", pos: "a0", shape: "plain", layout: "horizontal",
    elements: [{ id: "e1", type: "nav-item", label: "Overview", pos: "a0" }],
    props: { links },
  });

  it("drops el: links without an element, keeps live and scalar ones", () => {
    const c = navbar({
      "el:e1": { pageId: "p1" },
      "el:e-gone": { pageId: "p2" },
      cancelText: { pageId: "p3" },
    });
    migrateComponent(c);
    expect(c.props?.links).toEqual({ "el:e1": { pageId: "p1" }, cancelText: { pageId: "p3" } });
  });

  it("removes the links prop entirely once nothing survives", () => {
    const c = navbar({ "el:e-gone": { pageId: "p2" } });
    migrateComponent(c);
    expect(c.props?.links).toBeUndefined();
  });

  it("keeps a link carried onto a header the same pass minted", () => {
    const c: ComponentNode = {
      id: "c1", type: "list", label: "Roadmap", pos: "a0", shape: "table", elements: [],
      props: { title: "Roadmap", links: { title: { pageId: "p4" } } },
    };
    migrateComponent(c);
    const header = c.elements!.find((e) => e.type === "header")!;
    expect((c.props?.links as Record<string, LinkTarget>)[`el:${header.id}`]).toEqual({ pageId: "p4" });
  });

  it("never touches custom blocks", () => {
    const c: ComponentNode = {
      id: "c1", type: "custom", label: "Block", pos: "a0", shape: "plain",
      props: { links: { "el:e-elsewhere": { pageId: "p5" } } },
    };
    migrateComponent(c);
    expect(c.props?.links).toEqual({ "el:e-elsewhere": { pageId: "p5" } });
  });
});

describe("guessColumnKind", () => {
  it("is conservative: text unless header or all samples agree", () => {
    expect(guessColumnKind("Email", [])).toBe("email");
    expect(guessColumnKind("Joined", [])).toBe("date");
    expect(guessColumnKind("Anything", ["Active", "Inactive"])).toBe("status");
    expect(guessColumnKind("Total", ["£84.3k", "£12"])).toBe("currency");
    expect(guessColumnKind("Name", ["Ada Lovelace"])).toBe("text");
    expect(guessColumnKind("Count", ["42", "x1"])).toBe("text");
  });
});

describe("migrateComponent: canvas fill", () => {
  it("drops a box height a Fill canvas kept from its grips", () => {
    const c: ComponentNode = { id: "c1", type: "canvas", label: "Canvas", pos: "a0", shape: "plain", layout: "fill", props: { h: 407 } };
    migrateComponent(c);
    expect(c.props).toBeUndefined();
  });

  it("leaves a fixed canvas's box height alone", () => {
    const c: ComponentNode = { id: "c1", type: "canvas", label: "Canvas", pos: "a0", shape: "plain", layout: "fixed", props: { h: 407 } };
    migrateComponent(c);
    expect(c.props).toEqual({ h: 407 });
  });
});
