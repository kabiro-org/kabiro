import { createMemo, createSignal, Show } from "solid-js";
import type {
  RepoToolSummary,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import { ChoiceSelect } from "../../app/ui/select";
import { CodeSnippetBlock } from "./code-snippet-block";

export function StepCodeCallout(props: {
  node: RepoWorkflowNode;
  workflow: RepoWorkflowSummary;
  repoTools: readonly RepoToolSummary[];
  onDismiss: () => void;
  onEditWithAI: (input: { title: string; prompt: string }) => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const matchedTool = createMemo(() =>
    props.repoTools.find((tool) => tool.id === props.node.id || tool.name === props.node.id),
  );
  const [sourceView, setSourceView] = createSignal<"tool" | "step">("tool");
  const showingTool = () => Boolean(matchedTool()?.sourceCode) && sourceView() === "tool";
  const activeCode = () =>
    showingTool()
      ? (matchedTool()?.sourceCode ?? "")
      : (props.node.codeSnippet ?? props.workflow.sourceCode);
  const rawFilePath = () =>
    showingTool() ? (matchedTool()?.path ?? props.workflow.path) : props.workflow.path;
  const activeStartLine = () => (showingTool() ? 1 : props.node.codeSnippet ? props.node.line : 1);
  const activePath = () =>
    showingTool()
      ? rawFilePath()
      : `${props.workflow.path}${props.node.line ? `:${props.node.line}` : ""}`;

  return (
    <div class="grid min-w-0 gap-2.5 overflow-hidden rounded-xl border border-line-accent/60 bg-card p-3.5 shadow-control">
      <div class="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div class="grid min-w-0 flex-1 gap-0.5">
          <span class="truncate font-mono text-[10px] font-semibold text-ink-faint uppercase">
            {props.workflow.name} · {props.node.kind}
          </span>
          <strong class="truncate text-xs font-semibold text-ink">{props.node.label}</strong>
          <Show when={props.node.description}>
            {(d) => <span class="text-xs text-ink-muted">{d()}</span>}
          </Show>
        </div>
        <div class="flex flex-none items-center gap-1.5">
          <Show when={props.onOpenIDE}>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                const startLine = activeStartLine();
                props.onOpenIDE?.({
                  path: rawFilePath(),
                  ...(typeof startLine === "number" ? { line: startLine } : {}),
                });
              }}
            >
              <Icon name="ide" />
              <span>{t("desktop.agentsCodeOpenIde")}</span>
            </Button>
          </Show>
          <Button
            variant="quiet"
            size="xs"
            onClick={() =>
              props.onEditWithAI({
                title: `Update step: ${props.node.label}`,
                prompt: `Update the workflow step "${props.node.label}" in ${activePath()} (workflow "${props.workflow.id}"). Ask me what change I want before editing.`,
              })
            }
          >
            <Icon name="agent" />
            <span>{t("desktop.agentsWorkflowEditStep")}</span>
          </Button>
          <Button variant="icon" size="xs" aria-label="Close step code" onClick={props.onDismiss}>
            <Icon name="close" />
          </Button>
        </div>
      </div>

      <Show when={matchedTool()?.sourceCode}>
        <div class="flex items-center gap-1">
          <button
            type="button"
            data-active={showingTool() ? "true" : "false"}
            class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-0.5 font-mono text-[11px] text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
            onClick={() => setSourceView("tool")}
          >
            Tool · {matchedTool()?.id}.ts
          </button>
          <button
            type="button"
            data-active={!showingTool() ? "true" : "false"}
            class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-0.5 font-mono text-[11px] text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
            onClick={() => setSourceView("step")}
          >
            Workflow step
          </button>
        </div>
      </Show>

      <Show when={activeCode()}>
        {(code) => (
          <CodeSnippetBlock
            code={code()}
            filePath={activePath()}
            startLine={activeStartLine()}
            language="typescript"
          />
        )}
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
          <Button variant="primary" size="sm" onClick={props.onSubmit}>
            <Icon name="agent" />
            <span>{t("desktop.agentsIntegrateSubmit")}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
