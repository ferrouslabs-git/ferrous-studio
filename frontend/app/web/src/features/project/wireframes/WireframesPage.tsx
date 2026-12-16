// A project's wireframes: name, user types and personas it is designed for,
// interface type. Opening one takes you into the studio.
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AutosaveFooter, closeAfterSave } from "../../../components/AutosaveStatus";
import { ConfirmDrawer } from "../../../components/ConfirmDrawer";
import { Drawer, Field } from "../../../components/Drawer";
import { RowMenu } from "../../../components/RowMenu";
import { errorMessage } from "../../../core/api";
import { useIsPhone } from "../../../core/breakpoints";
import { formatDateTime } from "../../../core/format";
import { useAutosave } from "../../../core/useAutosave";
import { useLoad } from "../../../core/useLoad";
import { ImportBundleDrawer } from "../ImportBundleDrawer";
import { usageWireframes } from "../../studio/model/sharedPages";
import { listPersonas, Persona } from "../personas/personasApi";
import { useProject } from "../ProjectLayout";
import { listActors, UseCaseActor } from "../usecases/useCasesApi";
import { snapshotNumbers, snapshotTitle } from "./snapshots";
import {
  copyWireframeVersion,
  createWireframe,
  deleteWireframe,
  listWireframeUsages,
  PageUsage,
  getWireframeExport,
  INTERFACE_TYPES,
  PAGE_WIDTHS,
  PageWidth,
  InterfaceType,
  listWireframes,
  listWireframeVersions,
  ProjectVersion,
  restoreWireframeVersion,
  setWireframeActors,
  setWireframePersonas,
  updateWireframe,
  Wireframe,
} from "./wireframesApi";

interface WireframeDraft {
  name: string;
  interface_type: InterfaceType;
  page_width: PageWidth;
  persona_ids: string[];
  actor_ids: string[];
}

const toggled = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/**
 * Create a wireframe (with a Create button) or edit one (saved as you go;
 * each save sends only the parts that changed, as they are separate calls).
 * Mounted only while open, so closing flushes a pending save.
 */
