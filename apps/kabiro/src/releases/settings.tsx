import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Feedback } from "../ui/feedback";
import { SettingsCardSkeleton } from "../ui/settings-controls";
import { ReleaseAccessPanel } from "./settings-access";
import { ReleasePublishPanel } from "./settings-publish";
import { createReleaseSettingsState } from "./settings-state";

export function ReleaseSettings(props: { projectID: string; active: boolean }) {
  const state = createReleaseSettingsState(props);

  return (
    <section
      class="release-settings grid gap-5 min-w-0 text-sm leading-[var(--leading-body)] max-[760px]:px-4"
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={state.busy() ? "true" : "false"}
    >
      <div class="settings-scope-bar">
        <p class="release-note m-0 max-w-[72ch] text-ink-muted font-normal">
          {t("settingsOps.releaseIntro")}
        </p>
        <div class="settings-section-actions">
          <button
            type="button"
            class="quiet-button justify-self-start min-h-10 cursor-pointer max-[760px]:min-h-11"
            disabled={state.busy()}
            onClick={() => state.refresh()}
          >
            {t("settingsOps.releaseRefreshBtn")}
          </button>
        </div>
      </div>
      <Show when={state.loadError()}>
        <p
          role="alert"
          class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
        >
          {state.view()
            ? t("settingsOps.releaseLoadErrorWithCached", { error: state.loadError() })
            : state.loadError()}
        </p>
      </Show>
      <Show when={state.error()}>
        <p
          role="alert"
          class="release-error m-0 max-w-[72ch] text-[color-mix(in_srgb,var(--color-danger)_70%,var(--color-ink))]"
        >
          {state.error()}
        </p>
      </Show>
      <Show when={state.notice()}>
        <Feedback state="success" message={state.notice()} />
      </Show>
      <Show
        when={state.view()}
        fallback={
          <Show
            when={!state.loadError()}
            fallback={
              <p role="status" class="m-0 max-w-[72ch] text-sm text-ink-muted">
                {t("settingsOps.releaseDetailsUnavailable")}
              </p>
            }
          >
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsOps.releaseLoading")} />
          </Show>
        }
      >
        {(data) => (
          <>
            <ReleasePublishPanel active={props.active} data={data} state={state} />
            <Show when={data().canManageAccess}>
              <ReleaseAccessPanel active={props.active} data={data} state={state} />
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
