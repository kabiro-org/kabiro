import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import {
  routeHead,
  type SettingsRouteCategory,
  type SettingsRouteScope,
  settingsSearchSchema,
} from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";

const SettingsWorkspace = definePanel(
  async () => (await import("../app/desktop/settings-workspace")).SettingsWorkspace,
);

export const settingsRouteConfig = {
  staticData: { view: "settings" as const },
  validateSearch: (search: Record<string, unknown>) => settingsSearchSchema.parse(search),
  head: () => routeHead("Settings"),
};

export function SettingsRouteView(props: {
  projectId?: string | undefined;
  scope?: SettingsRouteScope | undefined;
  category?: SettingsRouteCategory | undefined;
}) {
  const {
    bootstrap,
    userProfile,
    setUserProfile,
    refreshModelAvailability,
    permissions,
    selectedProjectID,
    planning,
    windowState,
    nav,
  } = useDesktopShell();
  const project = () => {
    const found = props.projectId
      ? planning.projects()?.find((p) => p.id === props.projectId)
      : undefined;
    return found ? { id: found.id, name: found.name } : undefined;
  };

  return (
    <div class="settings-tab-panel col-span-full h-full min-h-0 overflow-auto">
      <SettingsWorkspace
        active={windowState.hasPane("document")}
        userID={bootstrap.session.user.id}
        userProfile={userProfile()}
        onProfileSaved={setUserProfile}
        initialSelection={
          props.scope && props.category
            ? { scope: props.scope, category: props.category }
            : undefined
        }
        project={project()}
        systemManager={bootstrap.session.systemManager}
        projectManager={permissions.canManageSettingsProject(project()?.id)}
        onModelsChanged={refreshModelAvailability}
        onOpenTicket={(ticketID, projectID) => {
          if (selectedProjectID() !== projectID) nav.selectProject(projectID, false, false);
          nav.selectTicket(ticketID, false, true, projectID);
        }}
        developer={permissions.canDevelopSettingsProject(project()?.id)}
      />
    </div>
  );
}

export const Route = createFileRoute("/settings")({
  ...settingsRouteConfig,
  component: () => {
    const search = Route.useSearch();
    return <SettingsRouteView scope={search().scope} category={search().category} />;
  },
});
