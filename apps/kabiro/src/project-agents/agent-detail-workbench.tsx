import { Show } from "solid-js";
import type { ProjectAgentEvalView } from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import type { ChatThreadSummary } from "./agent-detail-helpers";
import { AgentStudioChatPane, type AgentStudioChatTurn } from "./agent-studio-chat-pane";
import { AgentStudioEvalsPane } from "./agent-studio-evals-pane";
import type { ParsedEvalCase } from "./format";

export function AgentDetailWorkbench(props: {
  workbenchTab: "chat" | "evals";
  onWorkbenchTabChange: (tab: "chat" | "evals") => void;
  agentName: string;
  hasModel: boolean;
  hasRepoAgent: boolean;
  isPublished: boolean;
  workspaceAwake: boolean;
  voiceActive: boolean;
  speakReplies: boolean;
  onToggleSpeakReplies: () => void;
  compareMode: boolean;
  onToggleCompareMode: () => void;
  chatThreads: readonly ChatThreadSummary[];
  threadId: string;
  onSelectThread: (tid: string) => void;
  onResetChat: () => void;
  replayHintVisible: boolean;
  onDismissReplayHint: () => void;
  turns: readonly AgentStudioChatTurn[];
  chatInput: string;
  onChatInputChange: (val: string) => void;
  sending: boolean;
  onSendChat: (event?: Event) => void;
  onTryStarter: (prompt: string) => void;
  scrollRef: (el: HTMLDivElement) => void;
  evals: readonly ProjectAgentEvalView[];
  canManageEvals: boolean;
  runningEvals: boolean;
  generatingEvals: boolean;
  evalFormOpen: boolean;
  onEvalFormOpenChange: (open: boolean) => void;
  evalName: string;
  onEvalNameChange: (val: string) => void;
  evalPrompt: string;
  onEvalPromptChange: (val: string) => void;
  evalExpected: string;
  onEvalExpectedChange: (val: string) => void;
  onGenerateEvals: () => void;
  onRunEvals: (evalID?: string) => void;
  onDeleteEval: (evalID: string) => void;
  onSubmitAddEval: (event: Event) => void;
  onImportEvalBatch: (
    cases: readonly ParsedEvalCase[],
    onProgress: (done: number, total: number) => void,
  ) => Promise<{ created: number; failed: number; error?: string }>;
  onOpenSettings?: (() => void) | undefined;
}) {
  return (
    <div class="flex min-h-0 flex-col bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-2">
        <div class="flex items-center gap-2.5">
          <SettingsScopeTabs
            label={t("desktop.agentsTabChat")}
            value={props.workbenchTab}
            options={[
              { id: "chat", label: t("desktop.agentsTabChat") },
              { id: "evals", label: `${t("desktop.agentsTabEvals")} (${props.evals.length})` },
            ]}
            onChange={props.onWorkbenchTabChange}
          />
          <Show when={props.hasRepoAgent}>
            <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
              <span
                class={`size-1.5 rounded-full ${
                  props.workspaceAwake ? "bg-[var(--color-success)]" : "bg-ink-faint"
                }`}
              />
              <span>
                {props.workspaceAwake
                  ? t("desktop.agentsRuntimeWorkspace")
                  : t("desktop.agentsRuntimePreview")}
              </span>
            </span>
          </Show>
        </div>

        <Show when={props.workbenchTab === "chat"}>
          <div class="flex items-center gap-1.5">
            <Show when={props.voiceActive}>
              <button
                type="button"
                data-active={props.speakReplies ? "true" : "false"}
                class="inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                onClick={props.onToggleSpeakReplies}
              >
                <Icon name="mic" />
                <span>
                  {props.speakReplies
                    ? t("desktop.agentsVoiceSpeakStop")
                    : t("desktop.agentsVoiceSpeakReplies")}
                </span>
              </button>
            </Show>
            <Show when={props.hasRepoAgent && !props.isPublished}>
              <button
                type="button"
                data-active={props.compareMode ? "true" : "false"}
                class="cursor-pointer rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                onClick={props.onToggleCompareMode}
              >
                {t("desktop.agentsChatCompareMain")}
              </button>
            </Show>
            <Show when={props.chatThreads.length > 1}>
              <ChoiceSelect
                aria-label={t("desktop.agentsChatThreadLabel")}
                class="min-h-7 max-w-[180px] py-0.5 text-xs"
                value={props.threadId}
                options={props.chatThreads.map((item) => ({
                  value: item.id,
                  label: `${item.label} (${item.count})`,
                }))}
                onChange={props.onSelectThread}
              />
            </Show>
            <Show when={props.turns.length > 0}>
              <button
                type="button"
                class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-1 text-xs text-ink-muted hover:text-ink"
                onClick={props.onResetChat}
              >
                {t("desktop.agentsChatReset")}
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <Show
        when={props.workbenchTab === "chat"}
        fallback={
          <AgentStudioEvalsPane
            evals={props.evals}
            canManage={props.canManageEvals}
            running={props.runningEvals}
            generating={props.generatingEvals}
            formOpen={props.evalFormOpen}
            onFormOpenChange={props.onEvalFormOpenChange}
            evalName={props.evalName}
            onEvalNameChange={props.onEvalNameChange}
            evalPrompt={props.evalPrompt}
            onEvalPromptChange={props.onEvalPromptChange}
            evalExpected={props.evalExpected}
            onEvalExpectedChange={props.onEvalExpectedChange}
            onGenerate={props.onGenerateEvals}
            onRun={props.onRunEvals}
            onDelete={props.onDeleteEval}
            onSubmitAdd={props.onSubmitAddEval}
            onImportBatch={props.onImportEvalBatch}
          />
        }
      >
        <AgentStudioChatPane
          agentName={props.agentName}
          hasModel={props.hasModel}
          replayHintVisible={props.replayHintVisible}
          onDismissReplayHint={props.onDismissReplayHint}
          turns={props.turns}
          starterEvals={props.evals}
          chatInput={props.chatInput}
          onChatInputChange={props.onChatInputChange}
          sending={props.sending}
          onSend={props.onSendChat}
          onTryStarter={props.onTryStarter}
          onOpenSettings={props.onOpenSettings}
          scrollRef={props.scrollRef}
        />
      </Show>
    </div>
  );
}

