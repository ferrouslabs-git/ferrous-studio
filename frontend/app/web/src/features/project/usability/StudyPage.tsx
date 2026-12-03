// One usability study. Everything about a round of testing lives under it, as
// sub-sections: the study itself (what is tested), the booking emails and the
// times participants can book, its participants, the observation capture for
// each participant, the study's observations, the participants' answers, and
// the insights and recommendations the public report is generated from.
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { errorMessage } from "../../../core/api";
import { useLoad } from "../../../core/useLoad";
import { useProject } from "../ProjectLayout";
import { StudyAnswers } from "./StudyAnswers";
import { StudyCapture } from "./StudyCapture";
import { StudyEditor } from "./StudyEditor";
import { StudyEmails } from "./StudyEmails";
import { InsightDrawer } from "./InsightDrawer";
import { StudyFindings } from "./StudyFindings";
import { StudyObservations } from "./StudyObservations";
import { StudyParticipants } from "./StudyParticipants";
import { StudySlots } from "./StudySlots";
import { getStudy, updateStudy } from "./usabilityApi";

const SECTIONS = [
  { id: "study", label: "Study" },
  { id: "emails", label: "Emails" },
  { id: "slots", label: "Slots" },
  { id: "participants", label: "Participants" },
  { id: "capture", label: "Observation capture" },
  { id: "observations", label: "Observations" },
  { id: "answers", label: "Answers" },
  { id: "insights", label: "Insights & recommendations" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

/** The tabs whose bar carries "Add insight". */
const INSIGHT_TABS = new Set<SectionId>(["observations", "answers", "insights"]);

export function StudyPage() {
  const { project, canWriteBoard } = useProject();
  const { orgId = "", studyId = "", section, participantId } = useParams();
  const navigate = useNavigate();
  const study = useLoad(() => getStudy(project.id, studyId), [project.id, studyId]);
  const [error, setError] = useState<string | null>(null);
  // The insight drawer opened from the tab bar, and the title last added
  // from it (a readout on the tabs that do not list insights).
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  // Bumped on each add, so the Insights & recommendations list reloads.
  const [insightsVersion, setInsightsVersion] = useState(0);

  const active: SectionId = SECTIONS.some((s) => s.id === section) ? (section as SectionId) : "study";
  const root = `/orgs/${orgId}/projects/${project.id}/usability`;
  const go = (id: SectionId, participant?: string) =>
    navigate(`${root}/${studyId}${id === "study" ? "" : `/${id}`}${participant ? `/${participant}` : ""}`);

  if (!canWriteBoard) {
    return (
      <div className="page stack">
        <div className="empty">
          <b>Usability studies are run by organisation admins.</b>
        </div>
      </div>
    );
  }
  if (study.loading && !study.data) return <div className="page muted">Loading…</div>;
  if (study.error || !study.data) {
    return (
      <div className="page stack">
        <div className="usab-warning" role="alert">
          {study.error ?? "Study not found."}
        </div>
        <div>
          <button className="btn ghost" onClick={() => navigate(root)}>
            All studies
          </button>
        </div>
      </div>
    );
  }
  const data = study.data;
  const closed = data.status === "closed";

  const setStatus = async (status: "open" | "closed") => {
    setError(null);
    try {
      await updateStudy(project.id, data.id, { status });
      await study.reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="page stack usab-page">
      <div className="page-head">
        <h1>{data.name}</h1>
        <span className="shell-spacer" />
        <button className="btn ghost" onClick={() => void setStatus(closed ? "open" : "closed")}>
          {closed ? "Reopen study" : "Close study"}
        </button>
      </div>
      {closed && (
        <div className="usab-warning" role="status">
          This study is closed, so its participants' links no longer work.
        </div>
      )}
      {error && (
        <div className="usab-warning" role="alert">
          {error}
        </div>
      )}

      <div className="page-subtabs" role="tablist" aria-label="Study">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={active === s.id}
            className={`page-subtab${active === s.id ? " active" : ""}`}
            onClick={() => go(s.id)}
          >
            {s.label}
            {s.id === "participants" && <span className="page-subtab-count">{data.participant_list.length}</span>}
          </button>
        ))}
        {INSIGHT_TABS.has(active) && (
          <>
            <span className="shell-spacer" />
            <button
              type="button"
              className="btn small primary usab-add-insight"
              onClick={() => {
                setAdded(null);
                setAdding(true);
              }}
            >
              Add insight
            </button>
          </>
        )}
      </div>
      {added && active !== "insights" && (
        <div className="usab-added" role="status">
          <span>
            Added <b>{added}</b>.
          </span>
          <button type="button" className="btn small ghost" onClick={() => go("insights")}>
            View insights
          </button>
        </div>
      )}
      {adding && (
        <InsightDrawer
          projectId={project.id}
          studyId={data.id}
          insight={null}
          participants={data.participant_list.map((p) => ({ id: p.id, code: p.code }))}
          onClose={() => setAdding(false)}
          onSaved={(findings, insightId) => {
            setInsightsVersion((v) => v + 1);
            setAdded(findings.insights.find((i) => i.id === insightId)?.title ?? null);
          }}
        />
      )}

      {active === "study" && <StudyEditor key={data.id} projectId={project.id} study={data} onSaved={study.reload} />}
      {active === "emails" && <StudyEmails key={data.id} projectId={project.id} study={data} onSaved={study.reload} />}
      {active === "slots" && <StudySlots key={data.id} projectId={project.id} study={data} onSaved={study.reload} />}
      {active === "participants" && (
        <StudyParticipants
          projectId={project.id}
          study={data}
          onChanged={study.reload}
          onOpenCapture={(id) => go("capture", id)}
        />
      )}
      {active === "capture" && (
        <StudyCapture
          projectId={project.id}
          study={data}
          participantId={participantId}
          onPick={(id) => go("capture", id)}
        />
      )}
      {active === "observations" && <StudyObservations projectId={project.id} study={data} />}
      {active === "answers" && <StudyAnswers projectId={project.id} study={data} />}
      {active === "insights" && <StudyFindings projectId={project.id} study={data} version={insightsVersion} />}
    </div>
  );
}
