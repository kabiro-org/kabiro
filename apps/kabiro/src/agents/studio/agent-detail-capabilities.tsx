import { diffWords } from "diff";
import { createMemo, createSignal, For, Show } from "solid-js";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRevision,
  type ProjectAgentView,
  slugifyAgentName,
} from "#domain/project/agents";
import { formatTime, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { toggleListItem } from "./agent-detail-helpers";
import type { AgentDraftState, useAgentRepoActions } from "./agent-detail-state";
import { AgentOrb } from "./agent-orb";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import { formatBytes } from "./format";

export function AgentIdentityPromptSection(props: {
  draft: AgentDraftState;
  isPublished: boolean;
  revisions: readonly ProjectAgentRevision[];
}) {
  const draft = () => props.draft;
  const updateField = (set: (v: string) => void) => (value: string) => {
    set(value);
    draft().scheduleAutosave();
  };
  return (
    <>
      <div class="flex items-start gap-3.5">
        <AgentOrb
          seed={slugifyAgentName(draft().name())}
          size={40}
          status={props.isPublished ? "published" : "draft"}
          class="mt-1"
        />
        <div class="grid min-w-0 flex-1 gap-0.5">
          <Input
            type="text"
            class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! font-sans text-2xl font-semibold tracking-tight text-ink shadow-none! focus:bg-card! focus:px-2! focus:outline-none focus:ring-1 focus:ring-line-accent"
            aria-label={t("desktop.agentsFieldName")}
            value={draft().name()}
            onValueChange={updateField(draft().setName)}
          />
          <Input
            type="text"
            class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! text-sm text-ink-muted shadow-none! focus:bg-card! focus:px-2! focus:text-ink focus:outline-none focus:ring-1 focus:ring-line-accent"
            aria-label={t("desktop.agentsFieldDescription")}
            placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
            value={draft().description()}
            onValueChange={updateField(draft().setDescription)}
          />
        </div>
      </div>

      <section class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <label
            for="agent-instructions-input"
            class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
          >
            {t("desktop.agentsFieldInstructions")}
          </label>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-card hover:text-ink"
              onClick={() => void draft().persistNow(true)}
            >
              {t("desktop.agentsSaveMilestone")}
            </button>
            <Show when={props.revisions.length > 0}>
              <button
                type="button"
                class="cursor-pointer rounded-sm border border-line-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-ink-soft hover:border-line-accent hover:text-ink"
                onClick={() => draft().setHistoryOpen((v) => !v)}
              >
                v{props.revisions.at(-1)?.version ?? 1} · {t("desktop.agentsRevisionsHeading")}
              </button>
            </Show>
          </div>
        </div>

        <Textarea
          id="agent-instructions-input"
          rows={11}
          class="min-h-[240px] w-full resize-y rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none"
          placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
          value={draft().instructions()}
          onValueChange={updateField(draft().setInstructions)}
        />

        <Show when={draft().historyOpen() && props.revisions.length > 0}>
          <div class="grid gap-1 border-y border-line-subtle py-2.5">
            <div class="flex items-center justify-between pb-1">
              <span class="text-xs font-semibold text-ink">
                {t("desktop.agentsRevisionsHeading")}
              </span>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                aria-label="Close prompt history"
                onClick={() => draft().setHistoryOpen(false)}
              >
                ×
              </button>
            </div>
            <div class="divide-y divide-line-subtle">
              <For each={props.revisions.slice().reverse().slice(0, 6)}>
                {(rev) => {
                  const diffMeta = createMemo(() => {
                    if (rev.instructions !== draft().instructions()) {
                      return {
                        label: t("desktop.agentsRevisionsDiffVsDraft", { version: rev.version }),
                        parts: diffWords(rev.instructions, draft().instructions()),
                      };
                    }
                    const idx = props.revisions.findIndex((r) => r.version === rev.version);
                    const prior = idx > 0 ? props.revisions[idx - 1] : undefined;
                    return prior && prior.instructions !== rev.instructions
                      ? {
                          label: t("desktop.agentsRevisionsDiffVsPrev", {
                            from: prior.version,
                            to: rev.version,
                          }),
                          parts: diffWords(prior.instructions, rev.instructions),
                        }
                      : null;
                  });
                  const isShowingDiff = () => draft().diffVersion() === rev.version;

                  return (
                    <div class="grid gap-1.5 py-2 text-xs">
                      <div class="flex items-center justify-between gap-2">
                        <span class="font-mono text-[11px] font-semibold text-ink">
                          v{rev.version} · {formatTime(rev.savedAt)}
                          <Show when={rev.evalTotal && rev.evalTotal > 0}>
                            <span class="ml-1.5 font-normal text-ink-muted">
                              ({rev.evalPassed ?? 0}/{rev.evalTotal})
                            </span>
                          </Show>
                        </span>
                        <div class="flex items-center gap-2">
                          <Show when={Boolean(diffMeta())}>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink"
                              onClick={() =>
                                draft().setDiffVersion(isShowingDiff() ? null : rev.version)
                              }
                            >
                              {isShowingDiff()
                                ? t("desktop.agentsRevisionsDiffHide")
                                : t("desktop.agentsRevisionsDiffShow")}
                            </button>
                          </Show>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
                            onClick={() => {
                              draft().setInstructions(rev.instructions);
                              if (rev.modelId !== undefined) draft().setModelId(rev.modelId ?? "");
                              void draft().persistNow(false, {
                                instructions: rev.instructions,
                                ...(rev.modelId !== undefined
                                  ? { modelId: rev.modelId ?? null }
                                  : {}),
                              });
                            }}
                          >
                            {t("desktop.agentsRevisionsRestore")}
                          </button>
                        </div>
                      </div>
                      <Show when={isShowingDiff() && diffMeta()}>
                        {(meta) => (
                          <div class="grid gap-1 pt-0.5">
                            <span class="font-mono text-[10.5px] text-ink-faint">
                              {meta().label}
                            </span>
                            <div class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-2.5 py-2 font-sans text-xs leading-relaxed text-ink-soft">
                              <For each={meta().parts}>
                                {(part) => (
                                  <Show
                                    when={part.added || part.removed}
                                    fallback={<span>{part.value}</span>}
                                  >
                                    <span
                                      data-diff-kind={part.added ? "add" : "del"}
                                      class="rounded-[2px] px-0.5 data-[diff-kind=add]:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] data-[diff-kind=add]:text-ink data-[diff-kind=del]:bg-[color-mix(in_srgb,var(--color-danger)_16%,transparent)] data-[diff-kind=del]:text-ink-muted data-[diff-kind=del]:line-through"
                                    >
                                      {part.value}
                                    </span>
                                  </Show>
                                )}
                              </For>
                            </div>
                          </div>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </section>
    </>
  );
}

const SECTION_ACTION_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink disabled:opacity-50 [&_svg]:size-3.5";
const PILL_TOGGLE_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors border-line-subtle bg-card text-ink-muted hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep";

export function AgentKnowledgeSection(props: {
  docs: readonly ProjectAgentKnowledgeDoc[];
  canRemove: boolean;
  repoActions: ReturnType<typeof useAgentRepoActions>;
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
            void props.repoActions.handleFileUpload(e.currentTarget.files?.[0]);
            if (fileInputRef) fileInputRef.value = "";
          }}
        />
        <button
          type="button"
          class={SECTION_ACTION_BTN}
          title={t("desktop.agentsKnowledgeHint")}
          disabled={props.repoActions.uploading()}
          onClick={() => fileInputRef?.click()}
        >
          <Icon name="attachment" />
          <span>
            {props.repoActions.uploading()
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
                    onClick={() => void props.repoActions.removeKnowledge(doc.id)}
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
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  otherAgents: readonly ProjectAgentView[];
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const [skillFormOpen, setSkillFormOpen] = createSignal(false);
  const [newSkillName, setNewSkillName] = createSignal("");
  const [newSkillContent, setNewSkillContent] = createSignal("");

  function commitSkill() {
    const title = newSkillName().trim();
    const content = newSkillContent().trim();
    if (!title || !content) return;
    const next = [...draft().skills(), { id: crypto.randomUUID(), name: title, content }];
    draft().setSkills(next);
    void draft().persistNow(false, { skills: next });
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
            class={SECTION_ACTION_BTN}
            onClick={() => setSkillFormOpen((v) => !v)}
          >
            <Icon name="plus" />
            <span>{t("desktop.agentsSkillsNewToggle")}</span>
          </button>
          <button type="button" class={SECTION_ACTION_BTN} onClick={() => dp().onBuildCodeTool()}>
            <Icon name="ide" />
            <span>{t("desktop.agentsBuildCodeTool")}</span>
          </button>
        </div>
      </div>

      <Show when={dp().mcps.length > 0 || props.otherAgents.length > 0}>
        <div class="flex flex-wrap gap-1.5">
          <For each={dp().mcps}>
            {(mcp) => (
              <button
                type="button"
                data-active={draft().mcpIds().includes(mcp.id) ? "true" : "false"}
                class={PILL_TOGGLE_BTN}
                onClick={() => {
                  const next = toggleListItem(draft().mcpIds(), mcp.id);
                  draft().setMcpIds(next);
                  void draft().persistNow(false, { mcpConnectionIds: next });
                }}
              >
                <Icon name="link" />
                <span>{mcp.name}</span>
              </button>
            )}
          </For>
          <For each={props.otherAgents}>
            {(sub) => (
              <button
                type="button"
                data-active={draft().subAgentIds().includes(sub.id) ? "true" : "false"}
                class={`${PILL_TOGGLE_BTN} pl-1.5`}
                onClick={() => {
                  const next = toggleListItem(draft().subAgentIds(), sub.id);
                  draft().setSubAgentIds(next);
                  void draft().persistNow(false, { subAgentIds: next });
                }}
              >
                <AgentOrb seed={sub.slug} size={16} />
                <span>{sub.name}</span>
              </button>
            )}
          </For>
        </div>
      </Show>

      <Show when={dp().repoTools.length > 0 || dp().repoWorkflows.length > 0}>
        <div class="flex flex-wrap items-center gap-2">
          <For each={dp().repoTools}>
            {(tool) => {
              const active = () => draft().capabilities().tools.includes(tool.id);
              return (
                <div
                  data-active={active() ? "true" : "false"}
                  class="inline-flex items-center overflow-hidden rounded-xl border border-line-subtle bg-card shadow-control transition-all hover:border-line-accent data-[active=true]:border-line-accent data-[active=true]:bg-accent"
                >
                  <button
                    type="button"
                    title={tool.description || tool.path}
                    class="inline-flex cursor-pointer items-center gap-2 border-0 bg-transparent py-1.5 pr-2 pl-1.5 font-mono text-xs text-ink"
                    onClick={() => {
                      const cur = draft().capabilities();
                      const nextCaps = normalizeProjectAgentCapabilities({
                        ...cur,
                        tools: toggleListItem(cur.tools, tool.id),
                      });
                      draft().setCapabilities(nextCaps);
                      void draft().persistNow(false, { capabilities: nextCaps });
                    }}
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
                    onClick={() => dp().onOpenSection("tools")}
                  >
                    ↗
                  </button>
                </div>
              );
            }}
          </For>
          <For each={dp().repoWorkflows}>
            {(wf) => (
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-line-subtle bg-card py-1.5 pr-3 pl-1.5 text-xs font-medium text-ink shadow-control transition-all hover:border-line-accent hover:text-river-deep"
                onClick={() => dp().onOpenSection("workflows")}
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
        <For each={draft().skills()}>
          {(skill) => (
            <div class="grid gap-1 rounded-md border border-line-subtle bg-card px-3 py-2.5">
              <div class="flex items-center justify-between gap-2">
                <strong class="text-xs font-semibold text-ink">{skill.name}</strong>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                  aria-label={`Remove ${skill.name}`}
                  onClick={() => {
                    const next = draft()
                      .skills()
                      .filter((s) => s.id !== skill.id);
                    draft().setSkills(next);
                    void draft().persistNow(false, { skills: next });
                  }}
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
              onValueChange={setNewSkillContent}
            />
          </div>
        </Show>
      </div>
    </section>
  );
}

export function AgentModelSettingsSection(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  repoActions: ReturnType<typeof useAgentRepoActions>;
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  return (
    <section class="grid gap-3 border-t border-line-subtle pt-5 pb-4">
      <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
        <label class="grid gap-1">
          <span class="text-xs font-medium text-ink-muted">{t("desktop.agentsFieldModel")}</span>
          <ChoiceSelect
            aria-label={t("desktop.agentsFieldModel")}
            class="w-full text-xs"
            value={draft().modelId()}
            options={[
              {
                value: "",
                label: dp().defaultModelId
                  ? t("desktop.agentsFieldModelDefault", { model: dp().defaultModelId ?? "" })
                  : t("desktop.agentsFieldModelFallback"),
              },
              ...dp().availableModels.map((m) => ({ value: m, label: m })),
            ]}
            onChange={(next) => {
              draft().setModelId(next);
              void draft().persistNow(false, { modelId: next.trim() || null });
            }}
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
            value={draft().temperature()}
            onValueChange={(value) => {
              draft().setTemperature(value);
              draft().scheduleAutosave();
            }}
          />
        </label>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
          <Checkbox
            checked={draft().memoryEnabled()}
            onCheckedChange={(checked) => {
              const next = Boolean(checked);
              draft().setMemoryEnabled(next);
              void draft().persistNow(false, { memoryEnabled: next });
            }}
          />
          <span>{t("desktop.agentsFieldMemory")}</span>
        </label>

        <Show when={Boolean(dp().agent)}>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-2 py-1 text-xs text-ink-faint hover:text-[var(--color-danger)]"
            disabled={props.repoActions.deleting()}
            onClick={() => void props.repoActions.handleDelete()}
          >
            {t("desktop.agentsDeleteAgent")}
          </button>
        </Show>
      </div>
    </section>
  );
}
