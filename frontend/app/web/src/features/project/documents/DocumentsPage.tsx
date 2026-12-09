// A project's uploaded files and Google Drive links. Uploads go straight to S3
// (see documentsApi); the list shows what has been confirmed plus anything
// still in flight. A link opens Drive directly.
import { FormEvent, useMemo, useRef, useState } from "react";
import { ConfirmDrawer } from "../../../components/ConfirmDrawer";
import { Drawer, Field } from "../../../components/Drawer";
import { ListTable, NameCell } from "../../../components/ListTable";
import { ListToolbar, matches } from "../../../components/ListToolbar";
import { errorMessage } from "../../../core/api";
import { formatBytes, formatDate } from "../../../core/format";
import { useLoad } from "../../../core/useLoad";
import { useProject } from "../ProjectLayout";
import {
  ACCEPTED_EXTENSIONS,
  addDocumentLink,
  deleteDocument,
  getDownloadUrl,
  listDocuments,
  ProjectDocument,
  uploadDocument,
  UploadPhase,
} from "./documentsApi";

/** Google Workspace MIME type (set by the server from the link) -> label. */
const DRIVE_KINDS: Record<string, string> = {
  "application/vnd.google-apps.document": "Google Doc",
  "application/vnd.google-apps.spreadsheet": "Google Sheet",
  "application/vnd.google-apps.presentation": "Google Slides",
  "application/vnd.google-apps.form": "Google Form",
  "application/vnd.google-apps.drawing": "Google Drawing",
  "application/vnd.google-apps.folder": "Drive folder",
  "application/vnd.google-apps.file": "Drive file",
};

const PHASE_LABEL: Record<UploadPhase, string> = {
  requesting: "Preparing…",
  uploading: "Uploading…",
  confirming: "Checking…",
};

