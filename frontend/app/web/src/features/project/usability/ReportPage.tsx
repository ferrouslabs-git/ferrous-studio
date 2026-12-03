// Where a study's public findings report lands: /report/:token.
//
// Public, like the participant and booking pages: no account, and holding the
// link is the proof. It shows the snapshot taken when the report was last
// generated, with participants by code only. Clips play from short-lived
// storage links signed when the page loads.
import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { errorMessage } from "../../../core/api";
import { formatDate } from "../../../core/format";
import { useFixedTheme } from "../../../core/theme";
import { getReport, Report } from "./usabilityApi";
import { clock } from "./usabilityModel";

const SEVERITY_LABEL = { high: "High severity", medium: "Medium severity", low: "Low severity" } as const;

const percent = (v: number | null) => (v == null ? "–" : `${Math.round(v * 100)}%`);
const outOfTen = (v: number | null) => (v == null ? "–" : `${v.toFixed(1)} / 10`);

export function ReportPage() {
  // A report reads the same for everyone, whatever theme the browser last used.
  useFixedTheme("light");
  const { token = "" } = useParams();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getReport(token)
      .then((r) => {
        setReport(r);
        document.title = r.title;
      })
      .catch((err) => setError(errorMessage(err)));
  }, [token]);

  if (error || !report) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          {error ? (
            <>
              <h1>This report is not available</h1>
              <p>{error}</p>
            </>
          ) : (
            <p>Loading…</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <main className="ureport">
      <header className="ureport-head">
        <div className="ustudy-eyebrow">Usability study findings</div>
        <h1>{report.title}</h1>
        <p className="ureport-meta">
          {[
            report.organisation,
            formatDate(report.published_at),
            `${report.participants} ${report.participants === 1 ? "participant" : "participants"}`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <button type="button" className="btn small ghost ureport-print" onClick={() => window.print()}>
          Print or save as PDF
        </button>
      </header>

      {report.research_questions.length > 0 && (
        <section className="ureport-block">
          <h2>Research questions</h2>
          <ol className="ureport-list">
            {report.research_questions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ol>
        </section>
      )}

      {report.tasks.length > 0 && (
        <section className="ureport-block">
          <h2>Tasks at a glance</h2>
          <div className="usab-scroll">
            <table className="usab-table ureport-tasks">
              <thead>
                <tr>
                  <th>Task</th>
                  <th className="num">Completed unaided</th>
                  <th className="num">Average time</th>
                  <th className="num">Ease</th>
                </tr>
              </thead>
              <tbody>
                {report.tasks.map((t) => (
                  <tr key={t.title}>
                    <td>{t.title}</td>
                    <td className="num">{percent(t.success)}</td>
                    <td className="num">{clock(t.time_seconds == null ? null : Math.round(t.time_seconds))}</td>
                    <td className="num">{outOfTen(t.rating)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="ureport-block">
        <h2>Insights and recommendations</h2>
        {report.insights.length === 0 && <p className="muted">No insights in this report.</p>}
        <ol className="ureport-insights">
          {report.insights.map((insight, n) => (
            <li key={insight.id} className="ureport-insight">
              <div className="ureport-insight-head">
                <span className="ureport-num">{n + 1}</span>
                <h3>{insight.title}</h3>
              </div>
              {insight.severity && (
                <div className="ureport-tags">
                  <span className={`badge usab-sev usab-sev-${insight.severity}`}>{SEVERITY_LABEL[insight.severity]}</span>
                </div>
              )}

              {insight.recommendation && (
                <div className="ureport-reco">
                  <b>Recommendation</b>
                  <p>{insight.recommendation}</p>
                </div>
              )}

              <div className={insight.clip?.url ? "ureport-cols" : undefined}>
                <div>
                  {insight.quotes.length > 0 && (
                    <>
                      <h4>In their words</h4>
                      {insight.quotes.map((q, i) => (
                        <blockquote key={i} className="ureport-quote">
                          “{q.text}”{q.code && <cite>{q.code}</cite>}
                        </blockquote>
                      ))}
                    </>
                  )}
                </div>
                {insight.clip?.url && (
                  <video className="usab-clip" controls preload="metadata" src={insight.clip.url} aria-label={insight.clip.name} />
                )}
              </div>
              {insight.screenshots.some((s) => s.url) && (
                <div className="ureport-shots">
                  {insight.screenshots.map((s, i) => s.url && <Shot key={i} url={s.url} name={s.name} />)}
                </div>
              )}
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}

/**
 * A screenshot, fetched and drawn into a canvas. Not an <img src>: the link is
 * on the storage host, which the app's CSP (`img-src 'self' data:`) refuses,
 * while `connect-src` allows the fetch. It also prints like an image.
 */
function Shot({ url, name }: { url: string; name: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let bitmap: ImageBitmap | null = null;
    let live = true;
    fetch(url)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((blob) => createImageBitmap(blob))
      .then((b) => {
        bitmap = b;
        const canvas = ref.current;
        if (!live || !canvas) return;
        canvas.width = b.width;
        canvas.height = b.height;
        canvas.getContext("2d")?.drawImage(b, 0, 0);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      bitmap?.close();
    };
  }, [url]);
  if (failed) return <p className="muted">{name} could not be loaded.</p>;
  return <canvas ref={ref} className="ureport-shot" role="img" aria-label={name} />;
}
