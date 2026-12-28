import { createFileRoute } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { isUuid, systemSearchSchema } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { UnavailableRouteView } from "./$";

const SystemStudioWorkspace = definePanel(
  async () =>
    (await import("../coding/system-topology/system-studio-workspace")).SystemStudioWorkspace,
);

function SystemRouteView() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const validProjectID = () => (isUuid(params().projectId) ? params().projectId : undefined);
  return (
    <Show when={validProjectID()} fallback={<UnavailableRouteView />}>
      {(projectID) => (
        <div class="system-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
          <SystemStudioWorkspace projectID={projectID()} initialTab={search().tab} />
        </div>
      )}
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/system")({
  staticData: { view: "system" },
  validateSearch: (search) => systemSearchSchema.parse(search),
  component: SystemRouteView,
});
