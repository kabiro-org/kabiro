import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { onCleanup } from "solid-js";
import {
  type DesktopShellContextValue,
  useDesktopAssistant,
  useDesktopShell,
  useStudioWindowChrome,
} from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { isUuid } from "../app/navigation/params";
import { prefetchIntoCache } from "../app/realtime/cache";
import {
  optimisticMoveKnowledgePage,
  updateKnowledgePageIcon as updateKnowledgePageIconOptimistic,
} from "../app/realtime/planning-queries";
import { queryKeys } from "../app/realtime/query-keys";
import { useLiveQueryCache } from "../app/realtime/reads";
import { definePanel } from "../app/ui/feedback";
import {
  getKnowledgeSources,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
} from "../platform/server-functions/planning";

const KnowledgeWorkspace = definePanel(
  async () => (await import("../planning/knowledge/knowledge-workspace")).KnowledgeWorkspace,
);

function createTicketFromWikiSelection(
  openTicketDraft: DesktopShellContextValue["commands"]["projectCommands"]["openTicketDraft"],
  selectedText: string,
  pageTitle?: string,
) {
  const firstLine = (
    selectedText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? selectedText.trim()
  )
    .replace(/^[-*•#>\d.\s[\]xX]+/, "")
    .trim()
    .slice(0, 140);
  const body = pageTitle
    ? `${selectedText.trim()}\n\n${t("desktop.createdFromWiki", { pageTitle })}`
    : selectedText.trim();
  openTicketDraft({
    id: crypto.randomUUID(),
    title: firstLine || t("desktop.followUpFromWiki"),
    description: body.slice(0, 10_000),
  });
}

function WikiRouteView() {
  const params = Route.useParams();
  const {
    bootstrap,
    browserRepository,
    permissions,
    pending,
    mutate,
    controllers: { knowledge, urlSync },
    commands: { projectCommands, runtimeNavigation },
  } = useDesktopShell();
  const { agentState } = useDesktopAssistant();
  const windowChrome = useStudioWindowChrome();
  const queryCache = useLiveQueryCache();

  let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (prefetchTimer !== undefined) clearTimeout(prefetchTimer);
  });

  const prefetchPage = (pageId: string) => {
    if (prefetchTimer !== undefined) clearTimeout(prefetchTimer);
    const projectId = params().projectId;
    const userId = bootstrap.session.user.id;
    if (!queryCache || !isUuid(projectId) || !isUuid(pageId)) return;
    prefetchTimer = setTimeout(() => {
      prefetchTimer = undefined;
      void prefetchIntoCache(
        queryCache,
        queryKeys.planningPage(userId, projectId, pageId),
        (signal) => getPlanningKnowledgePage({ signal, data: { projectId, id: pageId } }),
      );
    }, 80);
  };

  const openPersonalIDE = () => {
    const target = agentState.ideTargets().find((e) => e.kind === "personal");
    if (target) void runtimeNavigation.openIDETarget(target);
  };

  return (
    <div class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <KnowledgeWorkspace
        windowChrome={windowChrome()}
        projectID={params().projectId}
        userID={bootstrap.session.user.id}
        repositoryURL={browserRepository() ?? ""}
        canDevelop={permissions.canDevelopProject()}
        onOpenIDE={openPersonalIDE}
        drafts={knowledge.drafts}
        pages={knowledge.pages.data() ?? []}
        loading={knowledge.loading()}
        selectedPage={knowledge.page.data()}
        documents={knowledge.documents()}
        openDocument={knowledge.document()}
        generation={knowledge.generation()}
        searchResults={knowledge.results()}
        searchQuery={knowledge.query()}
        pending={pending()}
        onSelectPage={urlSync.selectKnowledgePage}
        onPrefetchPage={prefetchPage}
        onOpenDocument={(path) => void urlSync.openDocument(path)}
        onLoadDocuments={knowledge.loadDocuments}
        onGenerate={() => void mutate(knowledge.generate)}
        onSearch={(q) => knowledge.search(q)}
        onSavePage={knowledge.save}
        onSources={async (pageID) => (await getKnowledgeSources({ data: pageID })).citations}
        onArchive={() => void urlSync.archiveKnowledgePage()}
        onMove={async (input) => {
          const page = (knowledge.pages.data() ?? []).find((e) => e.id === input.pageId);
          const projectId = params().projectId;
          if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
          await optimisticMoveKnowledgePage(knowledge.outlineQuery, knowledge.pageQuery, {
            ...input,
            projectId,
            expectedVersion: page.version,
          });
        }}
        onIcon={async (icon) => {
          const page = knowledge.page.data();
          if (!page) throw new Error(t("desktop.wikiPageNotFound"));
          await updateKnowledgePageIconOptimistic(knowledge.outlineQuery, knowledge.pageQuery, {
            projectId: page.projectId,
            pageId: page.id,
            expectedVersion: page.version,
            icon,
          });
        }}
        onCreateTicketFromSelection={(text, title) =>
          createTicketFromWikiSelection(projectCommands.openTicketDraft, text, title)
        }
      />
      <Outlet />
    </div>
  );
}

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  staleTime: 10_000,
  head: () => ({ meta: [{ title: "Wiki · Kabiro" }] }),
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (!userId || !isUuid(params.projectId)) return;
    void prefetchIntoCache(
      context.queryCache,
      queryKeys.planningOutline(userId, params.projectId),
      (signal) => getPlanningKnowledgeOutline({ signal, data: params.projectId }),
    );
  },
  component: WikiRouteView,
});
