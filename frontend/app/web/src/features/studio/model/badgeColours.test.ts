import { describe, expect, it } from "vitest";
import { badgeColourOf, badgeTone, badgeValues, parseBadgeColours, withBadgeColour } from "./badgeColours";

describe("badge colours", () => {
  it("falls back to the automatic colour by word", () => {
    expect(badgeTone(undefined, "Active")).toBe(" good");
    expect(badgeTone(undefined, "Pending")).toBe(" warn");
    expect(badgeTone(undefined, "Archived")).toBe("");
  });

  it("uses a chosen colour over the automatic one, matching without case", () => {
    const raw = withBadgeColour(undefined, "Active", "red");
    expect(badgeTone(raw, "active")).toBe(" bad");
    expect(badgeTone(raw, " ACTIVE ")).toBe(" bad");
    expect(badgeColourOf(raw, "Active")).toBe("red");
    expect(badgeTone(withBadgeColour(raw, "Draft", "blue"), "Draft")).toBe(" info");
    expect(badgeTone(withBadgeColour(raw, "Active", "grey"), "Active")).toBe("");
  });

  it("drops the key when every value is back to automatic", () => {
    const raw = withBadgeColour(undefined, "Active", "green");
    expect(withBadgeColour(raw, "Active", "auto")).toBe("");
  });

  it("ignores junk in the stored value", () => {
    expect(parseBadgeColours("not json")).toEqual({});
    expect(parseBadgeColours('{"Active":"purple","Draft":"blue"}')).toEqual({ draft: "blue" });
    expect(parseBadgeColours("[1]")).toEqual({});
  });

  it("lists each value once: rows' own first, then the listed values or the fallback", () => {
    expect(badgeValues(["Blocked", undefined, "active"], ["Active", "Inactive", "Active"], ["X"])).toEqual(["Blocked", "active", "Inactive"]);
    expect(badgeValues([], [], ["Active", "Pending"])).toEqual(["Active", "Pending"]);
  });
});
