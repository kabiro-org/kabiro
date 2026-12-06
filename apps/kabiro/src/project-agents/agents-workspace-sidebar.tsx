import { For, Show } from "solid-js";
import type {
  ProjectAgentView,
  RepoAgentSummary,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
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
        <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:mb-5">
          <div class="flex min-w-0 items-center justify-between gap-2 px-2 max-md:hidden md:mb-1.5">
            <button
              type="button"
              class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase hover:text-ink"
              onClick={() => props.onSelectSection("agents")}
            >
              {t("desktop.agentsNavAgents")}
              <Show
                when={props.unifiedAgents.length > 0}
              >{` (${props.unifiedAgents.length})`}</Show>
            </button>
            <button
              type="button"
              class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint hover:bg-code hover:text-ink"
              title={t("desktop.agentsNewAgent")}
              aria-label={t("desktop.agentsNewAgent")}
              onClick={props.onOpenCreateAgent}
            >
              <Icon name="plus" />
            </button>
          </div>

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
              {(entry) => {
                const active = () =>
                  props.section === "agents" && props.selectedAgentKey === entry.key;
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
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
                );
              }}
            </For>
          </Show>
        </section>

        <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:mb-5">
          <div class="flex min-w-0 items-center justify-between gap-2 px-2 max-md:hidden md:mb-1.5">
            <Show
              when={props.workflows.length > 0}
              fallback={
                <h3 class="m-0 min-w-0 truncate text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase">
                  {t("desktop.agentsNavWorkflows")}
                </h3>
              }
            >
              <button
                type="button"
                class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase hover:text-ink"
                onClick={() => props.onSelectSection("workflows")}
              >
                {t("desktop.agentsNavWorkflows")} ({props.workflows.length})
              </button>
            </Show>
            <button
              type="button"
              class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint hover:bg-code hover:text-ink"
              title={t("desktop.agentsWorkflowsBuildNew")}
              aria-label={t("desktop.agentsWorkflowsBuildNew")}
              onClick={props.onBuildNewWorkflow}
            >
              <Icon name="plus" />
            </button>
          </div>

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
              {(wf) => {
                const active = () =>
                  props.section === "workflows" &&
                  (props.selectedWorkflowId === wf.id ||
                    (!props.selectedWorkflowId && props.workflows[0]?.id === wf.id));
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
                    class={NAV_ITEM_CLASS}
                    onClick={() => props.onSelectWorkflow(wf.id)}
                  >
                    <Icon name="epic" />
                    <span class="min-w-0 flex-1 truncate">{wf.name}</span>
                  </button>
                );
              }}
            </For>
          </Show>
        </section>

        <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:border-t md:border-line-subtle md:pt-4">
          <h3 class="m-0 mb-1.5 px-2 text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase max-md:hidden">
            {t("desktop.agentsNavResources")}
          </h3>
          <button
            type="button"
            aria-current={props.section === "tools" ? "page" : undefined}
            class={`${NAV_ITEM_CLASS} justify-between`}
            onClick={() => props.onSelectSection("tools")}
          >
            <span class="flex min-w-0 flex-1 items-center gap-2">
              <Icon name="ide" />
              <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavToolsAndMcps")}</span>
            </span>
            <Show when={props.toolsAndMcpsCount > 0}>
              <span class="flex-none font-mono text-[11px] tabular-nums text-ink-faint">
                {props.toolsAndMcpsCount}
              </span>
            </Show>
          </button>

          <button
            type="button"
            aria-current={props.section === "activity" ? "page" : undefined}
            class={`${NAV_ITEM_CLASS} justify-between`}
            onClick={() => props.onSelectSection("activity")}
          >
            <span class="flex min-w-0 flex-1 items-center gap-2">
              <Icon name="check" />
              <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavActivity")}</span>
            </span>
            <Show when={props.failedActivityCount > 0}>
              <span class="flex-none font-mono text-[11px] font-semibold tabular-nums text-danger">
                {props.failedActivityCount}
              </span>
            </Show>
          </button>
        </section>
      </nav>
    </aside>
  );
}
