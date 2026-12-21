import { createFileRoute } from "@tanstack/solid-router";
import { systemSearchSchema } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";

const SystemStudioWorkspace = definePanel(
  async () =>
    (await import("../coding/system-topology/system-studio-workspace")).SystemStudioWorkspace,
);

function SystemRouteView() {
  const params = Route.useParams();
  const search = Route.useSearch();
  return (
    <div class="system-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <SystemStudioWorkspace projectID={params().projectId} initialTab={search().tab} />
    </div>
  );
}

export const Route = createFileRoute("/projects/$projectId/system")({
  staticData: { view: "system" },
  validateSearch: (search) => systemSearchSchema.parse(search),
  component: SystemRouteView,
});
