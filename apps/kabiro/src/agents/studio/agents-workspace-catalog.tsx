import { createSignal, For, Show } from "solid-js";
import type {
  ProjectAgentView,
  RepoAgentSummary,
  RepoWorkflowSummary,
} from "#domain/project-agents";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { AgentOrb } from "./agent-orb";

const STARTER_PRESETS: ReadonlyArray<
  [string, Parameters<typeof t>[0], Parameters<typeof t>[0], Parameters<typeof t>[0]]
> = [
  [
    "customer-support-agent",
    "desktop.agentsStarterSupportName",
    "desktop.agentsStarterSupportDesc",
    "desktop.agentsStarterSupportInstructions",
  ],
  [
    "document-reviewer-jade",
    "desktop.agentsStarterDocsName",
    "desktop.agentsStarterDocsDesc",
    "desktop.agentsStarterDocsInstructions",
  ],
  [
    "daily-briefing-iris",
    "desktop.agentsStarterBriefingName",
    "desktop.agentsStarterBriefingDesc",
    "desktop.agentsStarterBriefingInstructions",
  ],
];

export function AgentsCatalogHome(props: {
  entries: readonly UnifiedAgentEntry[];
  loading: boolean;
  creating: boolean;
  onRefresh: () => void;
  onOpenCreate: () => void;
  onSelectAgent: (key: string) => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
}) {
  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-7 pt-6 pb-8">
      <div class="mx-auto w-full max-w-[52rem]">
        <Show when={props.entries.length > 0}>
          <header class="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle pb-3">
            <div class="min-w-0">
              <h1 class="m-0 font-sans text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.agentsNavAgents")}
              </h1>
              <p class="m-0 mt-1 text-xs text-ink-muted">{t("desktop.agentsSpaceSubtitle")}</p>
            </div>
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="inline-grid size-8 cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-ink-muted hover:bg-code hover:text-ink disabled:opacity-50"
                title={t("desktop.agentsRefresh")}
                aria-label={t("desktop.agentsRefresh")}
                disabled={props.loading}
                onClick={props.onRefresh}
              >
                <Icon name="refresh" />
              </button>
              <Button
                type="button"
                class="primary-button h-8 px-3.5 text-xs"
                onClick={props.onOpenCreate}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsNewAgent")}</span>
              </Button>
            </div>
          </header>
        </Show>

        <Show
          when={props.entries.length > 0}
          fallback={
            <div class="mx-auto flex max-w-2xl flex-col items-center gap-6 py-10 text-center">
              <div class="grid gap-2">
                <h2 class="m-0 font-display text-3xl font-normal leading-tight text-ink">
                  {t("desktop.agentsEmptyTitle")}
                </h2>
                <p class="m-0 mx-auto max-w-xl text-sm leading-relaxed text-ink-muted">
                  {t("desktop.agentsEmptyDescription")}
                </p>
              </div>

              <Button
                type="button"
                class="primary-button h-10 px-5 text-sm"
                onClick={props.onOpenCreate}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsNewAgent")}</span>
              </Button>

              <div class="grid w-full divide-y divide-line-subtle border-y border-line-subtle text-left">
                <For each={STARTER_PRESETS}>
                  {([seed, nameKey, descKey, instrKey]) => (
                    <button
                      type="button"
                      disabled={props.creating}
                      class="flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                      onClick={() =>
                        props.onCreatePreset({
                          name: t(nameKey),
                          description: t(descKey),
                          instructions: t(instrKey),
                        })
                      }
                    >
                      <div class="flex min-w-0 items-center gap-3">
                        <AgentOrb seed={seed} size={28} />
                        <div class="grid min-w-0 gap-0.5">
                          <strong class="text-sm font-semibold text-ink">{t(nameKey)}</strong>
                          <span class="text-xs leading-relaxed text-ink-muted">{t(descKey)}</span>
                        </div>
                      </div>
                      <span class="flex-none text-xs text-ink-faint">→</span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          }
        >
          <div class="divide-y divide-line-subtle border-b border-line-subtle">
            <For each={props.entries}>
              {(entry) => (
                <button
                  type="button"
                  class="group flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                  onClick={() => props.onSelectAgent(entry.key)}
                >
                  <div class="flex min-w-0 flex-1 items-center gap-3">
                    <AgentOrb
                      seed={entry.slug}
                      size={32}
                      status={entry.published ? "published" : "draft"}
                    />
                    <div class="grid min-w-0 flex-1 gap-0.5">
                      <div class="flex flex-wrap items-center gap-2">
                        <h3 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                          {entry.name}
                        </h3>
                        <span class="text-xs text-ink-faint">
                          {entry.published
                            ? t("desktop.agentsStatusPublished")
                            : t("desktop.agentsStatusDraft")}
                        </span>
                        <Show when={entry.mastraRoot && entry.mastraRoot !== "src/mastra"}>
                          <span class="truncate font-mono text-[11px] text-ink-faint">
                            · {entry.mastraRoot}
                          </span>
                        </Show>
                      </div>
                      <p class="m-0 line-clamp-1 text-xs text-ink-muted">
                        {entry.description ||
                          entry.agent?.instructions.slice(0, 120) ||
                          entry.repoAgent?.instructionsPreview.slice(0, 120)}
                      </p>
                    </div>
                  </div>
                  <div class="flex flex-none items-center gap-2.5 text-xs text-ink-faint">
                    <Show when={entry.model}>
                      {(m) => <span class="font-mono text-[11px]">{m()}</span>}
                    </Show>
                    <Show when={entry.knowledgeCount > 0}>
                      <span>
                        ·{" "}
                        {formatPlural(entry.knowledgeCount, {
                          one: "desktop.agentsMetaDocsOne",
                          other: "desktop.agentsMetaDocsOther",
                        })}
                      </span>
                    </Show>
                    <Show when={entry.evalCount > 0}>
                      <span>
                        ·{" "}
                        {formatPlural(entry.evalCount, {
                          one: "desktop.agentsMetaTestsOne",
                          other: "desktop.agentsMetaTestsOther",
                        })}
                      </span>
                    </Show>
                    <span class="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink">
                      →
                    </span>
                  </div>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

export function CreateAgentDialog(props: {
  open: boolean;
  creating: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: {
    name: string;
    description: string;
    instructions: string;
  }) => Promise<boolean>;
}) {
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [instructions, setInstructions] = createSignal("");

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const created = await props.onSubmit({
      name: name(),
      description: description(),
      instructions: instructions(),
    });
    if (created) {
      setName("");
      setDescription("");
      setInstructions("");
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-lg">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsCreateDialogTitle")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>
        <form class="mt-4 grid gap-3" onSubmit={(e) => void handleSubmit(e)}>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateNameLabel")}
            </span>
            <Input
              required
              placeholder={t("desktop.agentsCreateNamePlaceholder")}
              value={name()}
              onValueChange={setName}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateDescriptionLabel")}
            </span>
            <Input
              placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
              value={description()}
              onValueChange={setDescription}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateInstructionsLabel")}
            </span>
            <Textarea
              rows={5}
              class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
              placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
              value={instructions()}
              onValueChange={setInstructions}
            />
          </label>
          <div class="flex justify-end gap-2 pt-2">
            <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
            <Button
              type="submit"
              class="primary-button h-8 px-4 text-xs"
              disabled={props.creating || !name().trim()}
            >
              {props.creating ? t("desktop.agentsCreating") : t("desktop.agentsCreateSubmit")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type StudioSection = "agents" | "workflows" | "tools" | "activity";

export type UnifiedAgentEntry = {
  key: string;
  slug: string;
  name: string;
  description: string;
  model: string | null;
  mastraRoot?: string | undefined;
  published: boolean;
  knowledgeCount: number;
  evalCount: number;
  agent?: ProjectAgentView | undefined;
  repoAgent?: RepoAgentSummary | undefined;
};

const NAV_ITEM_CLASS =
  "flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink";

function SidebarResourceItem(props: {
  active: boolean;
  icon: IconName;
  label: string;
  count: number;
  countClass?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={props.active ? "page" : undefined}
      class={`${NAV_ITEM_CLASS} justify-between`}
      onClick={props.onClick}
    >
      <span class="flex min-w-0 flex-1 items-center gap-2">
        <Icon name={props.icon} />
        <span class="min-w-0 flex-1 truncate">{props.label}</span>
      </span>
      <Show when={props.count > 0}>
        <span
          class={`flex-none font-mono text-[11px] tabular-nums ${props.countClass ?? "text-ink-faint"}`}
        >
          {props.count}
        </span>
      </Show>
    </button>
  );
}

const SECTION_CLASS =
  "grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1";

function SidebarSectionHeader(props: {
  title: string;
  count: number;
  clickable?: boolean;
  onSelect: () => void;
  addTitle: string;
  onAdd: () => void;
}) {
  return (
    <div class="flex min-w-0 items-center justify-between gap-2 px-2 max-md:hidden md:mb-1.5">
      <Show
        when={props.clickable !== false}
        fallback={
          <h3 class="m-0 min-w-0 truncate text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase">
            {props.title}
          </h3>
        }
      >
        <button
          type="button"
          class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase hover:text-ink"
          onClick={props.onSelect}
        >
          {props.title}
          <Show when={props.count > 0}>{` (${props.count})`}</Show>
        </button>
      </Show>
      <button
        type="button"
        class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint hover:bg-code hover:text-ink"
        title={props.addTitle}
        aria-label={props.addTitle}
        onClick={props.onAdd}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}

export function AgentsWorkspaceSidebar(props: {
  section: StudioSection;
  unifiedAgents: readonly UnifiedAgentEntry[];
  workflows: readonly RepoWorkflowSummary[];
  selectedAgentKey: string | null;
  selectedWorkflowId: string | undefined;
  toolsAndMcpsCount: number;
  failedActivityCount: number;
  onSelectSection: (section: StudioSection) => void;
  onSelectAgent: (key: string) => void;
  onSelectWorkflow: (id: string) => void;
  onOpenCreateAgent: () => void;
  onBuildNewWorkflow: () => void;
}) {
  return (
    <aside class="flex min-h-0 min-w-0 flex-col overflow-hidden border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] md:border-r md:border-b-0">
      <nav
        class="flex min-h-0 min-w-0 flex-1 flex-row flex-wrap items-center gap-x-4 gap-y-2 overflow-x-hidden overflow-y-auto px-3 py-2.5 md:flex-col md:flex-nowrap md:items-stretch md:gap-0 md:py-4 [&_svg]:size-4 [&_svg]:shrink-0"
        aria-label="Agents Studio"
      >
        <section class={`${SECTION_CLASS} md:mb-5`}>
          <SidebarSectionHeader
            title={t("desktop.agentsNavAgents")}
            count={props.unifiedAgents.length}
            onSelect={() => props.onSelectSection("agents")}
            addTitle={t("desktop.agentsNewAgent")}
            onAdd={props.onOpenCreateAgent}
          />

          <Show
            when={props.unifiedAgents.length > 0}
            fallback={
              <button
                type="button"
                aria-current={props.section === "agents" ? "page" : undefined}
                class={NAV_ITEM_CLASS}
                onClick={() => props.onSelectSection("agents")}
              >
                <Icon name="agent" />
                <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNewAgent")}</span>
              </button>
            }
          >
            <For each={props.unifiedAgents}>
              {(entry) => (
                <button
                  type="button"
                  aria-current={
                    props.section === "agents" && props.selectedAgentKey === entry.key
                      ? "page"
                      : undefined
                  }
                  class={`${NAV_ITEM_CLASS} justify-between`}
                  onClick={() => props.onSelectAgent(entry.key)}
                >
                  <span class="flex min-w-0 flex-1 items-center gap-2">
                    <AgentOrb seed={entry.slug} size={18} />
                    <span class="min-w-0 flex-1 truncate">{entry.name}</span>
                  </span>
                  <span
                    class={`size-1.5 flex-none rounded-full ${
                      entry.published ? "bg-[var(--color-success)]" : "bg-ink-faint"
                    }`}
                    title={
                      entry.published
                        ? t("desktop.agentsStatusPublished")
                        : t("desktop.agentsStatusDraft")
                    }
                  />
                </button>
              )}
            </For>
          </Show>
        </section>

        <section class={`${SECTION_CLASS} md:mb-5`}>
          <SidebarSectionHeader
            title={t("desktop.agentsNavWorkflows")}
            count={props.workflows.length}
            clickable={props.workflows.length > 0}
            onSelect={() => props.onSelectSection("workflows")}
            addTitle={t("desktop.agentsWorkflowsBuildNew")}
            onAdd={props.onBuildNewWorkflow}
          />

          <Show
            when={props.workflows.length > 0}
            fallback={
              <button
                type="button"
                aria-current={props.section === "workflows" ? "page" : undefined}
                class={NAV_ITEM_CLASS}
                onClick={() => props.onSelectSection("workflows")}
              >
                <Icon name="epic" />
                <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavWorkflows")}</span>
              </button>
            }
          >
            <For each={props.workflows}>
              {(wf) => (
                <button
                  type="button"
                  aria-current={
                    props.section === "workflows" &&
                    (props.selectedWorkflowId === wf.id ||
                      (!props.selectedWorkflowId && props.workflows[0]?.id === wf.id))
                      ? "page"
                      : undefined
                  }
                  class={NAV_ITEM_CLASS}
                  onClick={() => props.onSelectWorkflow(wf.id)}
                >
                  <Icon name="epic" />
                  <span class="min-w-0 flex-1 truncate">{wf.name}</span>
                </button>
              )}
            </For>
          </Show>
        </section>

        <section class={`${SECTION_CLASS} md:border-t md:border-line-subtle md:pt-4`}>
          <h3 class="m-0 mb-1.5 px-2 text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase max-md:hidden">
            {t("desktop.agentsNavResources")}
          </h3>
          <SidebarResourceItem
            active={props.section === "tools"}
            icon="ide"
            label={t("desktop.agentsNavToolsAndMcps")}
            count={props.toolsAndMcpsCount}
            onClick={() => props.onSelectSection("tools")}
          />
          <SidebarResourceItem
            active={props.section === "activity"}
            icon="check"
            label={t("desktop.agentsNavActivity")}
            count={props.failedActivityCount}
            countClass="font-semibold text-danger"
            onClick={() => props.onSelectSection("activity")}
          />
        </section>
      </nav>
    </aside>
  );
}
