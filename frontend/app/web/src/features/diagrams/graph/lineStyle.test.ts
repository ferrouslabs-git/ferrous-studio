import { describe, expect, it } from "vitest";
import { LINE_KINDS, lineKindOf, withLine } from "./lineStyle";

describe("lineStyle", () => {
  it("reads default when the style says nothing", () => {
    expect(lineKindOf({ baseStyleNames: ["uml:dependency"] })).toBe("default");
    expect(lineKindOf(undefined)).toBe("default");
  });

  it("round-trips every kind through the style", () => {
    for (const { kind } of LINE_KINDS) expect(lineKindOf(withLine({}, kind))).toBe(kind);
  });

  it("makes solid an explicit override, so a dashed type can be drawn solid", () => {
    expect(withLine({ baseStyleNames: ["uml:dependency"] }, "solid")).toEqual({ baseStyleNames: ["uml:dependency"], dashed: false });
  });

  it("clears back to default without touching the rest of the style", () => {
    const dotted = withLine({ baseStyleNames: ["uml:association"], endArrow: "open", exitX: 1 }, "dotted");
    expect(withLine(dotted, "default")).toEqual({ baseStyleNames: ["uml:association"], endArrow: "open", exitX: 1 });
  });
});