function WireframeDrawer({
  projectId,
  wireframe,
  actors,
  personas,
  onSaved,
  onClose,
}: {
  projectId: string;
  wireframe: Wireframe | null;
  actors: UseCaseActor[];
  personas: Persona[];
  onSaved: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const initial: WireframeDraft = {
    name: wireframe?.name ?? "",
    interface_type: wireframe?.interface_type ?? "desktop",
    page_width: wireframe?.page_width ?? PAGE_WIDTHS[0],
    persona_ids: wireframe?.persona_ids ?? [],
    actor_ids: wireframe?.actor_ids ?? [],
  };
  const sentRef = useRef(initial);
  const auto = useAutosave<WireframeDraft>(initial, {
    enabled: wireframe !== null,
    validate: (d) => (d.name.trim() ? null : { name: "A wireframe needs a name." }),
    save: async (d) => {
      if (!wireframe) return;
      const sent = sentRef.current;
      if (d.name !== sent.name || d.interface_type !== sent.interface_type || d.page_width !== sent.page_width) {
        await updateWireframe(projectId, wireframe.id, {
          name: d.name.trim(),
          interface_type: d.interface_type,
          page_width: d.page_width,
        });
        sentRef.current = { ...sentRef.current, name: d.name, interface_type: d.interface_type, page_width: d.page_width };
      }
      if (!sameIds(d.persona_ids, sent.persona_ids)) {
        await setWireframePersonas(projectId, wireframe.id, d.persona_ids);
        sentRef.current = { ...sentRef.current, persona_ids: d.persona_ids };
      }
      if (!sameIds(d.actor_ids, sent.actor_ids)) {
        await setWireframeActors(projectId, wireframe.id, d.actor_ids);
        sentRef.current = { ...sentRef.current, actor_ids: d.actor_ids };
      }
      await onSaved();
    },
  });
  const { name, interface_type: interfaceType, page_width: pageWidth, persona_ids: personaIds, actor_ids: actorIds } = auto.value;

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      await createWireframe(projectId, {
        name: name.trim(),
        interface_type: interfaceType,
        page_width: pageWidth,
        persona_ids: personaIds,
        actor_ids: actorIds,
      });
      onClose();
      await onSaved();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open
      title={wireframe ? "Edit wireframe" : "New wireframe"}
      description={wireframe ? "Pages are unaffected." : "Starts with a blank Home page."}
      onClose={wireframe ? () => void closeAfterSave(auto, onClose) : onClose}
      onSubmit={wireframe ? (e) => e.preventDefault() : create}
      footer={
        wireframe ? (
          <AutosaveFooter auto={auto} onClose={onClose} />
        ) : (
          <>
            <button type="button" className="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={saving || !name.trim()}>
              {saving ? "Saving…" : "Create wireframe"}
            </button>
          </>
        )
      }
    >
      <Field label="Name" error={auto.fieldErrors.name}>
        <input
          className="input"
          required
          placeholder="e.g. Customer onboarding"
          aria-invalid={!!auto.fieldErrors.name}
          value={name}
          onChange={(e) => auto.set({ name: e.target.value })}
          onBlur={() => void auto.flush()}
        />
      </Field>
      <Field label="Interface type">
        <select
          className="select"
          value={interfaceType}
          onChange={(e) => auto.set({ interface_type: e.target.value as InterfaceType }, { immediate: true })}
        >
          {INTERFACE_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      {interfaceType === "desktop" && (
        <Field label="Page width">
          <select
            className="select"
            value={pageWidth}
            onChange={(e) => auto.set({ page_width: Number(e.target.value) as PageWidth }, { immediate: true })}
          >
            {PAGE_WIDTHS.map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field
        label="User types"
        hint={
          actors.length
            ? "Which user types from the use case diagram this wireframe serves."
            : "No user types yet — add them in the Use case diagram section."
        }
      >
        <div className="check-list">
          {actors.map((a) => (
            <label key={a.id} className="check-item">
              <input
                type="checkbox"
                checked={actorIds.includes(a.id)}
                onChange={() => auto.set((d) => ({ ...d, actor_ids: toggled(d.actor_ids, a.id) }), { immediate: true })}
              />
              <span>{a.name}</span>
            </label>
          ))}
        </div>
      </Field>
      <Field label="Personas" hint={personas.length ? "Who this wireframe is designed for." : "No personas yet — add them in the Personas section."}>
        <div className="check-list">
          {personas.map((p) => (
            <label key={p.id} className="check-item">
              <input
                type="checkbox"
                checked={personaIds.includes(p.id)}
                onChange={() => auto.set((d) => ({ ...d, persona_ids: toggled(d.persona_ids, p.id) }), { immediate: true })}
              />
              <span>
                {p.name}
                {p.role && <span className="muted"> · {p.role}</span>}
              </span>
            </label>
          ))}
        </div>
      </Field>
      {formError && <div className="status-banner warn">{formError}</div>}
    </Drawer>
  );
}

export function WireframesPage() {
  const { project, orgId, canWrite } = useProject();
  const navigate = useNavigate();
  // A phone cannot edit a wireframe (StudioPage sends it to the preview), so
  // the name opens the preview there directly.
  const isPhone = useIsPhone();
  const location = useLocation();
  const data = useLoad(
    () => Promise.all([listWireframes(project.id), listPersonas(project.id), listActors(project.id)]),
    [project.id],
  );
  /** The drawer's subject: a wireframe being edited, or null for a new one. */
  const [drawer, setDrawer] = useState<{ wireframe: Wireframe | null } | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"active" | "archived" | "all">("active");
  // Row actions outside the drawers (Copy JSON, Archive/Restore): success
  // feedback as a toast, failures in the banner.
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Snapshots drawer: which wireframe's history is open, its snapshots, and
  // the snapshot awaiting restore confirmation.
  const [snapsFor, setSnapsFor] = useState<Wireframe | null>(null);
  const [snaps, setSnaps] = useState<ProjectVersion[] | null>(null);
  const [snapsError, setSnapsError] = useState<string | null>(null);
  // Captured with its display title so the confirm text survives the
  // snapshot list being cleared while the drawers close.
  const [restoring, setRestoring] = useState<{ version: ProjectVersion; title: string } | null>(null);
  // Snapshot being copied into a wireframe of its own, and the copy's name.
  const [copying, setCopying] = useState<{ version: ProjectVersion; title: string } | null>(null);
  const [copyName, setCopyName] = useState("");
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  // Archived wireframe awaiting delete confirmation.
  const [deleting, setDeleting] = useState<Wireframe | null>(null);
  // Other wireframes whose links reach into the one being deleted: its pages
  // may be shared, and those links will dangle once it is gone.
  const [deleteUsages, setDeleteUsages] = useState<PageUsage[]>([]);
  useEffect(() => {
    setDeleteUsages([]);
    if (!deleting) return;
    let live = true;
    listWireframeUsages(project.id, deleting.id)
      .then((u) => live && setDeleteUsages(u))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [deleting, project.id]);
  const [importing, setImporting] = useState(false);

  const [wireframes, personas, actors] = data.data ?? [[], [], []];
  const personaNames = useMemo(() => new Map(personas.map((p) => [p.id, p.name])), [personas]);
  const actorNames = useMemo(() => new Map(actors.map((a) => [a.id, a.name])), [actors]);
  const base = `/orgs/${orgId}/projects/${project.id}/wireframes`;

  // Matches the name and the linked user type/persona names -- the columns the
  // table shows.
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return wireframes.filter((w) => {
      if (statusFilter !== "all" && w.status !== statusFilter) return false;
      if (!q) return true;
      const linked = [
        ...w.actor_ids.map((id) => actorNames.get(id) ?? ""),
        ...w.persona_ids.map((id) => personaNames.get(id) ?? ""),
      ];
      return [w.name, ...linked].some((s) => s.toLowerCase().includes(q));
    });
  }, [wireframes, actorNames, personaNames, query, statusFilter]);
  const previewTarget = wireframes.find((w) => w.status !== "archived") ?? wireframes[0];

  const openDrawer = (w: Wireframe | null) => setDrawer({ wireframe: w });

  const toast = (msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? null : cur)), 2200);
  };

  const copyJson = async (w: Wireframe) => {
    setActionError(null);
    try {
      const doc = await getWireframeExport(project.id, w.id);
      await navigator.clipboard.writeText(JSON.stringify(doc, null, 2));
      toast(`Copied the JSON for "${w.name}"`);
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  // Archiving is reversible (Restore brings it back), so no confirmation. The
  // toast matters here: with the filter on Active, an archived row vanishes.
  const toggleArchived = async (w: Wireframe) => {
    setActionError(null);
    const restoring = w.status === "archived";
    try {
      await updateWireframe(project.id, w.id, { status: restoring ? "active" : "archived" });
      await data.reload();
      toast(`${restoring ? "Restored" : "Archived"} "${w.name}"`);
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };


  const openSnapshots = (w: Wireframe) => {
    setSnapsFor(w);
    setSnaps(null);
    setSnapsError(null);
    listWireframeVersions(project.id, w.id)
      .then(setSnaps)
      .catch((err) => setSnapsError(errorMessage(err)));
  };

  const closeSnapshots = () => {
    setSnapsFor(null);
    setSnaps(null);
    setSnapsError(null);
  };

  // Exiting snapshot preview comes back here asking for that wireframe's
  // snapshots again, so the next one is a click away rather than three. The
  // request is consumed on arrival: a reload must not reopen the drawer.
  const reopenSnapshotsFor = (location.state as { snapshotsFor?: string } | null)?.snapshotsFor;
  useEffect(() => {
    const wireframe = reopenSnapshotsFor ? wireframes.find((w) => w.id === reopenSnapshotsFor) : null;
    if (!wireframe) return;
    navigate(location.pathname, { replace: true, state: null });
    openSnapshots(wireframe);
  }, [reopenSnapshotsFor, wireframes]); // eslint-disable-line react-hooks/exhaustive-deps

  const snapNumbers = useMemo(() => snapshotNumbers(snaps ?? []), [snaps]);
  const titleOf = (v: ProjectVersion) => snapshotTitle(v, snapNumbers.get(v.id));

  /** Preview one snapshot, handing over its number — the preview cannot work
   *  it out from a single snapshot (see snapshots.ts). */
  const previewSnapshot = (w: Wireframe, v: ProjectVersion) =>
    navigate(`${base}/${w.id}/snapshots/${v.id}/preview`, { state: { snapshotTitle: titleOf(v) } });

  const openCopy = (w: Wireframe, v: ProjectVersion) => {
    setCopying({ version: v, title: titleOf(v) });
    // Names are capped at 255 server-side, and this default is two of them.
    setCopyName(`${w.name} (${titleOf(v)})`.slice(0, 255));
    setCopyError(null);
  };

  const copySnapshot = async (e: FormEvent) => {
    e.preventDefault();
    if (!snapsFor || !copying) return;
    setCopyBusy(true);
    setCopyError(null);
    try {
      const created = await copyWireframeVersion(project.id, snapsFor.id, copying.version.id, copyName.trim());
      setCopying(null);
      closeSnapshots();
      await data.reload();
      toast(`Created "${created.name}" from ${copying.title}`);
    } catch (err) {
      setCopyError(errorMessage(err));
    } finally {
      setCopyBusy(false);
    }
  };

  return (
    <div className="page stack">
      <div className="page-head">
        <h1>Wireframes</h1>
        <span className="shell-spacer" />
        {previewTarget && (
          <Link to={`${base}/${previewTarget.id}/preview`} className="btn">
            Preview mode
          </Link>
        )}
        {canWrite && (
          <button className="btn ghost" onClick={() => setImporting(true)}>
            Import…
          </button>
        )}
        {canWrite && (
          <button className="btn primary" onClick={() => openDrawer(null)}>
            New wireframe
          </button>
        )}
      </div>

      {importing && (
        <ImportBundleDrawer
          projectId={project.id}
          orgId={orgId}
          onClose={() => setImporting(false)}
          onImported={data.reload}
        />
      )}

      <div className="toolbar">
        <input
          className="input search"
          type="search"
          placeholder="Search by name, user type or persona"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search wireframes"
        />
        <select
          className="select"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as "active" | "archived" | "all")}
          aria-label="Filter by status"
        >
          <option value="active">Active</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
      </div>

      {actionError && (
        <div className="status-banner warn">
          {actionError}{" "}
          <button className="btn small ghost" onClick={() => setActionError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <section className="section">
        {data.loading && !data.data ? (
          <div className="empty">Loading…</div>
        ) : data.error ? (
          <div className="empty error">{data.error}</div>
        ) : wireframes.length === 0 ? (
          <div className="empty">
            <b>No wireframes yet.</b> {canWrite ? "Create one to start laying out screens." : "Nothing here yet."}
          </div>
        ) : visible.length === 0 ? (
          <div className="empty">No wireframes match the current search and filter.</div>
        ) : (
          <div className="list-scroll">
            <table className="data-table list-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>User types</th>
                  <th>Personas</th>
                  <th>Interface</th>
                  <th>Status</th>
                  <th>Updated</th>
                  <th className="actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((w) => (
                  <tr key={w.id}>
                    <td className="lead">
                      <Link to={isPhone ? `${base}/${w.id}/preview` : `${base}/${w.id}`}>{w.name}</Link>
                    </td>
                    <td data-label="User types">
                      <NameChips ids={w.actor_ids} names={actorNames} />
                    </td>
                    <td data-label="Personas">
                      <NameChips ids={w.persona_ids} names={personaNames} />
                    </td>
                    <td data-label="Interface">
                      <span className="badge accent">{interfaceLabel(w.interface_type)}</span>
                    </td>
                    <td data-label="Status">
                      <span className={w.status === "archived" ? "badge" : "badge good"}>
                        {w.status === "archived" ? "Archived" : "Active"}
                      </span>
                    </td>
                    <td className="muted" data-label="Updated">
                      {new Date(w.updated_at).toLocaleDateString()}
                    </td>
                    <td className="actions">
                      <RowMenu
                        label={`Actions for ${w.name}`}
                        items={[
                          { label: "Open", onSelect: () => navigate(`${base}/${w.id}`) },
                          { label: "Preview", onSelect: () => navigate(`${base}/${w.id}/preview`) },
                          { label: "Copy JSON", onSelect: () => void copyJson(w) },
                          { label: "Snapshots", onSelect: () => openSnapshots(w) },
                          { label: "Audit log", onSelect: () => navigate(`${base}/${w.id}/audit`) },
                          ...(canWrite
                            ? [
                                { label: "Edit", onSelect: () => openDrawer(w) },
                                {
                                  label: w.status === "archived" ? "Restore" : "Archive",
                                  onSelect: () => void toggleArchived(w),
                                },
                                // Hard delete only once archived -- archiving is
                                // the reversible step in front of it.
                                ...(w.status === "archived"
                                  ? [{ label: "Delete", onSelect: () => setDeleting(w), danger: true }]
                                  : []),
                              ]
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {drawer && (
        <WireframeDrawer
          key={drawer.wireframe?.id ?? "new"}
          projectId={project.id}
          wireframe={drawer.wireframe}
          actors={actors}
          personas={personas}
          onSaved={data.reload}
          onClose={() => setDrawer(null)}
        />
      )}

      <Drawer open={snapsFor !== null} title="Snapshots" description={snapsFor?.name} onClose={closeSnapshots} width={560}>
        {snapsError ? (
          <div className="status-banner warn">{snapsError}</div>
        ) : snaps === null ? (
          <div className="empty">Loading…</div>
        ) : snaps.length === 0 ? (
          <div className="empty">
            <b>No snapshots yet.</b>
            {canWrite && " Save one from the studio's top bar."}
          </div>
        ) : (
          <div className="snapshot-list">
            {snaps.map((v) => (
              <div key={v.id} className="snapshot-row">
                <div className="snapshot-name">
                  <b>{titleOf(v)}</b>
                  <span className="muted">{formatDateTime(v.created_at)}</span>
                </div>
                <div className="snapshot-actions">
                  <button className="btn small ghost" onClick={() => snapsFor && previewSnapshot(snapsFor, v)}>
                    Preview
                  </button>
                  {canWrite && (
                    <>
                      <button className="btn small ghost" onClick={() => setRestoring({ version: v, title: titleOf(v) })}>
                        Restore
                      </button>
                      <button className="btn small ghost" onClick={() => snapsFor && openCopy(snapsFor, v)}>
                        New wireframe
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Drawer>

      <ConfirmDrawer
        open={restoring !== null}
        title="Restore snapshot"
        confirmLabel="Restore"
        onClose={() => setRestoring(null)}
        onConfirm={async () => {
          if (!snapsFor || !restoring) return;
          await restoreWireframeVersion(project.id, snapsFor.id, restoring.version.id);
          closeSnapshots();
          await data.reload();
        }}
      >
        <p>
          Replace the current pages of <b>{snapsFor?.name}</b> with <b>{restoring?.title}</b>? The current pages are kept
          as an automatic backup snapshot.
        </p>
      </ConfirmDrawer>

      <Drawer
        open={copying !== null}
        title="New wireframe from snapshot"
        description={copying?.title}
        onClose={() => setCopying(null)}
        onSubmit={copySnapshot}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setCopying(null)} disabled={copyBusy}>
              Cancel
            </button>
            <button className="btn primary" disabled={copyBusy || !copyName.trim()}>
              {copyBusy ? "Creating…" : "Create wireframe"}
            </button>
          </>
        }
      >
        <p className="confirm-body">
          Copies the pages <b>{snapsFor?.name}</b> had when <b>{copying?.title}</b> was saved into a new wireframe. The
          original is untouched.
        </p>
        <Field label="Name">
          <input className="input" required maxLength={255} value={copyName} onChange={(e) => setCopyName(e.target.value)} />
        </Field>
        {copyError && <div className="status-banner warn">{copyError}</div>}
      </Drawer>

      <ConfirmDrawer
        open={deleting !== null}
        title="Delete wireframe"
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          await deleteWireframe(project.id, deleting.id);
          await data.reload();
          toast(`Deleted "${deleting.name}"`);
        }}
      >
        <p>
          Permanently delete <b>{deleting?.name}</b>? Its pages and snapshots are deleted with it. This cannot be
          undone.
        </p>
        {deleteUsages.length > 0 && (
          <p className="status-banner warn">
            Its pages are used by {usageWireframes(deleteUsages)}. Links there will show as a missing page.
          </p>
        )}
      </ConfirmDrawer>

      <div className={`toast${toastMsg ? " show" : ""}`}>{toastMsg}</div>
    </div>
  );
}

export function interfaceLabel(t: InterfaceType): string {
  return INTERFACE_TYPES.find((x) => x.value === t)?.label ?? t;
}

function NameChips({ ids, names }: { ids: string[]; names: Map<string, string> }) {
  if (ids.length === 0) return <span className="muted">—</span>;
  return (
    <span className="chips">
      {ids.map((id) => (
        <span key={id} className="badge">
          {names.get(id) ?? "Unknown"}
        </span>
      ))}
    </span>
  );
}
