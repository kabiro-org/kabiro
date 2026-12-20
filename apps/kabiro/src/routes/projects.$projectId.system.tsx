import { createFileRoute } from "@tanstack/solid-router";
import {
  useDesktopAssistant,
  useDesktopShell,
  useStudioWindowChrome,
} from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { isUuid, systemSearchSchema } from "../app/navigation/params";
import { prefetchIntoCache } from "../app/realtime/cache";
import { queryKeys } from "../app/realtime/query-keys";
import { definePanel } from "../app/ui/feedback";
import { getProjectSystemTopology } from "../platform/server-functions/coding";

const SystemStudioWorkspace = definePanel(
  async () =>
    (await import("../coding/system-topology/system-studio-workspace")).SystemStudioWorkspace,
);

function SystemRouteView() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const {
    permissions,
    board,
    studio,
    windowState,
    controllers: { workspaceActions },
    commands: { projectCommands, runtimeNavigation },
    derived,
  } = useDesktopShell();
  const { agentState } = useDesktopAssistant();
  const windowChrome = useStudioWindowChrome();

  const openPersonalIDE = () => {
    const target = agentState.ideTargets().find((e) => e.kind === "personal");
    if (target) void runtimeNavigation.openIDETarget(target);
  };

  return (
    <div class="system-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <SystemStudioWorkspace
        projectID={params().projectId}
        active={windowState.workspaceVisible() && windowState.hasPane("document")}
        orchestratorOpen={windowState.agentOpen()}
        windowChrome={windowChrome()}
        projectName={board.selectedProject()?.name ?? t("common.project")}
        projectSlug={board.selectedProject()?.slug}
        canDevelop={permissions.canDevelopProject()}
        initialTab={search().tab}
        onFocusForOrchestrator={(focus) => studio.setActiveStudioFocus(focus)}
        onOpenStudioOrchestrator={(input) => void derived.openStudioOrchestrator(input)}
        onOpenCoding={(prompt) => void derived.openStudioCoding(prompt)}
        onCreateTicketDraft={(input) =>
          projectCommands.openTicketDraft({
            id: crypto.randomUUID(),
            title: input.title.trim().slice(0, 140),
            description: input.body.trim().slice(0, 10_000),
          })
        }
        onOpenIDE={
          permissions.canDevelopProject()
            ? (file) =>
                file?.path
                  ? void runtimeNavigation.openIDEFile(file.path, file.line)
                  : openPersonalIDE()
            : undefined
        }
        onOpenTicket={(ticketID) => derived.openTicketBeside(ticketID)}
        onOpenSettings={(category) =>
          workspaceActions.openSettings(
            category === "environment" || category === "monitoring"
              ? { scope: "project", category }
              : undefined,
          )
        }
      />
    </div>
  );
}

export const Route = createFileRoute("/projects/$projectId/system")({
  staticData: { view: "system" },
  validateSearch: (search) => systemSearchSchema.parse(search),
  head: () => ({ meta: [{ title: "System · Kabiro" }] }),
  loader: ({ context, params }) => {
    if (!context.sessionUserId || !isUuid(params.projectId)) return;
    void prefetchIntoCache(context.queryCache, queryKeys.systemStudio(params.projectId), (signal) =>
      getProjectSystemTopology({ signal, data: { projectId: params.projectId } }),
    );
  },
  component: SystemRouteView,
});
