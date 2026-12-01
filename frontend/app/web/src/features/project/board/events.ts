// Activity-feed helpers, ported from the reference app's static/js/activity.js.
// Studio events carry entity_type/entity_id and a server-written `detail`
// (see eventsApi.ts); the entity's human id and the actor's name are looked
// up by the caller, so this stays a pure module.
import { DELIVERY_STATUS_LABEL, ST_LABEL } from "./constants";
import type { BoardEvent } from "./eventsApi";
import type { RequirementStatus } from "./requirementsApi";
import type { DeliveryStatus } from "./sprintsApi";

export function relTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`).getTime();
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  if (s < 86400 * 14) return Math.floor(s / 86400) + "d ago";
  return iso.slice(0, 10);
}

export type EventVerb = "created" | "updated" | "deleted" | "archived" | "restored" | "shipped" | "unshipped" | "commented" | "uploaded" | "other";

export function eventVerb(action: string): EventVerb {
  if (action === "comment.created" || action === "commented") return "commented";
  if (action === "comment.edited") return "updated";
  const verb = action.includes(".") ? action.split(".")[1] : action;
  if (
    verb === "created" ||
    verb === "updated" ||
    verb === "deleted" ||
    verb === "archived" ||
    verb === "restored" ||
    verb === "shipped" ||
    verb === "unshipped" ||
    verb === "uploaded"
  ) {
    return verb;
  }
  return "other";
}

export const EV_GLYPH: Record<EventVerb, string> = {
  created: "＋",
  updated: "✎",
  deleted: "🗑",
  archived: "🗄",
  restored: "↶",
  shipped: "🚀",
  unshipped: "↶",
  commented: "💬",
  uploaded: "📎",
  other: "·",
};

const isChange = (v: unknown): v is { from?: unknown; to?: unknown } =>
  !!v && typeof v === "object" && ("from" in (v as object) || "to" in (v as object));

const show = (v: unknown, resolve?: (v: unknown) => string | null): string => {
  if (v == null || v === "") return "—";
  const r = resolve?.(v);
  if (r) return r;
  return typeof v === "string" ? v : JSON.stringify(v);
};

// A status is STORED space-free and read back here, so the feed labels it
// on the way out -- "status: Not started → In progress", not "NotStarted →
// InProgress". Events written before the 2026-09-14 rename hold the old
// values, which fall through unlabelled and still read correctly.
const STATUS_FIELDS = new Set(["status", "blocked_from", "state"]);

const statusLabel = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  return ST_LABEL[v as RequirementStatus] ?? DELIVERY_STATUS_LABEL[v as DeliveryStatus] ?? null;
};

// "created epic — Bulk import", "updated requirement — status: Not started → In progress".
// `resolveValue` lets the caller turn a uuid in a diff into a human id.
export function evSummary(e: BoardEvent, resolveValue?: (field: string, v: unknown) => string | null): string {
  const d = e.detail ?? {};
  const kind = e.entity_type;
  const verb = eventVerb(e.action);
  const name = String(d.title ?? d.name ?? d.text ?? d.excerpt ?? "");
  if (e.action === "comment.edited") return `edited a comment${d.excerpt ? `: ${String(d.excerpt)}` : ""}`;
  if (verb === "created") return `created ${kind}${name ? ` — ${name}` : ""}`;
  if (verb === "deleted") return `deleted ${kind}${name ? ` — ${name}` : ""}`;
  if (verb === "archived") return `archived ${kind}${name ? ` — ${name}` : ""}`;
  if (verb === "restored") return `restored ${kind}${name ? ` — ${name}` : ""}`;
  if (verb === "commented") return `commented${d.excerpt ? `: ${String(d.excerpt)}` : ""}`;
  if (verb === "shipped" || verb === "unshipped") {
    // A move off Live says where the release went; older events carry no `to`.
    const to = verb === "unshipped" ? statusLabel(d.to) : null;
    return `${verb === "shipped" ? "shipped" : "un-shipped"} ${kind}${name ? ` — ${name}` : ""}${to ? ` (→ ${to})` : ""}`;
  }
  if (verb === "uploaded") return `attached ${d.filename ? String(d.filename) : "a file"}`;
  if (verb === "updated") {
    const parts = Object.entries(d)
      .filter(([, v]) => isChange(v))
      .map(([k, v]) => {
        const c = v as { from?: unknown; to?: unknown };
        const res = (x: unknown) => resolveValue?.(k, x) ?? (STATUS_FIELDS.has(k) ? statusLabel(x) : null);
        return `${k.replace(/_id$/, "")}: ${show(c.from, res)} → ${show(c.to, res)}`;
      });
    return `updated ${kind}${parts.length ? ` — ${parts.join(" · ")}` : ""}`;
  }
  return e.action;
}
