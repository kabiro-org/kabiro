import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { useDesktopShell, useStudioWindowChrome } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { routeHead } from "../app/navigation/route-helpers";
import { definePanel } from "../app/ui/feedback";
import { createKnowledgeState } from "../planning/knowledge/state";
import {
  getKnowledgeSources,
  movePlanningKnowledgePage,
  setPlanningKnowledgePageIcon,
} from "../platform/server-functions/planning";

const KnowledgeWorkspace = definePanel(
  async () => (await import("../planning/knowledge/knowledge-workspace")).KnowledgeWorkspace,
);

function WikiRouteView() {
  const params = Route.useParams();
  const {
    bootstrap,
    browserRepository,
    permissions,
    pending,
    mutate,
    setError,
    routePageID,
    navigateTo,
    commands: { projectCommands, spaceActions },
  } = useDesktopShell();
  const windowChrome = useStudioWindowChrome();

  const knowledge = createKnowledgeState({
    projectID: () => params().projectId,
    pageID: routePageID,
    canDevelop: permissions.canDevelopProject,
    mutate,
    onError: setError,
  });

  return (
    <div class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <KnowledgeWorkspace
        windowChrome={windowChrome()}
        projectID={params().projectId}
        userID={bootstrap.session.user.id}
        repositoryURL={browserRepository() ?? ""}
        canDevelop={permissions.canDevelopProject()}
        onOpenIDE={() => void spaceActions.openPersonalIDE(false)}
        drafts={knowledge.drafts}
        pages={knowledge.pages() ?? []}
        loading={knowledge.loading()}
        selectedPage={knowledge.page()}
        documents={knowledge.documents()}
        openDocument={knowledge.document()}
        generation={knowledge.generation()}
        searchResults={knowledge.results()}
        searchQuery={knowledge.query()}
        pending={pending()}
        onSelectPage={(pageID) => {
          knowledge.clearDocument();
          navigateTo({ view: "knowledge", projectID: params().projectId, pageID });
        }}
        onOpenDocument={async (path) => {
          if (await knowledge.openDocument(path))
            navigateTo({ view: "knowledge", projectID: params().projectId });
        }}
        onLoadDocuments={knowledge.loadDocuments}
        onGenerate={() => void mutate(knowledge.generate)}
        onSearch={(q) => knowledge.search(q)}
        onSavePage={knowledge.save}
        onSources={async (pageID) => (await getKnowledgeSources({ data: pageID })).citations}
        onArchive={async () => {
          if (await knowledge.archive())
            navigateTo({ view: "knowledge", projectID: params().projectId });
        }}
        onMove={async (input) => {
          const page = (knowledge.pages() ?? []).find((e) => e.id === input.pageId);
          const projectId = params().projectId;
          if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
          await movePlanningKnowledgePage({
            data: { ...input, projectId, expectedVersion: page.version },
          });
          await Promise.all([knowledge.outlineQuery.reload(), knowledge.pageQuery.reload()]);
        }}
        onIcon={async (icon) => {
          const page = knowledge.page();
          if (!page) throw new Error(t("desktop.wikiPageNotFound"));
          await setPlanningKnowledgePageIcon({
            data: {
              projectId: page.projectId,
              pageId: page.id,
              expectedVersion: page.version,
              icon,
            },
          });
          await Promise.all([knowledge.outlineQuery.reload(), knowledge.pageQuery.reload()]);
        }}
        onCreateTicketFromSelection={(text, pageTitle) => {
          const firstLine = (
            text
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean) ?? text.trim()
          )
            .replace(/^[-*•#>\d.\s[\]xX]+/, "")
            .trim()
            .slice(0, 140);
          const body = pageTitle
            ? `${text.trim()}\n\n${t("desktop.createdFromWiki", { pageTitle })}`
            : text.trim();
          projectCommands.openTicketDraft({
            id: crypto.randomUUID(),
            title: firstLine || t("desktop.followUpFromWiki"),
            description: body.slice(0, 10_000),
          });
        }}
      />
      <Outlet />
    </div>
  );
}

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  head: () => routeHead("Wiki"),
  component: WikiRouteView,
});
