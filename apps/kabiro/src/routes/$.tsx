import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { routeHead } from "../app/navigation/route-helpers";
import { Button } from "../app/ui/button";

export function UnavailableRouteView() {
  const { workspaceActions } = useDesktopShell();
  return (
    <div
      class="col-span-full flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted"
      role="alert"
    >
      <p class="m-0 max-w-[38ch]">{t("desktop.unavailableLink")}</p>
      <Button variant="quiet" size="md" onClick={() => workspaceActions.openBoard()}>
        {t("desktop.home")}
      </Button>
    </div>
  );
}

export const Route = createFileRoute("/$")({
  staticData: { view: "unavailable" },
  head: () => routeHead(),
  component: UnavailableRouteView,
});
