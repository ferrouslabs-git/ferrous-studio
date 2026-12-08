// A connector's line pattern: solid, dashed, dotted, ... Like the arrowheads
// (arrows.ts), each connector type brings its own -- a dependency is dashed --
// so a line is "default" until the user picks a pattern, which is then
// written on the edge's own style and overrides the type's. "Solid" is an
// explicit dashed: false, so it can turn a dependency's dashes off.
import type { CellStyle } from "@maxgraph/core";

export type LineKind = "default" | "solid" | "dashed" | "dotted" | "dashDot" | "longDash";

interface LineEntry {
  kind: LineKind;
  label: string;
  /** Whether the line is dashed; undefined for "follow the connector type". */
  dashed?: boolean;
  dashPattern?: string;
}

export const LINE_KINDS: LineEntry[] = [
  { kind: "default", label: "Connector default" },
  { kind: "solid", label: "Solid", dashed: false },
  { kind: "dashed", label: "Dashed", dashed: true, dashPattern: "6 4" },
  { kind: "dotted", label: "Dotted", dashed: true, dashPattern: "1 4" },
  { kind: "dashDot", label: "Dash-dot", dashed: true, dashPattern: "8 4 1 4" },
  { kind: "longDash", label: "Long dash", dashed: true, dashPattern: "14 6" },
];

/** The line pattern a style asks for; "default" when it does not say. */
export function lineKindOf(style: CellStyle | null | undefined): LineKind {
  const dashed = style?.dashed;
  if (dashed === undefined) return "default";
  if (!dashed) return "solid";
  const pattern = style?.dashPattern ?? "6 4";
  return LINE_KINDS.find((l) => l.dashed && l.dashPattern === pattern)?.kind ?? "dashed";
}

/** A copy of the style with the line pattern set, or cleared for "default". */
export function withLine(style: CellStyle, kind: LineKind): CellStyle {
  const next: CellStyle = { ...style };
  delete next.dashed;
  delete next.dashPattern;
  const entry = LINE_KINDS.find((l) => l.kind === kind);
  if (!entry || entry.dashed === undefined) return next;
  next.dashed = entry.dashed;
  if (entry.dashPattern) next.dashPattern = entry.dashPattern;
  return next;
}
