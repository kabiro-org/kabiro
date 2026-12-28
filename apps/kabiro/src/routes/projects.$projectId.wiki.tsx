import { createFileRoute, Outlet, useParams } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { isUuid } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { UnavailableRouteView } from "./$";

const KnowledgeWorkspace = definePanel(
  async () => (await import("../planning/knowledge/knowledge-workspace")).KnowledgeWorkspace,
);

function WikiRouteView() {
  const params = Route.useParams();
  const childParams = useParams({ strict: false });
  const validProjectID = () => (isUuid(params().projectId) ? params().projectId : undefined);
  const pageID = () => {
    const id = (childParams() as { pageId?: unknown }).pageId;
    return isUuid(id) ? id : undefined;
  };
  return (
    <Show when={validProjectID()} fallback={<UnavailableRouteView />}>
      {(projectID) => (
        <div class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
          <KnowledgeWorkspace projectID={projectID()} pageID={pageID()} />
          <Outlet />
        </div>
      )}
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  component: WikiRouteView,
});
