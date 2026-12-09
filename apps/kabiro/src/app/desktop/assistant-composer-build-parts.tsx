import { createEffect, createSignal, Show, untrack } from "solid-js";
import { VoiceInputButton } from "../../integrations/voice/client";
import { type TranslationKey, t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { buildAgentHint } from "./agent-view-state";
import { COMPOSER_PRIMARY_BUTTON_CLASS } from "./assistant-composer-shared";
import type { AssistantPanelModel } from "./kabiro-view-models";

const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "desktop.changeStateStarting",
  active: "desktop.changeStateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "desktop.changeStateCancelled",
  failed: "desktop.changeStateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

function localizeChangeState(state: string | undefined): string {
  const key = state ? CHANGE_STATE_KEYS[state] : undefined;
  return t(key ?? "desktop.stateUnavailable");
}

function isBuildErrorVisible(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (!agent.lastError) return false;
  return !(agent.stopPending && agent.lastError.startsWith("Stop remains unconfirmed."));
}

export function buildTextareaPlaceholder(model: AssistantPanelModel): string {
  if (model.codingWriterBlocked()) return t("desktop.placeholderWriterBlocked");
  const state = model.agent().state;
  if (state === "failed") return t("desktop.placeholderBuildFailed");
  if (state === "stopped") return t("desktop.placeholderBuildDefault");
  if (model.agentTurnBusy()) return t("desktop.placeholderBuildBusy");
  return t("desktop.placeholderBuildDefault");
}

function buildSubmitAriaLabel(model: AssistantPanelModel): string {
  if (model.canPromptBuild()) return t("desktop.sendMessage");
  return model.agent().state === "failed"
    ? t("desktop.retryImplementation")
    : t("desktop.startImplementation");
}

function isBuildSubmitDisabled(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (model.pending() || model.assistantContextLoading() || model.codingWriterBlocked()) {
    return true;
  }
  if (!model.agentViewLoaded() || model.agentNeedsResolution()) return true;
  if (agent.commitOperation || agent.stopPending) return true;
  if (!model.canPromptBuild() && !model.modelRelayConfigured()) return true;
  return model.blockersFor(model.assistantTicketID() ?? "").length > 0;
}

function buildSubmitTitle(model: AssistantPanelModel): string | undefined {
  if (!model.modelRelayConfigured()) return t("desktop.connectModelBeforeImplement");
  return buildAgentHint(model.agent());
}

export function createStopGuard(showingStop: () => boolean) {
  const [stopGuardActive, setStopGuardActive] = createSignal(false);
  let wasShowingStop = untrack(showingStop);
  createEffect(showingStop, (active) => {
    if (active && !wasShowingStop) {
      wasShowingStop = true;
      setStopGuardActive(true);
      const timer = setTimeout(() => setStopGuardActive(false), 350);
      return () => clearTimeout(timer);
    }
    wasShowingStop = active;
    if (!active) setStopGuardActive(false);
  });
  return stopGuardActive;
}

export function BuildStatusNotices(props: { model: AssistantPanelModel }) {
  return (
    <>
      <Show when={isBuildErrorVisible(props.model)}>
        <p class="inline-error" role="alert">
          {props.model.agent().lastError}
        </p>
      </Show>
      <Show when={props.model.agentViewLoaded() && !props.model.agentCanRun()}>
        <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
          {props.model.threadChange()?.state === "branch-pending"
            ? t("desktop.branchPendingNotice")
            : t("desktop.ticketReadOnlyNotice", {
                state: localizeChangeState(props.model.threadChange()?.state),
              })}
        </p>
      </Show>
    </>
  );
}

export function AttachedIDEFileChip(props: { path: string; onDismiss: (path: string) => void }) {
  const fileName = () => props.path.split("/").pop() ?? props.path;
  return (
    <div class="col-span-full flex items-center gap-1.5 mb-1">
      <span
        class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-ink-muted text-[11px] font-mono"
        title={props.path}
      >
        <span>@{fileName()}</span>
        <button
          type="button"
          class="inline-grid place-items-center size-4 border-0 bg-transparent text-ink-faint hover:text-ink cursor-pointer"
          aria-label={t("desktop.removeFileContextAria", { file: fileName() })}
          onClick={() => props.onDismiss(props.path)}
        >
          ×
        </button>
      </span>
    </div>
  );
}

export function BuildComposerActions(props: {
  model: AssistantPanelModel;
  showingStop: boolean;
  stopGuardActive: boolean;
  onTranscript: (transcript: string) => void;
}) {
  return (
    <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
      <Show when={props.model.canPromptBuild()}>
        <VoiceInputButton
          compact
          disabled={props.model.pending() || props.model.assistantContextLoading()}
          onTranscript={props.onTranscript}
        />
      </Show>
      <Show
        when={props.showingStop}
        fallback={
          <button
            type="submit"
            class={COMPOSER_PRIMARY_BUTTON_CLASS}
            aria-label={buildSubmitAriaLabel(props.model)}
            disabled={isBuildSubmitDisabled(props.model)}
            title={buildSubmitTitle(props.model)}
          >
            <Icon name={props.model.canPromptBuild() ? "send" : "play"} />
            <Show
              when={!props.model.canPromptBuild()}
              fallback={
                <span class="sr-only">
                  {props.model.agent().state === "stopped" ? t("common.resume") : t("common.send")}
                </span>
              }
            >
              {props.model.agent().state === "failed" ? t("common.retry") : t("common.start")}
            </Show>
          </button>
        }
      >
        <button
          type="button"
          class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          aria-label={
            props.model.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("desktop.stopCoding")
          }
          disabled={props.model.pending() || props.model.agent().stopPending}
          data-stop-guard={props.stopGuardActive ? "true" : undefined}
          onClick={() => {
            if (props.stopGuardActive) return;
            void props.model.stopAgent();
          }}
        >
          <Icon name="stop" />
          <span class="sr-only">
            {props.model.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("common.stop")}
          </span>
        </button>
      </Show>
    </div>
  );
}

export function prependActiveIDEFile(
  textarea: HTMLTextAreaElement | undefined,
  filePath: string,
): void {
  if (!textarea?.value.trim()) return;
  const prefix = `[Active file: ${filePath}]\n`;
  if (!textarea.value.startsWith(prefix)) {
    textarea.value = `${prefix}${textarea.value}`;
  }
}
