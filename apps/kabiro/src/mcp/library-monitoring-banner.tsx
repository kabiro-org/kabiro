import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { MCPMonitoringSetup } from "./library-shared";

export function MCPMonitoringSetupBanner(props: {
  setup: MCPMonitoringSetup | undefined;
  setupHere: boolean;
  hasView: boolean;
  canManageProject: boolean;
  busy: boolean;
  onHeadingRef: (element: HTMLHeadingElement) => void;
  onReturn: () => void;
}) {
  return (
    <Show when={props.setup}>
      {(setup) => (
        <section
          class="mcp-monitoring-setup mb-4 border-b border-line-subtle pt-0 pb-4 [&>h2]:mt-3 [&>h2]:mb-2 [&>h2]:text-2xl! [&>h2]:font-medium! [&>h2]:[overflow-wrap:anywhere] [&>p]:mb-0 [&>p]:max-w-[65ch] [&>p]:leading-[1.6]"
          aria-label={t("settingsOps.mcpMonitoringSetupAria")}
        >
          <button
            type="button"
            class="quiet-button skill-back mb-0 inline-flex items-center gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
            disabled={props.busy}
            onClick={props.onReturn}
          >
            <Icon name="chevron" />
            {t("settingsOps.monitoringBackToInputs")}
          </button>
          <h2 tabindex="-1" ref={props.onHeadingRef}>
            {t("settingsOps.mcpMonitoringSetupTitle", { project: setup().projectName })}
          </h2>
          <p>{t("settingsOps.mcpMonitoringSetupDesc")}</p>
          <Show when={!props.setupHere}>
            <p role="alert">
              {t("settingsOps.mcpMonitoringSetupWrongProject", { project: setup().projectName })}
            </p>
          </Show>
          <Show when={props.setupHere && props.hasView && !props.canManageProject}>
            <p role="alert">{t("settingsOps.mcpMonitoringSetupNoAccess")}</p>
          </Show>
        </section>
      )}
    </Show>
  );
}

export function MCPLibraryFeedback(props: {
  readError: string;
  error: string;
  statusText: string;
  disabled: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <Show when={props.readError}>
        <div
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          <span>{props.readError}</span>
          <button
            type="button"
            class="quiet-button"
            disabled={props.disabled}
            onClick={props.onRetry}
          >
            {t("settingsOps.mcpRetryLoading")}
          </button>
        </div>
      </Show>
      <Show when={props.error}>
        <p
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          {props.error}
        </p>
      </Show>
      <p class="skill-library-status text-ink-muted not-empty:mt-3" role="status">
        {props.statusText}
      </p>
    </>
  );
}
