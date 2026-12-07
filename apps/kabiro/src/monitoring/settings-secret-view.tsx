import type { Accessor } from "solid-js";
import { t } from "../i18n/client";
import { CopyButton } from "../ui/feedback";
import { Input } from "../ui/input";
import { SettingsCard } from "../ui/settings-controls";
import type { MonitoringSettingsState } from "./settings-state";
import type { MonitoringScreen } from "./settings-types";

type SecretScreen = Extract<MonitoringScreen, { kind: "secret" }>;

export function MonitoringSecretView(props: {
  secret: Accessor<SecretScreen | undefined>;
  state: MonitoringSettingsState;
}) {
  const otelEnvSnippet = () => `OTEL_EXPORTER_OTLP_ENDPOINT="${props.secret()?.url ?? ""}"`;

  return (
    <section
      class="input-setup-result max-w-[var(--settings-canvas-max,52rem)]"
      aria-label={t("settingsOps.monitoringSecretAria")}
    >
      <SettingsCard
        title={
          props.secret()?.rotated
            ? t("settingsOps.monitoringSecretRotatedTitle")
            : t("settingsOps.monitoringSecretReadyTitle")
        }
        description={t("settingsOps.monitoringSecretCopyHelp")}
        footerHint={
          <span>
            {props.secret()?.rotated
              ? t("settingsOps.monitoringSecretRotatedHelp")
              : t("settingsOps.monitoringSecretReadyHelp")}
          </span>
        }
        footer={
          <button
            type="button"
            class="quiet-button h-8 px-3.5 text-xs"
            onClick={() => props.state.dismissSecret()}
          >
            {t("settingsOps.monitoringBackToInputs")}
          </button>
        }
      >
        <div
          tabindex="-1"
          class="sr-only"
          ref={(element) => {
            props.state.refs.setupHeading = element;
          }}
        >
          {props.secret()?.rotated
            ? t("settingsOps.monitoringSecretRotatedTitle")
            : t("settingsOps.monitoringSecretReadyTitle")}
        </div>

        <div class="input-webhook grid gap-2">
          <label class="grid gap-1.5 text-xs font-medium text-ink">
            <span>{t("settingsOps.monitoringWebhookUrlLabel")}</span>
            <div class="flex flex-wrap items-center gap-2">
              <Input
                type={props.secret()?.revealed ? "text" : "password"}
                class="h-9 min-w-[240px] flex-1 rounded-sm border border-line-subtle bg-window px-3 font-mono text-xs text-ink"
                readonly
                value={props.secret()?.url ?? ""}
                autocomplete="off"
                spellcheck={false}
              />
              <button
                type="button"
                class="quiet-button h-9 px-3 text-xs"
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
                class="primary-button input-copy-action h-9 px-3.5 text-xs"
                successMessage={t("settingsOps.monitoringCopyUrlSuccess")}
                errorMessage={t("settingsOps.monitoringCopyUrlError")}
              />
            </div>
          </label>
        </div>

        <div class="grid gap-2 border-t border-line-subtle pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink">
              {t("settingsOps.monitoringOtelSnippetLabel")}
            </span>
            <CopyButton
              value={otelEnvSnippet()}
              label={t("settingsOps.monitoringCopySnippet")}
              accessibleLabel={t("settingsOps.monitoringCopySnippet")}
              scope={`${props.secret()?.projectId ?? ""}-otel`}
              class="quiet-button h-7 px-2.5 text-xs"
              successMessage={t("settingsOps.monitoringCopySnippetSuccess")}
              errorMessage={t("settingsOps.monitoringCopyUrlError")}
            />
          </div>
          <code class="block truncate rounded-xs bg-code px-3 py-2 font-mono text-[11px] text-ink-soft">
            {props.secret()?.revealed
              ? otelEnvSnippet()
              : 'OTEL_EXPORTER_OTLP_ENDPOINT="https://…/hooks/inputs/…/•••"'}
          </code>
          <p class="m-0 text-[11px] leading-relaxed text-ink-muted">
            {t("settingsOps.monitoringOtelEndpointHint")}
          </p>
        </div>
      </SettingsCard>
    </section>
  );
}
