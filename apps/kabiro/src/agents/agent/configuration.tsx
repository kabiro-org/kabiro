import { createSignal, Show } from "solid-js";
import type { ConversationMode, TurnObservation } from "#domain/conversation";
import type { InheritedModelSettingsView } from "#domain/models";
import { librarySkillsAvailable, type SkillLibraryView } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { getProjectModels } from "../../platform/server-functions/models";
import { serverCall } from "../../platform/server-functions/result";
import { getSkillLibrary } from "../../platform/server-functions/skills";

function resolveTurnNotice(
  turn: Pick<TurnObservation, "id" | "state" | "summary">,
): { id: string; message: string; tone: "neutral" | "danger" } | undefined {
  if (!["uncertain", "failed", "stopped"].includes(turn.state)) return undefined;
  const summary = turn.summary?.trim();
  if (summary && /^The Ticket changed\b/i.test(summary)) {
    return { id: turn.id, message: t("workspace.agentTurnStaleTicketNotice"), tone: "neutral" };
  }
  if (turn.state === "stopped") {
    return { id: turn.id, message: t("workspace.agentTurnStoppedNotice"), tone: "neutral" };
  }
  if (turn.state === "uncertain") {
    return { id: turn.id, message: t("workspace.agentTurnUncertainNotice"), tone: "danger" };
  }
  return {
    id: turn.id,
    message: summary || t("workspace.agentTurnFailedNotice"),
    tone: "danger",
  };
}

export function AgentBlockers(props: {
  projectID: string | undefined;
  mode: ConversationMode;
  turn: TurnObservation | undefined;
  settingsOpen: boolean;
  onSettings: (opener: HTMLElement) => void;
}) {
  const activeProjectID = () => (!props.settingsOpen ? props.projectID : undefined);

  const modelsQuery = createLiveQuery<InheritedModelSettingsView, string>({
    scope: activeProjectID,
    readSource: () => null,
    fetch: (projectID, signal) =>
      serverCall(getProjectModels({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("workspace.agentConfigCheckError"),
    staleCacheKey: (projectID) => `models:project:${projectID}`,
  });

  const skillsQuery = createLiveQuery<SkillLibraryView, string>({
    scope: activeProjectID,
    readSource: () => null,
    fetch: (projectID, signal) =>
      serverCall(getSkillLibrary({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("workspace.agentConfigCheckError"),
    staleCacheKey: (projectID) => `skills:library:${projectID}`,
  });

  const error = () =>
    modelsQuery.error() || skillsQuery.error() ? t("workspace.agentConfigCheckError") : "";
  const role = () => (props.mode === "build" ? "build" : "planning");
  const retainedBuild = () => props.mode === "build" && props.turn?.engine === "opencode";
  const defaults = () => {
    const models = modelsQuery.data();
    const skills = skillsQuery.data();
    if (!models || !skills) return undefined;
    return {
      model: models.effective[role()],
      skillsAvailable: librarySkillsAvailable(skills.entries, skills.choices, role()),
      providerConfigured: models.system.connection.configured,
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
  const [dismissedTurnID, setDismissedTurnID] = createSignal<string>();
  const turnFailure = () => {
    if (blocked() || props.turn?.engine !== "mastra") return undefined;
    const notice = resolveTurnNotice(props.turn);
    if (!notice || notice.id === dismissedTurnID()) return undefined;
    return notice;
  };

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
              onClick={() => {
                void modelsQuery.reload();
                void skillsQuery.reload();
              }}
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
        {(notice) => (
          <div
            class={`agent-configuration-note flex w-full items-start justify-between gap-2 rounded-[8px] border px-3.5 py-2 text-xs leading-[var(--leading-body)] ${
              notice().tone === "danger"
                ? "border-line-danger bg-danger-surface text-danger"
                : "border-line-subtle bg-card/90 text-ink-muted"
            }`}
            role={notice().tone === "danger" ? "alert" : "status"}
          >
            <p class="m-0 min-w-0 flex-1">{notice().message}</p>
            <button
              type="button"
              class="bare-icon flex-none opacity-70 hover:opacity-100"
              aria-label={t("common.dismiss")}
              onClick={() => setDismissedTurnID(notice().id)}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
      </Show>
    </>
  );
}
