// The Insights and recommendations sub-section: the study's insights as a
// list in report order, each opening the insight drawer, and the public
// report generated from them. Insights are added from the "Add insight"
// button in the study's tab bar (StudyPage), which bumps `version` here.
import { useCallback, useEffect, useState } from "react";
import { ConfirmDrawer } from "../../../components/ConfirmDrawer";
import { Badges, ListColumn, ListTable, NameCell } from "../../../components/ListTable";
import { errorMessage } from "../../../core/api";
import { formatDateTime } from "../../../core/format";
import { InsightDrawer } from "./InsightDrawer";
import { Card } from "./StudyEditor";
import {
  deleteInsight,
  Findings,
  getFindings,
  Insight,
  publishReport,
  reportLink,
  Study,
  unpublishReport,
} from "./usabilityApi";

const SEVERITY_LABEL = { high: "High", medium: "Medium", low: "Low" } as const;

export function StudyFindings({ projectId, study, version }: { projectId: string; study: Study; version: number }) {
  const [data, setData] = useState<Findings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Insight | null>(null);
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
  }, [load, version]);

  const run = async (fn: () => Promise<Findings>) => {
    setError(null);
    setBusy(true);
    try {
      setData(await fn());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const report = data?.report ?? null;
  const copy = () => {
    if (!report) return;
    void navigator.clipboard?.writeText(reportLink(report.token));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const columns: ListColumn<Insight>[] = [
    {
      header: "Insight",
      className: "primary",
      render: (i) => (
        <NameCell onOpen={() => setEditing(i)} sub={i.recommendation || undefined}>
          {i.title}
        </NameCell>
      ),
    },
    {
      header: "Severity",
      render: (i) =>
        i.severity ? (
          <span className={`badge usab-sev usab-sev-${i.severity}`}>{SEVERITY_LABEL[i.severity]}</span>
        ) : (
          <span className="muted">–</span>
        ),
    },
    { header: "Quotes", className: "num", render: (i) => i.quotes.length || "–" },
    {
      header: "Media",
      render: (i) => {
        const shots = i.screenshots.length;
        if (!i.clip && shots === 0) return <span className="muted">–</span>;
        return (
          <Badges>
            {i.clip && <span className="badge muted">Clip</span>}
            {shots > 0 && (
              <span className="badge muted">
                {shots} screenshot{shots === 1 ? "" : "s"}
              </span>
            )}
          </Badges>
        );
      },
    },
  ];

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
              disabled={busy || !data || data.insights.length === 0}
              onClick={() => void run(() => publishReport(projectId, study.id))}
            >
              Generate public report
            </button>
          )
        }
      >
        {report ? (
          <div className="stack">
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
          <div className="muted">Not shared.</div>
        )}
      </Card>

      <ListTable
        title="Insights"
        columns={columns}
        rows={data?.insights ?? []}
        rowKey={(i) => i.id}
        rowLabel={(i) => i.title}
        loading={!data && !error}
        empty={<div className="empty">No insights yet.</div>}
        actions={(i) => [
          { label: "Edit", onSelect: () => setEditing(i) },
          { label: "Delete", danger: true, onSelect: () => setDeleting(i) },
        ]}
      />

      {editing && data && (
        <InsightDrawer
          key={editing.id}
          projectId={projectId}
          studyId={study.id}
          insight={editing}
          participants={data.participants}
          onClose={() => setEditing(null)}
          onSaved={(findings) => setData(findings)}
        />
      )}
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
          Delete <b>{deleting?.title}</b> with its quotes, clip and screenshots?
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
