import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useParams } from "react-router-dom";
import { AppShell } from "./app/AppShell";
import { HomeRedirect } from "./app/HomeRedirect";
import { ProtectedRoute } from "./app/ProtectedRoute";
import { SessionProvider, useSession } from "./app/session";
import { AdminDatasetsPage } from "./features/admin/AdminDatasetsPage";
import { AdminKanbanPage } from "./features/admin/AdminKanbanPage";
import { CloudOpsCostsPage } from "./features/admin/CloudOpsCostsPage";
import { CloudOpsResourcesPage } from "./features/admin/CloudOpsResourcesPage";
import { AdminOrgsPage } from "./features/admin/AdminOrgsPage";
import { AdminProjectsPage } from "./features/admin/AdminProjectsPage";
import { AdminUsersPage } from "./features/admin/AdminUsersPage";
import { AuthCallbackPage, ForgotPasswordPage, LoginPage } from "./features/auth/LoginPage";
import { LandingPage } from "./features/marketing/LandingPage";
import { InvitePage } from "./features/onboarding/InvitePage";
import { PendingPage } from "./features/onboarding/PendingPage";
import { OrgAuditPage } from "./features/orgs/OrgAuditPage";
import { OrgGitHubPage } from "./features/orgs/OrgGitHubPage";
import { OrgSlackPage } from "./features/orgs/OrgSlackPage";
import { OrgPage } from "./features/orgs/OrgPage";
import { RoleCatalogueProvider } from "./features/orgs/roleLabels";
import { DiagramsPage } from "./features/project/diagrams/DiagramsPage";
import { DocumentsPage } from "./features/project/documents/DocumentsPage";
import { BoardProvider } from "./features/project/board/boardData";
import { PlanRedirect, UnscheduledRedirect } from "./features/project/board/redirects";
import { EpicDetailPage } from "./features/project/epics/EpicDetailPage";
import { EpicsPage } from "./features/project/epics/EpicsPage";
import { FeedbackPage } from "./features/project/feedback/FeedbackPage";
import { PersonasPage } from "./features/project/personas/PersonasPage";
import { LegacyProjectRedirect, ProjectLayout } from "./features/project/ProjectLayout";
import { ProjectDetailsPage } from "./features/project/ProjectDetailsPage";
import { ReleasePage } from "./features/project/roadmap/ReleasePage";
import { PlannedWorkPage } from "./features/project/roadmap/PlannedWorkPage";
import { SprintBoardPage } from "./features/project/roadmap/SprintBoardPage";
import { BookingPage } from "./features/project/usability/BookingPage";
import { ParticipantPage } from "./features/project/usability/ParticipantPage";
import { ReportPage } from "./features/project/usability/ReportPage";
import { StudyPage } from "./features/project/usability/StudyPage";
import { UsabilityPage } from "./features/project/usability/UsabilityPage";
import { UseCaseDiagramPage } from "./features/project/usecases/UseCaseDiagramPage";
import { AuditLogPage } from "./features/project/wireframes/AuditLogPage";
import { WireframesPage } from "./features/project/wireframes/WireframesPage";
import { DesignPage } from "./features/project/design/DesignPage";
import { HighFidelityDesignPage } from "./features/project/design/HighFidelityDesignPage";
import { ProjectsPage } from "./features/projects/ProjectsPage";
import { PreviewPage } from "./features/studio/PreviewPage";
import { SnapshotPreviewPage } from "./features/studio/SnapshotPreviewPage";
import { StudioPage } from "./features/studio/StudioPage";

// The diagram editor carries maxGraph; keep it (and its import-time DOM
// access) out of the main chunk and out of the prerender build.
const DiagramEditorPage = lazy(() =>
  import("./features/diagrams/DiagramEditorPage").then((m) => ({ default: m.DiagramEditorPage })),
);

