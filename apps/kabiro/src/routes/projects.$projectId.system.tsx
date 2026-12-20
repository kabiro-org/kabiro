import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell, useStudioWindowChrome } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { systemSearchSchema } from "../app/navigation/params";
import { preloadSystemStudioRoute, routeHead } from "../app/navigation/route-helpers";
import { definePanel } from "../app/ui/feedback";

const SystemStudioWorkspace = definePanel(
  async () =>
    (await import("../coding/system-topology/system-studio-workspace")).SystemStudioWorkspace,
);

function SystemRouteView() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const shell = useDesktopShell();
  const {
    permissions,
    board,
    studio,
    windowState,
    workspaceActions,
    commands: { projectCommands, runtimeNavigation, spaceActions },
  } = shell;
  const windowChrome = useStudioWindowChrome();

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
        onOpenStudioOrchestrator={(input) => void shell.openStudioOrchestrator(input)}
        onOpenCoding={(prompt) => void shell.openStudioCoding(prompt)}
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
                  : void spaceActions.openPersonalIDE(false)
            : undefined
        }
        onOpenTicket={(ticketID) => shell.openTicketBeside(ticketID)}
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
  head: () => routeHead("System"),
  loader: ({ context, params }) => preloadSystemStudioRoute(context, params.projectId),
  component: SystemRouteView,
});
