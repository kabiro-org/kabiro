import { For, Show } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { PersonalCodingChangeReceipt } from "../../coding/workspace/personal-coding-form-card";
import { type TranslationKey, t } from "../i18n/client";
import { Icon, IconBox } from "../ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import {
  bindComposerRequestSync,
  ComposerFocusStrip,
  ComposerShell,
  UnifiedChatComposer,
} from "./chat-primitives";
import type { ChatSessionAdapter } from "./chat-session-adapter";
import { isRunningProjectChange, useDesktopShell } from "./desktop-space-state";
import type { PersonalCodingController } from "./personal-coding-state";

const CODING_MODE_TRIGGER =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink transition-colors hover:border-line-subtle hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus [&_svg]:size-3 [&_svg]:text-ink-faint";
const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "common.stateStarting",
  active: "common.stateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "common.stateCancelled",
  failed: "common.stateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

const CodingModeMenu = (props: { c: PersonalCodingController }) => (
  <>
    <Menu>
      <MenuTrigger
        type="button"
        class={CODING_MODE_TRIGGER}
        aria-label={t("desktop.codingMode")}
        data-tip={t("desktop.codingModeShiftTabTip")}
        data-tip-speed="quick"
      >
        <span>{t(props.c.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}</span>
        <Icon name="chevron" />
      </MenuTrigger>
      <MenuContent
        side="top"
        align="start"
        sideOffset={6}
        class="w-56"
        aria-label={t("desktop.codingMode")}
      >
        <For each={["build", "plan"] as const}>
          {(opt) => (
            <MenuItem
              value={opt}
              class="items-start justify-between gap-2 py-1.5"
              onSelect={() => opt !== props.c.mode() && props.c.setMode(opt)}
            >
              <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                <span class="text-xs font-medium leading-tight text-ink">
                  {t(opt === "build" ? "common.build" : "desktop.codingModePlan")}
                </span>
                <span class="text-[11px] font-normal leading-tight text-ink-faint">
                  {t(
                    opt === "build" ? "desktop.codingModeBuildHint" : "desktop.codingModePlanHint",
                  )}
                </span>
              </span>
              <Show when={props.c.mode() === opt}>
                <IconBox name="check" class="mt-0.5 text-river-deep [&_svg]:size-3.5" />
              </Show>
            </MenuItem>
          )}
        </For>
      </MenuContent>
    </Menu>
    <Show when={!props.c.isAvailable()}>
      <span class="min-w-0 truncate font-sans text-[11px] text-ink-faint">
        {t("desktop.workspaceWaking")}
      </span>
    </Show>
  </>
);

function ComposerStatusHeaders(props: {
  coding: PersonalCodingController | undefined;
  isBuild: boolean;
}) {
  const {
    permissions,
    store,
    windowState,
    workspaceActions,
    conversationState,
    agentState,
    presentation,
  } = useDesktopShell();
  const threadChange = () => presentation.threadChange();
  const dirty = () => props.coding?.view()?.dirtyFiles ?? [];
  const readOnlyNotice = () => {
    const ch = threadChange();
    if (
      !permissions.canDevelopProject() &&
      props.isBuild &&
      ch &&
      isRunningProjectChange(ch, ch.projectId)
    )
      return t("desktop.contributorBuildObservingNotice");
    if (permissions.canDevelopProject() && ch?.state === "starting")
      return t("desktop.branchPendingNotice");
    return t("desktop.ticketReadOnlyNotice", {
      state: t((ch?.state ? CHANGE_STATE_KEYS[ch.state] : undefined) ?? "desktop.stateUnavailable"),
    });
  };

  return (
    <>
      <Show when={props.coding?.composerError()}>
        {(msg) => (
          <p class="m-0 border-b border-line-danger bg-danger-surface px-3 py-1.5 text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>
      <Show
        when={
          props.coding &&
          !props.coding.isWorking() &&
          !props.coding.view()?.pendingForm &&
          dirty().length > 0
            ? props.coding
            : undefined
        }
      >
        {(c) => (
          <PersonalCodingChangeReceipt
            dirtyFiles={dirty()}
            canUndoLast={Boolean(c().view()?.canUndoLast)}
            diffOpen={c().ui.diffOpen}
            activeDiff={c().ui.activeDiff}
            diffLoading={c().ui.diffLoading}
            actionBusy={c().busyAction() !== "idle"}
            shipping={c().busyAction() === "shipping"}
            onToggleDiff={() => c().patchUi({ diffOpen: !c().ui.diffOpen })}
            onUndoLast={() => void c().undoLast()}
            onDiscard={(path) => void c().discard(path)}
            onOpenFileDiff={(path) => void c().openFileDiff(path)}
            onShipToReview={() => void c().shipToReview()}
          />
        )}
      </Show>
      <Show when={!props.coding}>
        <div class="assistant-context-row flex w-full flex-col gap-1.5 px-3 pt-2 [&:not(:has(>*))]:hidden">
          <AgentBlockers
            projectID={store.selectedProjectID}
            mode={presentation.conversationMode()}
            settingsOpen={windowState.workspaceView() === "settings"}
            onSettings={() => workspaceActions.openSettings()}
            turn={
              props.isBuild && threadChange()
                ? agentState.agent().turn
                : conversationState.current()?.turn
            }
          />
        </div>
        <Show
          when={
            props.isBuild &&
            (!permissions.canDevelopProject() ||
              (presentation.agentViewLoaded() && !presentation.agentCanRun()))
          }
        >
          <p class="agent-unavailable m-0 border-t border-line-subtle bg-subpane px-3 py-2.5 text-xs leading-[1.45] text-ink-muted">
            {readOnlyNotice()}
          </p>
        </Show>
      </Show>
    </>
  );
}

export function AssistantComposer(props: { session: ChatSessionAdapter }) {
  const { store, studio, presentation, assistantContextLoading, assistantPending, commands } =
    useDesktopShell();
  const cfg = () => props.session.composerConfig();
  const notifyReady = bindComposerRequestSync({
    controller: commands.composerRequests,
    textarea: props.session.textareaEl,
    disabled: props.session.inputDisabled,
    blocked: () => props.session.mode() !== "coding" && assistantContextLoading(),
    onApplyText: props.session.applyComposerRequest,
  });

  return (
    <ComposerShell class={cfg().shellClass}>
      <ComposerStatusHeaders coding={props.session.coding()} isBuild={props.session.isBuild()} />
      <ComposerFocusStrip
        focus={cfg().focus}
        onClear={() => studio.setActiveStudioFocus(undefined)}
      />
      <Show when={cfg().showComposer}>
        <UnifiedChatComposer
          {...cfg().composer}
          onSubmit={(e) => props.session.submit(e)}
          onValueChange={props.session.setDraft}
          onKeyDown={props.session.onKeyDown}
          textareaRef={(el) => props.session.bindTextarea(el, notifyReady)}
          onTranscript={props.session.onTranscript}
          toolbarStart={
            <Show
              when={props.session.coding()}
              fallback={
                <Show when={cfg().composer.showTextarea}>
                  <ChatSkillPicker
                    projectID={store.selectedProjectID}
                    workType={props.session.isBuild() ? "build" : "planning"}
                    changeID={props.session.isBuild() ? presentation.threadChange()?.id : undefined}
                    scope={props.session.scope()}
                    textarea={props.session.textareaEl}
                    disabled={
                      props.session.isBuild() ? cfg().composer.disabled : assistantPending()
                    }
                  />
                </Show>
              }
            >
              {(c) => <CodingModeMenu c={c()} />}
            </Show>
          }
        />
        <Show when={cfg().showModelRelayNote}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </ComposerShell>
  );
}
