import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell, useStudioWindowChrome } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { routeHead, systemSearchSchema } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";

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
    nav,
    selectedProjectID,
    modelRelayConfigured,
    requestComposer,
    commands: { project, runtime, space, conversation },
  } = useDesktopShell();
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
        onOpenStudioOrchestrator={async (req) => {
          if (!selectedProjectID()) return;
          const trimmed = req.message?.trim();
          await space.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
          studio.setActiveStudioFocus(req.focus);
          if (req.autoSend && trimmed && modelRelayConfigured()) {
            await conversation.sendProjectMessage(trimmed, undefined, req.focus);
            return void studio.setActiveStudioFocus(undefined);
          }
          requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
        }}
        onOpenCoding={async (prompt) => {
          if (!selectedProjectID() || !permissions.canDevelopProject()) return;
          const trimmed = prompt.trim();
          await space.openPersonalIDE(false);
          await space.selectChatTarget({ kind: "coding" }, { openDock: true });
          requestComposer({ ...(trimmed ? { text: trimmed, replace: true } : {}), focus: true });
        }}
        onCreateTicketDraft={(input) =>
          project.openTicketDraft({
            id: crypto.randomUUID(),
            title: input.title.trim().slice(0, 140),
            description: input.body.trim().slice(0, 10_000),
          })
        }
        onOpenIDE={
          permissions.canDevelopProject()
            ? (file) =>
                file?.path
                  ? void runtime.openIDEFile(file.path, file.line)
                  : void space.openPersonalIDE(false)
            : undefined
        }
        onOpenTicket={(ticketID) =>
          windowState.openDocumentPane(() => nav.selectTicket(ticketID), { beside: true })
        }
        onOpenSettings={(category) =>
          nav.openSettings(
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
  component: SystemRouteView,
});
