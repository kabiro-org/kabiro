import { createFileRoute, useLoaderData } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { ideSearchSchema, isUuid } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { UnavailableRouteView } from "./$";

const StandaloneIDEShell = definePanel(
  async () => (await import("../coding/workspace/standalone-ide-shell")).StandaloneIDEShell,
);

function StandaloneIdeRouteView() {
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
              <StandaloneIDEShell
                projectID={pid()}
                userID={auth().session?.user.id ?? ""}
                userName={auth().session?.user.name}
                project={auth().initialProjects?.projects.find((p) => p.id === pid())}
                initialWorkspaceID={search().workspace}
                initialFile={search().file}
                allowed={allowed()}
              />
            );
          }}
        </Show>
      )}
    </Show>
  );
}

export const Route = createFileRoute("/projects/$projectId/ide")({
  staticData: { view: "ide" as const },
  validateSearch: (search) => ideSearchSchema.parse(search),
  component: StandaloneIdeRouteView,
});
