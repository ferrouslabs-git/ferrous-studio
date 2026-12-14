import { describe, expect, it } from "vitest";
import type { ProjectPageSummary } from "../../project/wireframes/wireframesApi";
import { contentChoices, linkFor, matchesQuery, regionRef, whereOf } from "./linkTarget";
import { BACK_PAGE_ID } from "./types";

const pg = (
  id: string,
  number: number,
  opts: Partial<ProjectPageSummary> & { parent?: string; region?: string } = {},
): ProjectPageSummary => ({
  id,
  number,
  name: opts.name ?? id,
  route: null,
  pos: "a0",
  placement: opts.parent ? { page_id: opts.parent, region_id: opts.region ?? "content" } : null,
  presentation: opts.presentation ?? null,
  version: 1,
  wireframe_id: opts.wireframe_id ?? "w1",
  wireframe_name: opts.wireframe_name ?? "Admin",
  wireframe_status: opts.wireframe_status ?? "active",
  regions: opts.regions ?? [],
});

const home = pg("home", 1, { name: "Home", regions: [{ id: "nav", label: "Nav", num: 1 }, { id: "content", label: "Content", num: 2 }] });
const users = pg("users", 2, { name: "Users", parent: "home", regions: [{ id: "list", label: "List", num: 1 }, { id: "detail", label: "Detail", num: 2 }] });
const edit = pg("edit", 3, { name: "Edit", parent: "users", region: "detail" });
const login = pg("login", 4, { name: "Login" });
const confirm = pg("confirm", 5, { name: "Confirm", presentation: "modal", parent: "home" });
const pages = [home, users, edit, login, confirm];

describe("whereOf", () => {
  it("reads into, then the placement, then overlay or whole screen", () => {
    expect(whereOf({ pageId: "login", into: { pageId: "users", regionId: "detail" } }, pages)).toEqual({ kind: "region", pageId: "users", regionId: "detail" });
    expect(whereOf({ pageId: "edit" }, pages)).toEqual({ kind: "region", pageId: "users", regionId: "detail" });
    expect(whereOf({ pageId: "login" }, pages)).toEqual({ kind: "screen" });
    expect(whereOf({ pageId: "confirm" }, pages)).toEqual({ kind: "overlay", presentation: "modal" });
    expect(whereOf({ pageId: BACK_PAGE_ID }, pages)).toBeNull();
    expect(whereOf({ pageId: "gone" }, pages)).toBeNull();
  });
});

describe("linkFor", () => {
  const detail = { kind: "region" as const, pageId: "users", regionId: "detail" };

  it("adds into only when the region is not the page's home", () => {
    expect(linkFor(detail, { pageId: "edit" }, pages)).toEqual({ pageId: "edit" });
    expect(linkFor(detail, { pageId: "login" }, pages)).toEqual({ pageId: "login", into: { pageId: "users", regionId: "detail" } });
  });

  it("keeps a region link's region alongside into", () => {
    expect(linkFor(detail, { pageId: "home", regionId: "nav" }, pages)).toEqual({
      pageId: "home",
      regionId: "nav",
      into: { pageId: "users", regionId: "detail" },
    });
  });

  it("never adds into over the whole screen or an overlay", () => {
    expect(linkFor({ kind: "screen" }, { pageId: "login" }, pages)).toEqual({ pageId: "login" });
    expect(linkFor({ kind: "overlay", presentation: "modal" }, { pageId: "confirm" }, pages)).toEqual({ pageId: "confirm" });
  });
});

describe("contentChoices", () => {
  it("offers a region every page but itself, its hosts and overlays, each followed by its regions", () => {
    const rows = contentChoices({ kind: "region", pageId: "users", regionId: "detail" }, pages, "w1");
    expect(rows.map((r) => r.ref)).toEqual(["P4", "P3"]);
  });

  it("numbers regions P<page>.<region> and names them by path", () => {
    const rows = contentChoices({ kind: "region", pageId: "login", regionId: "x" }, pages, "w1");
    expect(rows.map((r) => `${r.ref} ${r.label}`)).toEqual([
      "P1 Home",
      "P1.1 Home ▸ Nav",
      "P1.2 Home ▸ Content",
      "P2 Home ▸ Users",
      "P2.1 Home ▸ Users ▸ List",
      "P2.2 Home ▸ Users ▸ Detail",
      "P3 Home ▸ Users ▸ Edit",
    ]);
  });

  it("offers only top-level pages over the whole screen, only overlays for an overlay", () => {
    expect(contentChoices({ kind: "screen" }, pages, "w1").filter((r) => !r.regionId).map((r) => r.ref)).toEqual(["P1", "P4"]);
    expect(contentChoices({ kind: "overlay", presentation: "drawer" }, pages, "w1").map((r) => r.ref)).toEqual(["P5"]);
  });

  it("lists other wireframes' pages after this one's, but not their shells or archived ones", () => {
    const shell = pg("b-home", 6, { wireframe_id: "w2", wireframe_name: "Staff" });
    const reports = pg("b-rep", 7, { wireframe_id: "w2", wireframe_name: "Staff", parent: "b-home" });
    const old = pg("c-home", 8, { wireframe_id: "w3", wireframe_status: "archived" });
    const rows = contentChoices({ kind: "region", pageId: "home", regionId: "content" }, [...pages, shell, reports, old], "w1");
    expect(rows[rows.length - 1]).toMatchObject({ ref: "P7", wireframe: "Staff" });
    expect(rows.some((r) => r.pageId === "b-home" || r.pageId === "c-home")).toBe(false);
  });
});

describe("matchesQuery", () => {
  const row = (ref: string, label = "Users") => ({ ref, label, route: "/users", wireframe: undefined });

  it("finds a page and its regions by number, but not a longer number", () => {
    expect(matchesQuery(row("P12"), "12")).toBe(true);
    expect(matchesQuery(row("P12.3"), "p12")).toBe(true);
    expect(matchesQuery(row("P120"), "12")).toBe(false);
    expect(matchesQuery(row("P12.3"), "12.3")).toBe(true);
    expect(matchesQuery(row("P12.30"), "12.3")).toBe(false);
  });

  it("otherwise matches name and route", () => {
    expect(matchesQuery(row("P1"), "user")).toBe(true);
    expect(matchesQuery(row("P1", "Home"), "/users")).toBe(true);
    expect(matchesQuery(row("P1", "Home"), "billing")).toBe(false);
  });

  it("builds region numbers only when both are known", () => {
    expect(regionRef(12, 3)).toBe("P12.3");
    expect(regionRef(undefined, 3)).toBe("");
  });
});
