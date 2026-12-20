import { createFileRoute } from "@tanstack/solid-router";
import { isUuid } from "../app/navigation/params";
import { SettingsRouteView, settingsRouteConfig } from "./settings";

function ProjectSettingsRoute() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const projectId = () => (isUuid(params().projectId) ? params().projectId : undefined);
  return (
    <SettingsRouteView
      projectId={projectId()}
      scope={search().scope}
      category={search().category}
    />
  );
}

export const Route = createFileRoute("/projects/$projectId/settings")({
  ...settingsRouteConfig,
  component: ProjectSettingsRoute,
});
