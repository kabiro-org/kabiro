import { createFileRoute } from "@tanstack/solid-router";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { Button } from "../app/ui/button";

function UnavailableRouteView() {
  const {
    commands: { spaceActions },
  } = useDesktopShell();
  return (
    <div
      class="col-span-full flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted"
      role="alert"
    >
      <p class="m-0 max-w-[38ch]">{t("desktop.unavailableLink")}</p>
      <Button variant="quiet" size="md" onClick={() => spaceActions.openHome()}>
        {t("desktop.home")}
      </Button>
    </div>
  );
}

// Unknown links stay inside the retained desktop and show their navigation
// error there rather than unmounting editors and losing unsaved work.
export const Route = createFileRoute("/$")({
  staticData: { view: "unavailable" },
  head: () => ({ meta: [{ title: "Kabiro" }] }),
  component: UnavailableRouteView,
});
