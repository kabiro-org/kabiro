import { createSignal, Show } from "solid-js";
import type { ConversationMode, TurnObservation } from "#domain/conversation";
import type { InheritedModelSettingsView } from "#domain/models";
import { librarySkillAssignments, type SkillLibraryView } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { rpc } from "../../platform/rpc/client";

export function AgentBlockers(props: {
  projectID: string | undefined;
  mode: ConversationMode;
  turn: TurnObservation | undefined;
  settingsOpen: boolean;
  onSettings: (opener: HTMLElement) => void;
}) {
  const scope = () => (!props.settingsOpen ? props.projectID : undefined);
  const modelsQuery = createAsyncRead<InheritedModelSettingsView, string>({
    scope,
    dedupeKey: (id) => `project-models:${id}`,
    fetch: (id, signal) => rpc.getProjectModels(id, signal),
    fallbackError: t("workspace.agentConfigCheckError"),
  });
  const skillsQuery = createAsyncRead<SkillLibraryView, string>({
    scope,
    dedupeKey: (id) => `skill-library:summary:${id}`,
    fetch: (id, signal) => rpc.getSkillLibrary({ projectId: id, summaryOnly: true }, signal),
    fallbackError: t("workspace.agentConfigCheckError"),
  });
  const error = () =>
    modelsQuery.error() || skillsQuery.error() ? t("workspace.agentConfigCheckError") : "";
  const blocked = () => {
    const [models, skills] = [modelsQuery.data(), skillsQuery.data()];
    if (!models || !skills) return undefined;
    if (!models.system.connection.configured) return t("workspace.agentProviderNotConfigured");
    if (props.mode === "build" && props.turn?.engine === "opencode") return undefined;
    const role = props.mode === "build" ? "build" : "planning";
    if (!models.effective[role].available) return t("workspace.agentDefaultModelNotPermitted");
    try {
      librarySkillAssignments(skills.entries, skills.choices, role);
    } catch {
      return t("workspace.agentAssignedSkillUnavailable");
    }
    return undefined;
  };
  const [dismissedTurnID, setDismissedTurnID] = createSignal<string>();
  const turnFailure = () => {
    const turn = props.turn;
    if (
      blocked() ||
      turn?.engine !== "native" ||
      (turn.state !== "failed" && turn.state !== "stopped") ||
      turn.id === dismissedTurnID()
    )
      return undefined;
    const summary = turn.summary?.trim();
    if (summary && /^The Ticket changed\b/i.test(summary))
      return {
        id: turn.id,
        message: t("workspace.agentTurnStaleTicketNotice"),
        tone: "neutral" as const,
      };
    if (turn.state === "stopped")
      return {
        id: turn.id,
        message: t("workspace.agentTurnStoppedNotice"),
        tone: "neutral" as const,
      };
    return {
      id: turn.id,
      message: summary || t("workspace.agentTurnFailedNotice"),
      tone: "danger" as const,
    };
  };

  return (
    <>
      <Show when={blocked() || error()}>
        <div
          class="agent-configuration-note flex w-full flex-wrap items-center justify-between gap-2 border-0 border-b border-line-subtle/60 bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] px-3.5 py-2 text-xs"
          role={blocked() ? "status" : "alert"}
        >
          <p
            class={[
              "m-0 min-w-0 flex-1 leading-[var(--leading-body)]",
              error() ? "text-danger" : "text-ink-muted",
            ]}
          >
            {blocked() ?? error()}
          </p>
          <div class="agent-configuration-actions flex flex-none items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              class="h-6 min-h-6 px-2 text-xs"
              onClick={() => {
                void modelsQuery.reload();
                void skillsQuery.reload();
              }}
            >
              {t("common.retry")}
            </Button>
            <Button
              variant="primary"
              size="xs"
              class="h-6 min-h-6 px-2.5 text-xs"
              onClick={(event) => props.onSettings(event.currentTarget)}
            >
              {t("workspace.agentOpenSettings")}
            </Button>
          </div>
        </div>
      </Show>
      <Show when={turnFailure()}>
        {(notice) => (
          <div
            class={[
              "agent-configuration-note flex w-full items-start justify-between gap-2 border-0 border-b px-3.5 py-2 text-xs leading-[var(--leading-body)]",
              notice().tone === "danger"
                ? "border-line-danger bg-danger-surface text-danger"
                : "border-line-subtle bg-subpane text-ink-muted",
            ]}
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
