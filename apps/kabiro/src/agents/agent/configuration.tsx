import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { ConversationMode } from "#domain/conversation/conversation";
import type { InheritedModelSettingsView } from "#domain/conversation/model-inheritance";
import { librarySkillsAvailable, type SkillLibraryView } from "#domain/conversation/skill-library";
import type { TurnObservation } from "#domain/conversation/turn-observation";
import { t } from "../../app/i18n/client";
import { getProjectModels } from "../../platform/server-functions/models";
import { serverCall } from "../../platform/server-functions/result";
import { getSkillLibrary } from "../../platform/server-functions/skills";
import { projectFailureNotice } from "./failure-notice";

export function AgentBlockers(props: {
  projectID: string | undefined;
  mode: ConversationMode;
  turn: TurnObservation | undefined;
  settingsOpen: boolean;
  onSettings: (opener: HTMLElement) => void;
}) {
  const [configuration, setConfiguration] = createSignal<{
    models: InheritedModelSettingsView;
    skills: SkillLibraryView;
  }>();
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [refresh, setRefresh] = createSignal(0);
  let loadedScope: string | undefined;
  let currentRequest: AbortController | undefined;
  onCleanup(() => currentRequest?.abort());
  createEffect(
    () => [props.projectID, props.settingsOpen, props.turn?.id, refresh()] as const,
    ([projectID, settingsOpen, turnID, revision]) => {
      const scope = JSON.stringify([projectID, settingsOpen, turnID, revision]);
      if (scope === loadedScope) return;
      loadedScope = scope;
      currentRequest?.abort();
      setConfiguration(undefined);
      setLoadFailed(false);
      if (!projectID || settingsOpen) return;
      const abort = new AbortController();
      currentRequest = abort;
      void Promise.all([
        serverCall(getProjectModels({ ...{ signal: abort.signal }, data: [projectID] })),
        serverCall(getSkillLibrary({ ...{ signal: abort.signal }, data: [projectID] })),
      ])
        .then(([models, skills]) => {
          if (!abort.signal.aborted) setConfiguration({ models, skills });
        })
        .catch(() => {
          if (!abort.signal.aborted) setLoadFailed(true);
        });
    },
  );
  const error = () => (loadFailed() ? t("workspace.agentConfigCheckError") : "");
  const role = () => (props.mode === "build" ? "build" : "planning");
  const retainedBuild = () => props.mode === "build" && props.turn?.engine === "opencode";
  const defaults = () => {
    const value = configuration();
    if (!value) return undefined;
    return {
      model: value.models.effective[role()],
      skillsAvailable: librarySkillsAvailable(value.skills.entries, value.skills.choices, role()),
      providerConfigured: value.models.system.connection.configured,
    };
  };
  const blocked = () => {
    const value = defaults();
    if (!value) return undefined;
    if (!value.providerConfigured) return t("workspace.agentProviderNotConfigured");
    if (!retainedBuild() && !value.model.available)
      return t("workspace.agentDefaultModelNotPermitted");
    if (!retainedBuild() && !value.skillsAvailable)
      return t("workspace.agentAssignedSkillUnavailable");
    return undefined;
  };
  const turnFailure = () =>
    !blocked() &&
    props.turn?.engine === "mastra" &&
    ["uncertain", "failed", "stopped"].includes(props.turn.state)
      ? projectFailureNotice(props.turn)
      : undefined;

  return (
    <>
      <Show when={blocked() || error()}>
        <div
          class="agent-configuration-note flex w-full flex-col gap-2 rounded-[8px] border border-line-subtle bg-card/90 px-3.5 py-2.5 text-xs shadow-control"
          role={blocked() ? "status" : "alert"}
        >
          <p
            class={`m-0 leading-[var(--leading-body)] ${error() ? "text-danger" : "text-ink-soft"}`}
          >
            {blocked() ?? error()}
          </p>
          <div class="agent-configuration-actions flex items-center justify-end gap-2">
            <button
              type="button"
              class="quiet-button h-7 px-2.5 text-xs"
              onClick={() => setRefresh((value) => value + 1)}
            >
              {t("common.retry")}
            </button>
            <button
              type="button"
              class="primary-button h-7 px-3 text-xs"
              onClick={(event) => props.onSettings(event.currentTarget)}
            >
              {t("workspace.agentOpenSettings")}
            </button>
          </div>
        </div>
      </Show>
      <Show when={turnFailure()}>
        {(msg) => (
          <p
            class="agent-configuration-note m-0 w-full rounded-[8px] border border-line-danger bg-danger-surface px-3.5 py-2 text-xs leading-[var(--leading-body)] text-danger"
            role="alert"
          >
            {msg()}
          </p>
        )}
      </Show>
    </>
  );
}
