import { createFileRoute, useLoaderData } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { isUuid, previewSearchSchema } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { UnavailableRouteView } from "./$";

const StandalonePreviewShell = definePanel(
  async () => (await import("../coding/workspace/standalone-preview-shell")).StandalonePreviewShell,
);

function StandalonePreviewRouteView() {
  const [params, search, bootstrap] = [
    Route.useParams(),
    Route.useSearch(),
    useLoaderData({ from: "__root__" }),
  ];
  const validProjectID = () => (isUuid(params().projectId) ? params().projectId : undefined);
  return (
    <Show when={bootstrap()?.session ? bootstrap() : undefined}>
      {(auth) => (
        <Show when={validProjectID()} fallback={<UnavailableRouteView />}>
          {(pid) => {
            const allowed = () =>
              Boolean(auth().session?.systemManager) ||
              Boolean(
                auth().initialProjects?.memberships.some(
                  (m) => m.projectId === pid() && m.role === "developer",
                ),
              );
            return (
              <StandalonePreviewShell
                projectID={pid()}
                userID={auth().session?.user.id ?? ""}
                project={auth().initialProjects?.projects.find((p) => p.id === pid())}
                initialWorkspaceID={search().workspace}
                initialChannel={search().channel}
                initialLabel={search().label}
                allowed={allowed()}
              />
            );
          }}
        </Show>
      )}
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/preview")({
  staticData: { view: "preview" as const },
  validateSearch: (search) => previewSearchSchema.parse(search),
  component: StandalonePreviewRouteView,
});
