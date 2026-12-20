import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import {
  type SettingsRouteCategory,
  type SettingsRouteScope,
  settingsSearchSchema,
} from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";

const SettingsWorkspace = definePanel(
  async () => (await import("../app/desktop/settings-workspace")).SettingsWorkspace,
);

export function SettingsRouteView(props: {
  projectId?: string | undefined;
  scope?: SettingsRouteScope | undefined;
  category?: SettingsRouteCategory | undefined;
}) {
  const {
    bootstrap,
    userProfile,
    onProfileSaved,
    refreshModelAvailability,
    permissions,
    store,
    planning,
    windowState,
    controllers: { workspaceActions },
  } = useDesktopShell();
  const project = () => {
    const id = props.projectId;
    if (!id) return undefined;
    const found = planning.projects.data()?.find((p) => p.id === id);
    return found ? { id: found.id, name: found.name } : undefined;
  };
  const initialSelection = () =>
    props.scope && props.category ? { scope: props.scope, category: props.category } : undefined;

  return (
    <div class="settings-tab-panel col-span-full h-full min-h-0 overflow-auto">
      <SettingsWorkspace
        active={windowState.hasPane("document")}
        userID={bootstrap.session.user.id}
        userProfile={userProfile()}
        onProfileSaved={onProfileSaved}
        initialSelection={initialSelection()}
        project={project()}
        systemManager={bootstrap.session.systemManager}
        projectManager={permissions.canManageSettingsProject(project()?.id)}
        onModelsChanged={refreshModelAvailability}
        onOpenTicket={(ticketID, projectID) => {
          if (store.selectedProjectID !== projectID) workspaceActions.selectProject(projectID);
          workspaceActions.selectTicket(ticketID);
        }}
        developer={permissions.canDevelopSettingsProject(project()?.id)}
      />
    </div>
  );
}

function GlobalSettingsRoute() {
  const search = Route.useSearch();
  return <SettingsRouteView scope={search().scope} category={search().category} />;
}

export const Route = createFileRoute("/settings")({
  staticData: { view: "settings" },
  validateSearch: (search) => settingsSearchSchema.parse(search),
  head: () => ({ meta: [{ title: "Settings · Kabiro" }] }),
  component: GlobalSettingsRoute,
});
