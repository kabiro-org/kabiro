import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { useDesktopShell, useStudioWindowChrome } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { isUuid, routeHead } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { repositoryBrowserURL } from "../planning/knowledge/source-link";
import { createKnowledgeState } from "../planning/knowledge/state";
import { rpc } from "../platform/rpc/client";
import { UnavailableRouteView } from "./$";

const KnowledgeWorkspace = definePanel(
  async () => (await import("../planning/knowledge/knowledge-workspace")).KnowledgeWorkspace,
);

function WikiRouteView() {
  const params = Route.useParams();
  const {
    bootstrap,
    board,
    permissions,
    pending,
    mutate,
    setError,
    routePageID,
    nav,
    commands: { project, space },
  } = useDesktopShell();
  const windowChrome = useStudioWindowChrome();

  const validProjectID = () => (isUuid(params().projectId) ? params().projectId : undefined);
  const knowledge = createKnowledgeState({
    projectID: validProjectID,
    pageID: routePageID,
    canDevelop: permissions.canDevelopProject,
    mutate,
    onError: setError,
  });

  return (
    <Show when={validProjectID()} fallback={<UnavailableRouteView />}>
      {(projectID) => (
        <div class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
          <KnowledgeWorkspace
            windowChrome={windowChrome()}
            projectID={projectID()}
            userID={bootstrap.session.user.id}
            repositoryURL={
              repositoryBrowserURL(
                board.selectedProject()?.repositoryUrl ?? "",
                bootstrap.forgeOrigins,
              ) ?? ""
            }
            canDevelop={permissions.canDevelopProject()}
            onOpenIDE={() => void space.openPersonalIDE(false)}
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
              nav.navigateTo({ view: "knowledge", projectID: params().projectId, pageID });
            }}
            onOpenDocument={async (path) => {
              if (await knowledge.openDocument(path))
                nav.navigateTo({ view: "knowledge", projectID: params().projectId });
            }}
            onLoadDocuments={knowledge.loadDocuments}
            onGenerate={() => void mutate(knowledge.generate)}
            onSearch={(q) => knowledge.search(q)}
            onSavePage={knowledge.save}
            onSources={async (pageID) => (await rpc.getKnowledgeSources(pageID)).citations}
            onArchive={async () => {
              if (await knowledge.archive())
                nav.navigateTo({ view: "knowledge", projectID: params().projectId });
            }}
            onMove={async (input) => {
              const page = (knowledge.pages() ?? []).find((e) => e.id === input.pageId);
              const projectId = params().projectId;
              if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
              await rpc.movePlanningKnowledgePage({
                ...input,
                projectId,
                expectedVersion: page.version,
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
              project.openTicketDraft({
                id: crypto.randomUUID(),
                title: firstLine || t("desktop.followUpFromWiki"),
                description: body.slice(0, 10_000),
              });
            }}
          />
          <Outlet />
        </div>
      )}
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  head: () => routeHead("Wiki"),
  component: WikiRouteView,
});
