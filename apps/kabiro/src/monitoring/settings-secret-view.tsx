import type { Accessor } from "solid-js";
import { t } from "../i18n/client";
import { CopyButton } from "../ui/feedback";
import type { MonitoringSettingsState } from "./settings-state";
import type { MonitoringScreen } from "./settings-types";

type SecretScreen = Extract<MonitoringScreen, { kind: "secret" }>;

export function MonitoringSecretView(props: {
  secret: Accessor<SecretScreen | undefined>;
  state: MonitoringSettingsState;
}) {
  return (
    <section
      class="input-setup-result grid gap-4 max-w-[680px]"
      aria-label={t("settingsOps.monitoringSecretAria")}
    >
      <h3
        tabindex="-1"
        class="m-0 wrap-anywhere text-md font-semibold tracking-[-0.01em] @max-[600px]/workspace:max-w-[30ch]"
        ref={(element) => {
          props.state.refs.setupHeading = element;
        }}
      >
        {props.secret()?.rotated
          ? t("settingsOps.monitoringSecretRotatedTitle")
          : t("settingsOps.monitoringSecretReadyTitle")}
      </h3>
      <p class="m-0 wrap-anywhere max-w-[70ch]">{t("settingsOps.monitoringSecretCopyHelp")}</p>
      <div class="input-webhook grid gap-2 my-2">
        <label class="control-field">
          {t("settingsOps.monitoringWebhookUrlLabel")}
          <input
            type={props.secret()?.revealed ? "text" : "password"}
            class="font-mono"
            readonly
            value={props.secret()?.url ?? ""}
            autocomplete="off"
            spellcheck={false}
          />
        </label>
        <div class="input-actions flex flex-wrap items-center justify-end gap-1">
          <button
            type="button"
            class="workspace-action"
            onClick={() => props.state.toggleSecretReveal()}
          >
            {props.secret()?.revealed
              ? t("settingsOps.monitoringHideUrl")
              : t("settingsOps.monitoringRevealUrl")}
          </button>
          <CopyButton
            value={props.secret()?.url ?? ""}
            label={t("settingsOps.monitoringCopyUrl")}
            accessibleLabel={t("settingsOps.monitoringCopyUrl")}
            scope={props.secret()?.projectId ?? ""}
            class="workspace-action input-copy-action text-river-deep font-semibold"
            successMessage={t("settingsOps.monitoringCopyUrlSuccess")}
            errorMessage={t("settingsOps.monitoringCopyUrlError")}
          />
        </div>
      </div>
      <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
        {props.secret()?.rotated
          ? t("settingsOps.monitoringSecretRotatedHelp")
          : t("settingsOps.monitoringSecretReadyHelp")}
      </p>
      <button
        type="button"
        class="workspace-action justify-self-start mt-2"
        onClick={() => props.state.dismissSecret()}
      >
        {t("settingsOps.monitoringBackToInputs")}
      </button>
    </section>
  );
}
