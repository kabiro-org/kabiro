import { createSignal, For, Show } from "solid-js";
import type {
  ProjectAgentKnowledgeDoc,
  ProjectAgentSkill,
  ProjectAgentView,
  ProjectMcpOption,
  RepoToolSummary,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input, Textarea } from "../ui/input";
import { ChoiceSelect } from "../ui/select";
import { AgentOrb } from "./agent-orb";
import { formatBytes } from "./format";

export function AgentKnowledgeSection(props: {
  docs: readonly ProjectAgentKnowledgeDoc[];
  canRemove: boolean;
  uploading: boolean;
  onUploadFile: (file: File | undefined) => void;
  onRemoveDoc: (docID: string) => void;
}) {
  let fileInputRef: HTMLInputElement | undefined;

  return (
    <section class="grid gap-2.5 border-t border-line-subtle pt-5">
      <div class="flex items-center justify-between gap-2">
        <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
          {t("desktop.agentsConfigKnowledge")} ({props.docs.length})
        </h2>
        <input
          ref={fileInputRef}
          type="file"
          accept=".md,.markdown,.txt,.pdf,.docx,.csv,.json"
          class="sr-only"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            props.onUploadFile(file);
            if (fileInputRef) fileInputRef.value = "";
          }}
        />
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink disabled:opacity-50 [&_svg]:size-3.5"
          title={t("desktop.agentsKnowledgeHint")}
          disabled={props.uploading}
          onClick={() => fileInputRef?.click()}
        >
          <Icon name="attachment" />
          <span>
            {props.uploading
              ? t("desktop.agentsKnowledgeUploading")
              : t("desktop.agentsKnowledgeUpload")}
          </span>
        </button>
      </div>
      <p class="m-0 text-xs leading-relaxed text-ink-muted">{t("desktop.agentsKnowledgeHint")}</p>

      <Show
        when={props.docs.length > 0}
        fallback={<p class="m-0 text-xs text-ink-faint">{t("desktop.agentsKnowledgeEmpty")}</p>}
      >
        <div class="grid gap-1.5">
          <For each={props.docs}>
            {(doc) => (
              <div class="flex items-center justify-between gap-3 rounded-md border border-line-subtle bg-card px-3 py-2">
                <div class="flex min-w-0 items-center gap-2">
                  <Icon name="file" />
                  <span class="truncate text-xs font-medium text-ink">{doc.name}</span>
                  <span class="font-mono text-[11px] text-ink-faint">{formatBytes(doc.bytes)}</span>
                </div>
                <Show when={props.canRemove}>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                    aria-label={`Remove ${doc.name}`}
                    onClick={() => props.onRemoveDoc(doc.id)}
                  >
                    ×
                  </button>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

export function AgentToolsAndSkillsSection(props: {
  mcps: readonly ProjectMcpOption[];
  otherAgents: readonly ProjectAgentView[];
  repoTools: readonly RepoToolSummary[];
  repoWorkflows: readonly RepoWorkflowSummary[];
  skills: readonly ProjectAgentSkill[];
  mcpIds: readonly string[];
  subAgentIds: readonly string[];
  activeToolIds: readonly string[];
  onToggleMcp: (id: string) => void;
  onToggleSubAgent: (id: string) => void;
  onToggleRepoTool: (toolId: string) => void;
  onAddSkill: (name: string, content: string) => void;
  onRemoveSkill: (id: string) => void;
  onBuildCodeTool: () => void;
  onOpenSection: (section: "tools" | "workflows") => void;
}) {
  const [skillFormOpen, setSkillFormOpen] = createSignal(false);
  const [newSkillName, setNewSkillName] = createSignal("");
  const [newSkillContent, setNewSkillContent] = createSignal("");

  function commitSkill() {
    const title = newSkillName().trim();
    const content = newSkillContent().trim();
    if (!title || !content) return;
    props.onAddSkill(title, content);
    setNewSkillName("");
    setNewSkillContent("");
    setSkillFormOpen(false);
  }

  return (
    <section class="grid gap-4 border-t border-line-subtle pt-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
          {t("desktop.agentsConfigTools")} · {t("desktop.agentsConfigSkills")}
        </h2>
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={() => setSkillFormOpen((v) => !v)}
          >
            <Icon name="plus" />
            <span>{t("desktop.agentsSkillsNewToggle")}</span>
          </button>
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={props.onBuildCodeTool}
          >
            <Icon name="ide" />
            <span>{t("desktop.agentsBuildCodeTool")}</span>
          </button>
        </div>
      </div>

      <Show when={props.mcps.length > 0 || props.otherAgents.length > 0}>
        <div class="flex flex-wrap gap-1.5">
          <For each={props.mcps}>
            {(mcp) => {
              const active = () => props.mcpIds.includes(mcp.id);
              return (
                <button
                  type="button"
                  class={`inline-flex cursor-pointer items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active()
                      ? "border-line-accent bg-accent text-river-deep"
                      : "border-line-subtle bg-card text-ink-muted hover:text-ink"
                  }`}
                  onClick={() => props.onToggleMcp(mcp.id)}
                >
                  <Icon name="link" />
                  <span>{mcp.name}</span>
                </button>
              );
            }}
          </For>
          <For each={props.otherAgents}>
            {(sub) => {
              const active = () => props.subAgentIds.includes(sub.id);
              return (
                <button
                  type="button"
                  class={`inline-flex cursor-pointer items-center gap-1.5 rounded-pill border py-1 pr-2.5 pl-1.5 text-xs font-medium transition-colors ${
                    active()
                      ? "border-line-accent bg-accent text-river-deep"
                      : "border-line-subtle bg-card text-ink-muted hover:text-ink"
                  }`}
                  onClick={() => props.onToggleSubAgent(sub.id)}
                >
                  <AgentOrb seed={sub.slug} size={16} />
                  <span>{sub.name}</span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={props.repoTools.length > 0 || props.repoWorkflows.length > 0}>
        <div class="flex flex-wrap items-center gap-2">
          <For each={props.repoTools}>
            {(tool) => {
              const active = () => props.activeToolIds.includes(tool.id);
              return (
                <div
                  data-active={active() ? "true" : "false"}
                  class="inline-flex items-center overflow-hidden rounded-xl border border-line-subtle bg-card shadow-control transition-all hover:border-line-accent data-[active=true]:border-line-accent data-[active=true]:bg-accent"
                >
                  <button
                    type="button"
                    title={tool.description || tool.path}
                    class="inline-flex cursor-pointer items-center gap-2 border-0 bg-transparent py-1.5 pr-2 pl-1.5 font-mono text-xs text-ink"
                    onClick={() => props.onToggleRepoTool(tool.id)}
                  >
                    <span
                      class={`inline-grid size-6 place-items-center rounded-lg [&_svg]:size-3.5 ${
                        active() ? "bg-window text-river-deep" : "bg-code text-ink-soft"
                      }`}
                    >
                      <Icon name={active() ? "check" : "ide"} />
                    </span>
                    <span class={active() ? "font-semibold text-river-deep" : "text-ink"}>
                      {tool.name}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="cursor-pointer border-0 border-l border-line-subtle bg-transparent px-2 py-1.5 text-[11px] text-ink-faint hover:text-ink"
                    title={tool.path}
                    aria-label={`Inspect ${tool.name}`}
                    onClick={() => props.onOpenSection("tools")}
                  >
                    ↗
                  </button>
                </div>
              );
            }}
          </For>
          <For each={props.repoWorkflows}>
            {(wf) => (
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-line-subtle bg-card py-1.5 pr-3 pl-1.5 text-xs font-medium text-ink shadow-control transition-all hover:border-line-accent hover:text-river-deep"
                onClick={() => props.onOpenSection("workflows")}
              >
                <span class="inline-grid size-6 place-items-center rounded-lg bg-accent text-river-deep [&_svg]:size-3.5">
                  <Icon name="epic" />
                </span>
                <span>{wf.name}</span>
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="grid gap-2">
        <For each={props.skills}>
          {(skill) => (
            <div class="grid gap-1 rounded-md border border-line-subtle bg-card px-3 py-2.5">
              <div class="flex items-center justify-between gap-2">
                <strong class="text-xs font-semibold text-ink">{skill.name}</strong>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                  aria-label={`Remove ${skill.name}`}
                  onClick={() => props.onRemoveSkill(skill.id)}
                >
                  ×
                </button>
              </div>
              <p class="m-0 whitespace-pre-wrap text-xs text-ink-muted">{skill.content}</p>
            </div>
          )}
        </For>

        <Show when={skillFormOpen()}>
          <div class="grid gap-2 rounded-md border border-line-subtle bg-card p-3 shadow-card">
            <div class="flex gap-2">
              <Input
                class="h-8 flex-1 text-xs"
                placeholder={t("desktop.agentsSkillsNamePlaceholder")}
                value={newSkillName()}
                onValueChange={setNewSkillName}
              />
              <Button
                type="button"
                class="primary-button h-8 flex-none px-3 text-xs"
                disabled={!newSkillName().trim() || !newSkillContent().trim()}
                onClick={commitSkill}
              >
                {t("desktop.agentsSkillsAdd")}
              </Button>
            </div>
            <Textarea
              rows={3}
              class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2 text-xs text-ink focus:border-line-accent focus:outline-none"
              placeholder={t("desktop.agentsSkillsContentPlaceholder")}
              value={newSkillContent()}
              onInput={(e) => setNewSkillContent(e.currentTarget.value)}
            />
          </div>
        </Show>
      </div>
    </section>
  );
}

export function AgentModelSettingsSection(props: {
  modelId: string;
  defaultModelId: string | null;
  availableModels: readonly string[];
  temperature: string;
  memoryEnabled: boolean;
  canDelete: boolean;
  deleting: boolean;
  onModelChange: (next: string) => void;
  onTemperatureChange: (next: string) => void;
  onMemoryChange: (enabled: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <section class="grid gap-3 border-t border-line-subtle pt-5 pb-4">
      <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">{t("desktop.agentsFieldModel")}</span>
          <ChoiceSelect
            aria-label={t("desktop.agentsFieldModel")}
            class="w-full text-xs"
            value={props.modelId}
            options={[
              {
                value: "",
                label: props.defaultModelId
                  ? t("desktop.agentsFieldModelDefault", { model: props.defaultModelId })
                  : t("desktop.agentsFieldModelFallback"),
              },
              ...props.availableModels.map((m) => ({ value: m, label: m })),
            ]}
            onChange={props.onModelChange}
          />
        </label>

        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.agentsFieldTemperature")}
          </span>
          <Input
            type="number"
            step="0.1"
            min="0"
            max="2"
            class="h-8.5 text-xs"
            placeholder="0.3"
            value={props.temperature}
            onValueChange={props.onTemperatureChange}
          />
        </label>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
          <Checkbox
            checked={props.memoryEnabled}
            onCheckedChange={(checked) => props.onMemoryChange(Boolean(checked))}
          />
          <span>{t("desktop.agentsFieldMemory")}</span>
        </label>

        <Show when={props.canDelete}>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-2 py-1 text-xs text-ink-faint hover:text-[var(--color-danger)]"
            disabled={props.deleting}
            onClick={props.onDelete}
          >
            {t("desktop.agentsDeleteAgent")}
          </button>
        </Show>
      </div>
    </section>
  );
}