export function App() {
  return (
    <SessionProvider>
      <RoleCatalogueProvider>
      <Routes>
        {/* Public */}
        <Route path="/" element={<LandingPage />} />
        <Route path="/signin" element={<LoginPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/auth/callback" element={<AuthCallbackPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        {/* A usability study participant has no account: the link is the proof. */}
        <Route path="/study/:token" element={<ParticipantPage />} />
        {/* Booking a session: its own link, not the session link. */}
        <Route path="/book/:token" element={<BookingPage />} />
        {/* A study's findings report, shared with the client by link. */}
        <Route path="/report/:token" element={<ReportPage />} />

        {/* Signed in, no chrome */}
        <Route element={<ProtectedRoute />}>
          <Route path="/pending" element={<PendingPage />} />
        </Route>

        {/* Signed in, with the app shell */}
        <Route element={<ProtectedRoute />}>
          <Route element={<AppShell />}>
            <Route path="/orgs" element={<HomeRedirect />} />
            {/* The organisation's people are its own menu entry; the bare
                organisation path is kept for older links and lands there. */}
            <Route path="/orgs/:orgId" element={<Navigate to="users" replace />} />
            <Route path="/orgs/:orgId/users" element={<OrgPage />} />
            {/* Integrations are set up by platform admins only; an
                organisation's own users never see them. */}
            <Route path="/orgs/:orgId/github" element={<PlatformAdminOnly><OrgGitHubPage /></PlatformAdminOnly>} />
            <Route path="/orgs/:orgId/slack" element={<PlatformAdminOnly><OrgSlackPage /></PlatformAdminOnly>} />
            <Route path="/orgs/:orgId/audit" element={<OrgAuditPage />} />
            <Route path="/orgs/:orgId/projects" element={<ProjectsPage />} />

            {/* A project: its own menu replaces the organisation's. */}
            <Route path="/orgs/:orgId/projects/:projectId" element={<ProjectLayout />}>
              <Route index element={<Navigate to="details" replace />} />
              <Route path="details" element={<ProjectDetailsPage />} />
              {/* Project Agent (the in-app chat tab): paused per the client's
                  v1 direction (2026-09-14, docs/project-agent-implementation-plan.md)
                  in favour of MCP + a local agent. Code kept, not deleted --
                  redirect rather than a broken link for anyone with an old
                  bookmark. */}
              <Route path="agent" element={<Navigate to="../details" replace />} />
              <Route path="use-cases" element={<UseCaseDiagramPage />} />
              <Route path="personas" element={<PersonasPage />} />
              <Route path="diagrams" element={<DiagramsPage />} />
              <Route
                path="diagrams/:diagramId"
                element={
                  <Suspense fallback={<div className="page muted">Loading editor…</div>}>
                    <DiagramEditorPage />
                  </Suspense>
                }
              />
              <Route
                path="diagrams/:diagramId/view"
                element={
                  <Suspense fallback={<div className="page muted">Loading diagram…</div>}>
                    <DiagramEditorPage mode="view" />
                  </Suspense>
                }
              />
              <Route path="wireframes" element={<WireframesPage />} />
              <Route path="wireframes/:wireframeId" element={<StudioPage />} />
              <Route path="wireframes/:wireframeId/preview" element={<PreviewPage />} />
              <Route path="wireframes/:wireframeId/snapshots/:versionId/preview" element={<SnapshotPreviewPage />} />
              <Route path="wireframes/:wireframeId/audit" element={<AuditLogPage />} />
              <Route path="high-fidelity-design" element={<HighFidelityDesignPage />} />
              <Route path="high-fidelity-design/:designId" element={<DesignPage />} />
              <Route path="documents" element={<DocumentsPage />} />
              {/* A study and its sub-sections: participants, capture/<participant>, insights. */}
              <Route path="usability" element={<UsabilityPage />} />
              <Route path="usability/:studyId" element={<StudyPage />} />
              <Route path="usability/:studyId/:section" element={<StudyPage />} />
              <Route path="usability/:studyId/:section/:participantId" element={<StudyPage />} />
              {/* The delivery board: two tabs (Roadmap, Epics); the release
                  page, the sprint board and the epic page are drilled into
                  from them, sharing one loaded board (BoardProvider). */}
              <Route element={<BoardProvider />}>
                <Route path="roadmap" element={<PlannedWorkPage />} />
                <Route path="roadmap/sprints/:sprintId" element={<SprintBoardPage />} />
                <Route path="roadmap/unscheduled" element={<UnscheduledRedirect />} />
                <Route path="roadmap/unscheduled/plan" element={<UnscheduledRedirect />} />
                <Route path="roadmap/:releaseId" element={<ReleasePage />} />
                <Route path="roadmap/:releaseId/plan" element={<PlanRedirect />} />
                <Route path="epics" element={<EpicsPage />} />
                <Route path="epics/:epicId" element={<EpicDetailPage />} />
                {/* Feedback shares the board for its assignees, comment
                    threads and the requirements raised from reports. */}
                <Route path="feedback" element={<FeedbackPage />} />
              </Route>
            </Route>

            {/* Older links without the organisation. */}
            <Route path="/projects/:projectId" element={<LegacyProjectRedirect />} />
          </Route>
        </Route>

        {/* Platform admins */}
        <Route element={<ProtectedRoute requirePlatformAdmin />}>
          <Route element={<AppShell />}>
            <Route path="/admin/kanban" element={<AdminKanbanPage />} />
            <Route path="/admin/orgs" element={<AdminOrgsPage />} />
            <Route path="/admin/users" element={<AdminUsersPage />} />
            <Route path="/admin/projects" element={<AdminProjectsPage />} />
            <Route path="/admin/datasets" element={<AdminDatasetsPage />} />
            <Route path="/admin/cloudops/costs" element={<CloudOpsCostsPage />} />
            <Route path="/admin/cloudops/resources" element={<CloudOpsResourcesPage />} />
          </Route>
        </Route>

        <Route path="/app" element={<Navigate to="/orgs" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </RoleCatalogueProvider>
    </SessionProvider>
  );
}

/** Anyone but a platform admin lands on the organisation's users page. */
function PlatformAdminOnly({ children }: { children: React.ReactNode }) {
  const { user } = useSession();
  const { orgId = "" } = useParams();
  return user?.is_platform_admin ? <>{children}</> : <Navigate to={`/orgs/${orgId}/users`} replace />;
}
