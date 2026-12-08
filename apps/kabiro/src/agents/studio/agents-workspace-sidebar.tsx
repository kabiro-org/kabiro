import { For, Show } from "solid-js";
import type {
  ProjectAgentView,
  RepoAgentSummary,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";
import { AgentOrb } from "./agent-orb";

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
