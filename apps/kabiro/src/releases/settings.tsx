import { createEffect, Show } from "solid-js";
import { t } from "../i18n/client";
import { Feedback } from "../ui/feedback";
import { SettingsCardSkeleton } from "../ui/settings-controls";
import { ReleaseAccessPanel } from "./settings-access";
import { ReleasePublishPanel } from "./settings-publish";
import { createReleaseSettingsState } from "./settings-state";

export function ReleaseSettings(props: {
  projectID: string;
  active: boolean;
  embedded?: boolean | undefined;
  refreshTick?: number | undefined;
}) {
  const state = createReleaseSettingsState(props);

  createEffect(
    () => props.refreshTick,
    (tick) => {
      if (tick && tick > 0) state.refresh();
    },
  );

  return (
    <section
      class={`release-settings grid gap-5 min-w-0 text-sm leading-[var(--leading-body)] max-[760px]:px-4${
        props.embedded
          ? " [&_.settings-card]:max-w-none [&_.settings-card]:rounded-none [&_.settings-card]:border-0 [&_.settings-card]:border-t [&_.settings-card]:border-line-subtle [&_.settings-card]:bg-transparent [&_.settings-card]:shadow-none [&_.settings-card-header]:px-0 [&_.settings-card-footer]:px-0 [&_.settings-card-footer]:bg-transparent"
          : ""
      }`}
      aria-label={t("settingsOps.releaseSectionAria")}
      aria-busy={state.busy() ? "true" : "false"}
    >
      <div
        class={
          props.embedded
            ? "flex flex-wrap items-center justify-between gap-3 pt-1"
            : "settings-scope-bar"
        }
      >
        <p class="release-note m-0 max-w-[72ch] text-xs font-normal text-ink-muted">
          {t("settingsOps.releaseIntro")}
        </p>
        <Show when={!props.embedded}>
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
        </Show>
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