export function DocumentsPage() {
  const { project, canWrite } = useProject();
  const documents = useLoad(() => listDocuments(project.id), [project.id]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<UploadPhase | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProjectDocument | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkName, setLinkName] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkSaving, setLinkSaving] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const [query, setQuery] = useState("");

  const openDrawer = () => {
    setFile(null);
    setPhase(null);
    setFormError(null);
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    abortRef.current?.abort();
    setDrawerOpen(false);
  };

  const upload = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setFormError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await uploadDocument(project.id, file, { onPhase: setPhase, signal: controller.signal });
      setDrawerOpen(false);
      await documents.reload();
    } catch (err) {
      if (!controller.signal.aborted) setFormError(errorMessage(err));
    } finally {
      setPhase(null);
      abortRef.current = null;
    }
  };

  const openLinkDrawer = () => {
    setLinkName("");
    setLinkUrl("");
    setLinkError(null);
    setLinkOpen(true);
  };

  const saveLink = async (e: FormEvent) => {
    e.preventDefault();
    setLinkError(null);
    setLinkSaving(true);
    try {
      await addDocumentLink(project.id, { name: linkName.trim(), url: linkUrl.trim() });
      setLinkOpen(false);
      await documents.reload();
    } catch (err) {
      setLinkError(errorMessage(err));
    } finally {
      setLinkSaving(false);
    }
  };

  const download = async (doc: ProjectDocument) => {
    if (doc.link_url) {
      window.open(doc.link_url, "_blank", "noopener,noreferrer");
      return;
    }
    setError(null);
    try {
      const { url } = await getDownloadUrl(project.id, doc.id);
      window.open(url, "_blank", "noopener");
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const all = documents.data ?? [];
  const visible = useMemo(() => all.filter((d) => matches(query, d.filename)), [all, query]);
  const filtered = query.trim() !== "";
  const busy = phase !== null;

  return (
    <div className="page stack">
      <div className="page-head">
        <h1>Documents</h1>
        <span className="shell-spacer" />
        {canWrite && (
          <>
            <button className="btn" onClick={openLinkDrawer}>
              Add Drive link
            </button>
            <button className="btn primary" onClick={openDrawer}>
              Upload
            </button>
          </>
        )}
      </div>

      <ListToolbar
        search={{ value: query, onChange: setQuery, placeholder: "Search by file name", label: "Search documents" }}
        count={{ visible: visible.length, total: all.length, noun: ["document", "documents"] }}
      />

      {error && <div className="status-banner warn">{error}</div>}

      <ListTable
        columns={[
          {
            header: "Document",
            className: "primary",
            // The name downloads the file once it is safely stored; until then
            // it is only a name, with the upload's progress beneath it.
            render: (d) => (
              <NameCell
                sub={d.status === "pending" ? "Uploading…" : undefined}
                onOpen={d.status === "uploaded" ? () => void download(d) : undefined}
              >
                {d.filename}
              </NameCell>
            ),
          },
          { header: "Type", render: (d) => <span className="badge muted">{typeLabel(d)}</span> },
          { header: "Size", className: "muted", render: (d) => (d.link_url ? "—" : formatBytes(d.size_bytes)) },
          { header: "Added", className: "muted when", render: (d) => formatDate(d.confirmed_at ?? d.created_at) },
        ]}
        rows={visible}
        rowKey={(d) => d.id}
        rowLabel={(d) => d.filename}
        actions={(d) => [
          ...(d.status === "uploaded"
            ? [{ label: d.link_url ? "Open in Drive" : "Download", onSelect: () => void download(d) }]
            : []),
          ...(canWrite ? [{ label: "Delete", danger: true, onSelect: () => setDeleting(d) }] : []),
        ]}
        loading={documents.loading}
        error={documents.error}
        empty={
          filtered ? (
            "No documents match this search."
          ) : (
            <>
              <b>No documents yet.</b>{" "}
              {canWrite ? "Upload or link transcripts, briefs or reference material." : "Nothing here yet."}
            </>
          )
        }
      />

      <Drawer
        open={drawerOpen}
        title="Upload document"
        description="Transcripts, briefs, reference material. Text, Markdown, PDF, Word and images."
        onClose={closeDrawer}
        onSubmit={upload}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={closeDrawer}>
              {busy ? "Cancel upload" : "Cancel"}
            </button>
            <button className="btn primary" disabled={!file || busy}>
              {busy ? PHASE_LABEL[phase!] : "Upload"}
            </button>
          </>
        }
      >
        <Field label="File" hint="Up to 25 MB.">
          <input
            className="input"
            type="file"
            accept={ACCEPTED_EXTENSIONS}
            disabled={busy}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </Field>
        {file && (
          <div className="muted" style={{ fontSize: 12 }}>
            {file.name} · {formatBytes(file.size)}
          </div>
        )}
        {formError && <div className="status-banner warn">{formError}</div>}
      </Drawer>

      <Drawer
        open={linkOpen}
        title="Add Google Drive link"
        onClose={() => setLinkOpen(false)}
        onSubmit={saveLink}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setLinkOpen(false)}>
              Cancel
            </button>
            <button className="btn primary" disabled={!linkName.trim() || !linkUrl.trim() || linkSaving}>
              {linkSaving ? "Adding…" : "Add link"}
            </button>
          </>
        }
      >
        <Field label="Name">
          <input
            className="input"
            value={linkName}
            maxLength={255}
            autoFocus
            onChange={(e) => setLinkName(e.target.value)}
          />
        </Field>
        <Field label="Drive link">
          <input
            className="input"
            type="url"
            inputMode="url"
            placeholder="https://docs.google.com/…"
            value={linkUrl}
            maxLength={2048}
            onChange={(e) => setLinkUrl(e.target.value)}
          />
        </Field>
        {linkError && <div className="status-banner warn">{linkError}</div>}
      </Drawer>

      <ConfirmDrawer
        open={deleting !== null}
        title="Delete document"
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          await deleteDocument(project.id, deleting.id);
          await documents.reload();
        }}
      >
        <p>
          {deleting?.link_url ? (
            <>
              Remove the link to <b>{deleting.filename}</b>? The file stays in Google Drive.
            </>
          ) : (
            <>
              Permanently delete <b>{deleting?.filename}</b>? This cannot be undone.
            </>
          )}
        </p>
      </ConfirmDrawer>
    </div>
  );
}

function typeLabel(d: ProjectDocument): string {
  if (d.link_url) return DRIVE_KINDS[d.content_type] ?? "Drive link";
  const ext = d.filename.includes(".") ? d.filename.split(".").pop()!.toUpperCase() : "";
  return ext || d.content_type;
}
