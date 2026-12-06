import { For, Show } from "solid-js";
import type {
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function WorkflowRunPanel(props: {
  inputJson: string;
  onInputJsonChange: (next: string) => void;
  replayHintVisible?: boolean | undefined;
  onDismissReplayHint?: (() => void) | undefined;
  running: boolean;
  error: string;
  result: ProjectAgentWorkflowRunResult | null;
  stepByNodeId: Map<string, ProjectAgentWorkflowStepState>;
  resumeNote: string;
  onResumeNoteChange: (next: string) => void;
  onRun: () => void;
  onResume: (nodeId: string, decision: "approve" | "reject") => void;
  onSelectNode: (nodeId: string) => void;
}) {
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto">
      <Show when={props.replayHintVisible}>
        <div class="flex items-center justify-between gap-2 rounded-sm border border-line-subtle bg-accent/55 px-3 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsWorkflowReplayBanner")}</span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
            aria-label="Dismiss replay notice"
            onClick={() => props.onDismissReplayHint?.()}
          >
            ×
          </button>
        </div>
      </Show>

      <label class="grid gap-1.5">
        <span class="text-xs font-medium text-ink-soft">
          {t("desktop.agentsWorkflowRunInputLabel")}
        </span>
        <textarea
          rows={4}
          class="w-full resize-y rounded-lg border border-line-subtle bg-card p-2.5 font-mono text-xs text-ink focus:border-line-accent focus:outline-none"
          value={props.inputJson}
          onInput={(e) => props.onInputJsonChange(e.currentTarget.value)}
        />
      </label>

      <Show when={props.error}>
        {(err) => (
          <div
            class="rounded-md border border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-3 py-2 text-xs text-ink"
            role="alert"
          >
            {err()}
          </div>
        )}
      </Show>

      <Show
        when={props.result?.status === "suspended" && props.result?.suspendedNodeId}
        fallback={
          <div class="flex items-center justify-end">
            <Button
              type="button"
              class="primary-button h-8 px-3.5 text-xs"
              disabled={props.running}
              onClick={() => props.onRun()}
            >
              <Icon name="play" />
              <span>
                {props.running
                  ? t("desktop.agentsWorkflowRunRunning")
                  : t("desktop.agentsWorkflowRunStart")}
              </span>
            </Button>
          </div>
        }
      >
        {(suspendedId) => {
          const suspendedStep = () => props.stepByNodeId.get(suspendedId());
          return (
            <div class="grid gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--color-warning)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_10%,transparent)] p-3.5">
              <div class="grid gap-0.5">
                <span class="text-xs font-semibold text-ink">
                  ⏸ {t("desktop.agentsWorkflowRunWaitingApproval")} ·{" "}
                  {suspendedStep()?.label ?? suspendedId()}
                </span>
                <Show when={suspendedStep()?.suspendReason}>
                  {(reason) => <span class="text-xs text-ink-muted">{reason()}</span>}
                </Show>
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsWorkflowRunNotePlaceholder")}
                value={props.resumeNote}
                onValueChange={(value) => props.onResumeNoteChange(value)}
              />
              <div class="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  class="quiet-button h-7.5 px-2.5 text-xs text-danger"
                  disabled={props.running}
                  onClick={() => props.onResume(suspendedId(), "reject")}
                >
                  {t("desktop.agentsWorkflowRunReject")}
                </Button>
                <Button
                  type="button"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={props.running}
                  onClick={() => props.onResume(suspendedId(), "approve")}
                >
                  <Icon name="check" />
                  <span>{t("desktop.agentsWorkflowRunApprove")}</span>
                </Button>
              </div>
            </div>
          );
        }}
      </Show>

      <Show when={props.result}>
        {(res) => (
          <div class="grid gap-2 border-t border-line-subtle pt-3">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-ink">{t("desktop.agentsTraceWaterfallTitle")}</span>
              <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                {res().durationMs} ms
              </span>
            </div>
            <div class="divide-y divide-line-subtle border-y border-line-subtle">
              <For each={res().steps}>
                {(step) => (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-start justify-between gap-2 border-0 bg-transparent px-1 py-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                    onClick={() => props.onSelectNode(step.nodeId)}
                  >
                    <div class="grid min-w-0 flex-1 gap-0.5">
                      <div class="flex items-center gap-1.5">
                        <span
                          class={`size-1.5 flex-none rounded-full ${
                            step.status === "ok"
                              ? "bg-[var(--color-success)]"
                              : step.status === "suspended"
                                ? "bg-[var(--color-warning)]"
                                : step.status === "error"
                                  ? "bg-[var(--color-danger)]"
                                  : "bg-ink-faint"
                          }`}
                        />
                        <span class="truncate text-xs font-medium text-ink">{step.label}</span>
                      </div>
                      <Show when={step.outputPreview}>
                        {(preview) => (
                          <span class="truncate pl-3 font-mono text-[10.5px] text-ink-muted">
                            {preview()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <span class="flex-none font-mono text-[10.5px] tabular-nums text-ink-faint">
                      {step.status === "skipped"
                        ? t("desktop.agentsWorkflowRunSkipped")
                        : step.durationMs !== undefined
                          ? `${step.durationMs}ms`
                          : "—"}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
