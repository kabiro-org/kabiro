import { createFileRoute } from "@tanstack/solid-router";
import {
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
};

export function SettingsRouteView(props: {
  projectId?: string | undefined;
  scope?: SettingsRouteScope | undefined;
  category?: SettingsRouteCategory | undefined;
}) {
  return (
    <div class="settings-tab-panel col-span-full h-full min-h-0 overflow-auto">
      <SettingsWorkspace
        projectId={props.projectId}
        initialSelection={
          props.scope && props.category
            ? { scope: props.scope, category: props.category }
            : undefined
        }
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
