import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { ConversationMode } from "#domain/conversation/conversation";
import type { InheritedModelSettingsView } from "#domain/conversation/model-inheritance";
import { librarySkillsAvailable, type SkillLibraryView } from "#domain/conversation/skill-library";
import type { TurnObservation } from "#domain/conversation/turn-observation";
import { t } from "../i18n/client";
import { getProjectModels } from "../server-functions/models";
import { serverCall } from "../server-functions/result";
import { getSkillLibrary } from "../server-functions/skills";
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
  return (
    <>
      <Show
        when={
          props.turn?.engine === "mastra" &&
          ["uncertain", "failed", "stopped"].includes(props.turn.state)
        }
      >
        <p
          class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]"
          role="alert"
        >
          {props.turn ? projectFailureNotice(props.turn) : ""}
        </p>
      </Show>
      <Show when={blocked() || error()}>
        <p
          class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]"
          role={blocked() ? "status" : "alert"}
        >
          {blocked() ?? error()}
        </p>
      </Show>
      <Show when={blocked() || error()}>
        <div class="agent-configuration-actions flex flex-wrap gap-2 mt-2">
          <button
            type="button"
            class="quiet-button"
            onClick={() => setRefresh((value) => value + 1)}
          >
            {t("common.retry")}
          </button>
          <button
            type="button"
            class="quiet-button"
            onClick={(event) => props.onSettings(event.currentTarget)}
          >
            {t("workspace.agentOpenSettings")}
          </button>
        </div>
      </Show>
    </>
  );
}
