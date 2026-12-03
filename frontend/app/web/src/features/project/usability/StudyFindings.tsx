// The Insights and recommendations sub-section: the study's observations
// grouped into insights, each with a recommended fix, supporting quotes and a
// clip, and the public report generated from them.
//
// Every write returns the whole listing (insights in report order, the
// observations, whether the report is behind), so the page simply takes it.
import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDrawer } from "../../../components/ConfirmDrawer";
import { errorMessage } from "../../../core/api";
import { formatDateTime } from "../../../core/format";
import { Card } from "./StudyEditor";
import {
  addInsight,
  CLIP_EXTENSIONS,
  deleteInsight,
  Findings,
  getFindings,
  Insight,
  InsightInput,
  publishReport,
  removeClip,
  reportLink,
  Severity,
  Study,
  unpublishReport,
  updateInsight,
  uploadClip,
} from "./usabilityApi";

const SEVERITIES: { value: Severity; label: string }[] = [
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

type Obs = Findings["observations"][number];

export function StudyFindings({ projectId, study }: { projectId: string; study: Study }) {
  const [data, setData] = useState<Findings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Insight | null>(null);
  const [unsharing, setUnsharing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(
    () =>
      getFindings(projectId, study.id)
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((err) => setError(errorMessage(err))),
    [projectId, study.id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  if (!data) {
    return error ? (
      <div className="usab-warning" role="alert">
        {error}
      </div>
    ) : (
      <div className="muted">Loading…</div>
    );
  }

  const run = async (fn: () => Promise<Findings>) => {
    setError(null);
    setBusy(true);
    try {
      setData(await fn());
    } catch (err) {
      setError(errorMessage(err));
      await load();
    } finally {
      setBusy(false);
    }
  };
  const patch = (i: Insight, body: InsightInput) => run(() => updateInsight(projectId, study.id, i.id, body));

  const taskLabel = (taskId: string | null) => {
    const index = data.tasks.findIndex((t) => t.id === taskId);
    if (index < 0) return "General";
    return `Task ${index + 1}${data.tasks[index].title ? ` · ${data.tasks[index].title}` : ""}`;
  };
  const grouped = new Set(data.insights.flatMap((i) => i.observation_ids));
  const ungrouped = data.observations.filter((o) => !grouped.has(o.id));
  const people = data.participants.length;

  const groupInto = (o: Obs, target: string) => {
    if (target === "new") {
      return run(() => addInsight(projectId, study.id, { title: o.text, observation_ids: [o.id] }));
    }
    const insight = data.insights.find((i) => i.id === target);
    if (insight) return patch(insight, { observation_ids: [...insight.observation_ids, o.id] });
  };

  const report = data.report;
  const copy = () => {
    if (!report) return;
    void navigator.clipboard?.writeText(reportLink(report.token));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="stack">
      {error && (
        <div className="usab-warning" role="alert">
          {error}
        </div>
      )}

      <Card
        title="Public report"
        action={
          report ? (
            <>
              <button type="button" className="btn small ghost" onClick={() => setUnsharing(true)}>
                Stop sharing
              </button>
              <button
                type="button"
                className={`btn small${report.stale ? " primary" : " ghost"}`}
                disabled={busy}
                onClick={() => void run(() => publishReport(projectId, study.id))}
              >
                Update report
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn small primary"
              disabled={busy || data.insights.length === 0}
              onClick={() => void run(() => publishReport(projectId, study.id))}
            >
              Generate public report
            </button>
          )
        }
      >
        {report ? (
          <div className="stack usab-report-share">
            <div className="row">
              <input className="input usab-grow mono" readOnly aria-label="Report link" value={reportLink(report.token)} />
              <button type="button" className="btn small" onClick={copy}>
                {copied ? "Copied" : "Copy link"}
              </button>
              <a className="btn small ghost" href={reportLink(report.token)} target="_blank" rel="noreferrer">
                Open
              </a>
            </div>
            <span className="muted">Generated {formatDateTime(report.published_at)}</span>
            {report.stale && (
              <div className="usab-warning" role="status">
                The insights have changed since the report was generated.
              </div>
            )}
          </div>
        ) : (
          <div className="muted">{data.insights.length === 0 ? "No insights yet." : "Not shared."}</div>
        )}
      </Card>

      {ungrouped.length > 0 && (
        <Card title="Ungrouped observations" note={String(ungrouped.length)}>
          <ul className="usab-obs-list" data-testid="ungrouped">
            {ungrouped.map((o) => (
              <li key={o.id} className="usab-finding-obs">
                <span className="usab-grow">
                  {o.text}
                  <span className="muted"> · {taskLabel(o.task_id)}</span>
                </span>
                <span className="muted usab-obs-count">
                  {o.seen_by.length}
                  {people > 0 && ` / ${people}`}
                </span>
                <select
                  className="input usab-group-select"
                  aria-label={`Group "${o.text}" into`}
                  value=""
                  disabled={busy}
                  onChange={(e) => void groupInto(o, e.target.value)}
                >
                  <option value="" disabled>
                    Group into…
                  </option>
                  <option value="new">New insight</option>
                  {data.insights.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.title}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {data.insights.map((insight) => (
        <InsightCard
          key={insight.id}
          insight={insight}
          data={data}
          busy={busy}
          taskLabel={taskLabel}
          onPatch={(body) => patch(insight, body)}
          onDelete={() => setDeleting(insight)}
          onClip={(file) => run(() => uploadClip(projectId, study.id, insight.id, file))}
          onRemoveClip={() => run(() => removeClip(projectId, study.id, insight.id))}
        />
      ))}

      <AddInsight disabled={busy} onAdd={(title) => run(() => addInsight(projectId, study.id, { title }))} />

      <ConfirmDrawer
        open={deleting !== null}
        title="Delete insight"
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          setData(await deleteInsight(projectId, study.id, deleting.id));
        }}
      >
        <p>
          Delete <b>{deleting?.title}</b>? Its observations go back to ungrouped.
        </p>
      </ConfirmDrawer>
      <ConfirmDrawer
        open={unsharing}
        title="Stop sharing the report"
        onClose={() => setUnsharing(false)}
        onConfirm={async () => {
          setData(await unpublishReport(projectId, study.id));
        }}
      >
        <p>The link stops working for everyone who has it. Generating the report again gives a new link.</p>
      </ConfirmDrawer>
    </div>
  );
}

function InsightCard({
  insight,
  data,
  busy,
  taskLabel,
  onPatch,
  onDelete,
  onClip,
  onRemoveClip,
}: {
  insight: Insight;
  data: Findings;
  busy: boolean;
  taskLabel: (taskId: string | null) => string;
  onPatch: (body: InsightInput) => Promise<void>;
  onDelete: () => void;
  onClip: (file: File) => Promise<void>;
  onRemoveClip: () => Promise<void>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const byId = new Map(data.observations.map((o) => [o.id, o]));
  const mine = insight.observation_ids.map((id) => byId.get(id)).filter((o): o is Obs => o !== undefined);
  const others = data.observations.filter((o) => !insight.observation_ids.includes(o.id));
  const people = data.participants.length;
  const quotes = insight.quotes.map((q) => ({ text: q.text, participant_id: q.participant_id }));

  return (
    <section className="section usab-insight" data-testid="insight">
      <div className="section-head usab-insight-head">
        <input
          key={insight.title}
          className="input usab-insight-title"
          aria-label="Insight"
          defaultValue={insight.title}
          onBlur={(e) => {
            const title = e.target.value.trim();
            if (title && title !== insight.title) void onPatch({ title });
            else e.target.value = insight.title;
          }}
        />
        <select
          className={`input usab-sev-select${insight.severity ? ` usab-sev-${insight.severity}` : ""}`}
          aria-label="Severity"
          value={insight.severity}
          onChange={(e) => void onPatch({ severity: e.target.value as Severity | "" })}
        >
          <option value="">No severity</option>
          {SEVERITIES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <span className="muted usab-obs-count" title={insight.seen_by.join(", ")}>
          {insight.reach}
          {people > 0 && ` / ${people}`} participants
        </span>
        <button type="button" className="btn icon" aria-label="Delete insight" title="Delete" onClick={onDelete}>
          ×
        </button>
      </div>
      <div className="section-body usab-insight-body">
        <div className="usab-insight-col">
          <label className="drawer-field">
            <span className="drawer-field-label">Recommendation</span>
            <textarea
              key={insight.recommendation}
              className="input textarea"
              rows={3}
              defaultValue={insight.recommendation}
              onBlur={(e) => {
                if (e.target.value.trim() !== insight.recommendation) void onPatch({ recommendation: e.target.value });
              }}
            />
          </label>

          <div className="drawer-field">
            <span className="drawer-field-label">Observations</span>
            <ul className="usab-obs-list">
              {mine.map((o) => (
                <li key={o.id} className="usab-finding-obs">
                  <span className="usab-grow">
                    {o.text}
                    <span className="muted"> · {taskLabel(o.task_id)}</span>
                  </span>
                  <span className="muted usab-obs-count">
                    {o.seen_by.length}
                    {people > 0 && ` / ${people}`}
                  </span>
                  <button
                    type="button"
                    className="btn icon"
                    aria-label={`Ungroup "${o.text}"`}
                    title="Ungroup"
                    onClick={() => void onPatch({ observation_ids: insight.observation_ids.filter((id) => id !== o.id) })}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
            {others.length > 0 && (
              <select
                className="input"
                aria-label="Add an observation"
                value=""
                disabled={busy}
                onChange={(e) => void onPatch({ observation_ids: [...insight.observation_ids, e.target.value] })}
              >
                <option value="" disabled>
                  Add an observation…
                </option>
                {others.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.text} ({taskLabel(o.task_id)})
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="usab-insight-col">
          <div className="drawer-field">
            <span className="drawer-field-label">Supporting quotes</span>
            {insight.quotes.length > 0 && (
              <ul className="usab-quotes">
                {insight.quotes.map((q, i) => (
                  <li key={i}>
                    <blockquote>“{q.text}”</blockquote>
                    <span className="muted">{q.code || "Unattributed"}</span>
                    <button
                      type="button"
                      className="btn icon"
                      aria-label={`Remove quote ${i + 1}`}
                      title="Remove"
                      onClick={() => void onPatch({ quotes: quotes.filter((_, j) => j !== i) })}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <AddQuote
              participants={data.participants}
              disabled={busy}
              onAdd={(quote) => onPatch({ quotes: [...quotes, quote] })}
            />
          </div>

          <div className="drawer-field">
            <span className="drawer-field-label">Clip</span>
            {insight.clip?.url && (
              <video className="usab-clip" controls preload="metadata" src={insight.clip.url} aria-label={insight.clip.name} />
            )}
            {insight.clip && !insight.clip.url && <span className="muted">{insight.clip.name}</span>}
            <div className="row">
              <input
                ref={fileInput}
                type="file"
                accept={CLIP_EXTENSIONS}
                hidden
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  setUploading(true);
                  try {
                    await onClip(file);
                  } finally {
                    setUploading(false);
                  }
                }}
              />
              <button type="button" className="btn small" disabled={busy || uploading} onClick={() => fileInput.current?.click()}>
                {uploading ? "Uploading…" : insight.clip ? "Replace clip" : "Add clip"}
              </button>
              {insight.clip && (
                <button type="button" className="btn small ghost" disabled={busy || uploading} onClick={() => void onRemoveClip()}>
                  Remove clip
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function AddQuote({
  participants,
  disabled,
  onAdd,
}: {
  participants: Findings["participants"];
  disabled: boolean;
  onAdd: (quote: { text: string; participant_id: string | null }) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [who, setWho] = useState("");
  const submit = async () => {
    if (!text.trim()) return;
    await onAdd({ text: text.trim(), participant_id: who || null });
    setText("");
  };
  return (
    <div className="usab-add-quote">
      <textarea
        className="input textarea"
        rows={2}
        placeholder="Add a quote"
        aria-label="New quote"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="row">
        <select className="input" aria-label="Said by" value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">Unattributed</option>
          {participants.map((p) => (
            <option key={p.id} value={p.id}>
              {p.code}
            </option>
          ))}
        </select>
        <button type="button" className="btn small" disabled={disabled || !text.trim()} onClick={() => void submit()}>
          Add quote
        </button>
      </div>
    </div>
  );
}

function AddInsight({ disabled, onAdd }: { disabled: boolean; onAdd: (title: string) => Promise<void> }) {
  const [title, setTitle] = useState("");
  const submit = async () => {
    if (!title.trim()) return;
    await onAdd(title.trim());
    setTitle("");
  };
  return (
    <div className="row">
      <input
        className="input usab-grow"
        placeholder="New insight"
        aria-label="New insight"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <button type="button" className="btn small primary" disabled={disabled || !title.trim()} onClick={() => void submit()}>
        Add insight
      </button>
    </div>
  );
}
