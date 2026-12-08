// Badge columns: a list column whose cells draw as badges (the "status" data
// kind). Each value a cell can show may be given its own colour, stored on
// the column as `data.badgeColours` -- a JSON object from value to colour --
// so every "Pending" cell reads the same, as a real status column does.
// A value with no colour of its own keeps the automatic one: green for
// Active/Enabled, amber for Pending/Invited, grey for the rest.

export const BADGE_COLOURS = [
  { id: "auto", label: "Automatic" },
  { id: "grey", label: "Grey" },
  { id: "green", label: "Green" },
  { id: "amber", label: "Amber" },
  { id: "red", label: "Red" },
  { id: "blue", label: "Blue" },
] as const;
export type BadgeColour = (typeof BADGE_COLOURS)[number]["id"];

/** The class each colour adds to `.ui-badge`; grey is the badge's own look. */
const TONE_CLASS: Record<Exclude<BadgeColour, "auto">, string> = {
  grey: "",
  green: " good",
  amber: " warn",
  red: " bad",
  blue: " info",
};

const isColour = (v: unknown): v is Exclude<BadgeColour, "auto"> => typeof v === "string" && v in TONE_CLASS;

/** Values are matched without case or surrounding space: "active" is "Active". */
const keyOf = (value: string) => value.trim().toLowerCase();

/** The column's stored colours, keyed by normalised value; junk is dropped. */
export function parseBadgeColours(raw: string | undefined): Record<string, Exclude<BadgeColour, "auto">> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Exclude<BadgeColour, "auto">> = {};
    for (const [k, v] of Object.entries(parsed)) if (isColour(v)) out[keyOf(k)] = v;
    return out;
  } catch {
    return {};
  }
}

/** The colour a value has been given, or "auto". */
export function badgeColourOf(raw: string | undefined, value: string): BadgeColour {
  return parseBadgeColours(raw)[keyOf(value)] ?? "auto";
}

/** The stored string with one value's colour set; "auto" removes it, and an
 *  empty mapping is stored as "" so the key goes away. */
export function withBadgeColour(raw: string | undefined, value: string, colour: BadgeColour): string {
  const map = parseBadgeColours(raw);
  if (colour === "auto") delete map[keyOf(value)];
  else map[keyOf(value)] = colour;
  return Object.keys(map).length ? JSON.stringify(map) : "";
}

/** The automatic colour, from the words a status usually uses. */
export function autoBadgeTone(value: string): string {
  const s = keyOf(value);
  return s === "active" || s === "enabled" ? " good" : s === "pending" || s === "invited" ? " warn" : "";
}

/** The class suffix for a badge showing `value` in a column with these colours. */
export function badgeTone(raw: string | undefined, value: string): string {
  const colour = badgeColourOf(raw, value);
  return colour === "auto" ? autoBadgeTone(value) : TONE_CLASS[colour];
}

/** What a badge column with no samples or dataset shows (Schematic's status pool). */
export const DEFAULT_BADGE_VALUES = ["Active", "Inactive", "Pending"] as const;

/** Every distinct value a badge column can show, first-seen order: its rows'
 *  own values, then its dataset or sample values, else the default pool. */
export function badgeValues(own: readonly (string | undefined)[], listed: readonly string[], fallback: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const v of [...own, ...(listed.length ? listed : fallback)]) {
    if (!v || !v.trim()) continue;
    if (!seen.has(keyOf(v))) seen.set(keyOf(v), v.trim());
  }
  return [...seen.values()];
}
