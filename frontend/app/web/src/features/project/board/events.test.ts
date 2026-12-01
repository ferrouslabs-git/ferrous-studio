import { describe, expect, it } from "vitest";
import { evSummary } from "./events";
import type { BoardEvent } from "./eventsApi";

const ev = (action: string, detail: Record<string, unknown>): BoardEvent => ({
  id: "e1",
  actor_id: null,
  action,
  entity_type: "release",
  entity_id: "r1",
  detail,
  created_at: "2026-12-01T10:00:00",
});

describe("release ship events", () => {
  it("says where an un-shipped release went", () => {
    const e = ev("release.unshipped", { title: "November Support", from: "DeployedToLive", to: "ToTest" });
    expect(evSummary(e)).toBe("un-shipped release — November Support (→ To test)");
  });

  it("reads a shipped release without the status it already names", () => {
    const e = ev("release.shipped", { title: "November Support", from: "ToTest", to: "DeployedToLive" });
    expect(evSummary(e)).toBe("shipped release — November Support");
  });

  it("still reads events written before they carried from/to", () => {
    expect(evSummary(ev("release.shipped", { title: "Old", shipped_at: "2026-10-01T00:00:00" }))).toBe(
      "shipped release — Old",
    );
  });
});
