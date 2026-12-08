import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { SetupInspection } from "./inspection-panel";
import { SetupReadiness } from "./readiness-panel";

export function ProjectSetupSettings(props: {
  active?: boolean | undefined;
  projectID: string;
  userID: string;
  canManage: boolean;
}) {
  return (
    <section class="setup-settings grid gap-5" aria-label={t("settingsCore.setupSettingsAria")}>
      <Show when={props.canManage}>
        <SetupInspection
          active={props.active}
          projectID={props.projectID}
          storageKey={`project-setup:${props.userID}:draft:answers:${props.projectID}`}
        />
      </Show>
      <SetupReadiness
        active={props.active}
        projectID={props.projectID}
        canRetry={props.canManage}
      />
    </section>
  );
}