export function AgentIntegrateDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  integrateMode: "auto" | "folder";
  onModeChange: (mode: "auto" | "folder") => void;
  integrateFolder: string;
  onFolderChange: (folder: string) => void;
  repoTargetFolders: readonly string[];
  onSubmit: () => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-md">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsIntegrateTitle")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>

        <p class="m-0 mt-2 text-xs leading-relaxed text-ink-muted">
          {t("desktop.agentsIntegrateBody")}
        </p>

        <div class="mt-4 grid gap-2.5">
          <button
            type="button"
            class={`grid cursor-pointer gap-0.5 rounded-lg border p-3 text-left transition-colors ${
              props.integrateMode === "auto"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card hover:border-line-accent"
            }`}
            onClick={() => props.onModeChange("auto")}
          >
            <span class="text-xs font-semibold text-ink">
              {t("desktop.agentsIntegrateAutoLabel")}
            </span>
            <span class="text-xs text-ink-muted">{t("desktop.agentsIntegrateAutoDesc")}</span>
          </button>

          <div
            class={`grid gap-2 rounded-lg border p-3 transition-colors ${
              props.integrateMode === "folder"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card"
            }`}
          >
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink"
              onClick={() => props.onModeChange("folder")}
            >
              {t("desktop.agentsIntegrateFolderLabel")}
            </button>
            <Show when={props.integrateMode === "folder"}>
              <ChoiceSelect
                aria-label={t("desktop.agentsIntegrateFolderLabel")}
                class="w-full font-mono text-xs"
                value={props.integrateFolder}
                options={[
                  { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                  ...props.repoTargetFolders.map((folder) => ({ value: folder, label: folder })),
                ]}
                onChange={props.onFolderChange}
              />
            </Show>
          </div>
        </div>

        <div class="mt-5 flex justify-end gap-2">
          <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
          <Button type="button" class="primary-button h-8 px-3.5 text-xs" onClick={props.onSubmit}>
            <Icon name="agent" />
            <span>{t("desktop.agentsIntegrateSubmit")}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
