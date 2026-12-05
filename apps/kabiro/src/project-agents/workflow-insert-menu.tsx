import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { AgentOrb } from "./agent-orb";
import type { GraphEdge } from "./workflow-layout";

export type WorkflowInsertCategory = "actions" | "logic" | "human";

export type WorkflowInsertActionItem = {
  id: string;
  category: WorkflowInsertCategory;
  label: () => string;
  icon: IconName | "orb";
  tile: string;
  instruction: string;
};

export const WORKFLOW_INSERT_ACTIONS: readonly WorkflowInsertActionItem[] = [
  {
    id: "trigger-agent",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddTriggerAgent"),
    icon: "orb",
    tile: "",
    instruction: "an agent step calling mastra.getAgent(...) to generate or classify a response",
  },
  {
    id: "call-function",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddCallFunction"),
    icon: "ide",
    tile: "bg-code text-ink",
    instruction: "a typed createStep function that transforms or validates data",
  },
  {
    id: "use-mcp",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddUseMcp"),
    icon: "link",
    tile: "bg-accent text-river-deep",
    instruction: "a tool step that calls a connected MCP server or external API",
  },
  {
    id: "branch-condition",
    category: "logic",
    label: () => t("desktop.agentsWorkflowAddBranch"),
    icon: "epic",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
    instruction: "a .branch(...) conditional router with explicit predicates for each path",
  },
  {
    id: "parallel-steps",
    category: "logic",
    label: () => t("desktop.agentsWorkflowAddParallel"),
    icon: "epic",
    tile: "bg-accent text-river-deep",
    instruction: "a .parallel([...]) fan-out running two independent steps concurrently",
  },
  {
    id: "human-approval",
    category: "human",
    label: () => t("desktop.agentsWorkflowAddApproval"),
    icon: "check",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
    instruction: "a human-in-the-loop approval gate using suspend() and resumeSchema",
  },
  {
    id: "escalate-team",
    category: "human",
    label: () => t("desktop.agentsWorkflowAddEscalate"),
    icon: "agent",
    tile: "bg-accent-strong text-river-deep",
    instruction: "an escalation handoff step that notifies a team or creates a follow-up ticket",
  },
];

export function WorkflowInsertMenu(props: {
  edge: GraphEdge;
  left: number;
  top: number;
  category: WorkflowInsertCategory;
  onCategoryChange: (next: WorkflowInsertCategory) => void;
  onPickAction: (item: WorkflowInsertActionItem) => void;
}) {
  return (
    <div
      data-insert-popover="true"
      role="dialog"
      aria-label="Add workflow step"
      class="absolute z-30 grid w-[372px] gap-1.5 rounded-2xl border border-line-strong bg-[rgb(var(--surface-rgb))] p-2 shadow-float"
      style={{
        left: `${props.left}px`,
        top: `${props.top}px`,
      }}
    >
      <div class="border-b border-line-subtle px-2 pt-0.5 pb-1.5 font-mono text-[10.5px] text-ink-muted">
        {t("desktop.agentsWorkflowInsertBetween", {
          from: props.edge.from.node.label,
          to: props.edge.to.node.label,
        })}
      </div>
      <div class="grid grid-cols-[132px_minmax(0,1fr)] gap-1.5">
        <div class="grid content-start gap-0.5 border-r border-line-subtle pr-1.5">
          <For
            each={[
              {
                id: "logic" as const,
                label: () => t("desktop.agentsWorkflowAddCategoryLogic"),
                icon: "epic" as const,
              },
              {
                id: "actions" as const,
                label: () => t("desktop.agentsWorkflowAddCategoryActions"),
                icon: "play" as const,
              },
              {
                id: "human" as const,
                label: () => t("desktop.agentsWorkflowAddCategoryHuman"),
                icon: "check" as const,
              },
            ]}
          >
            {(cat) => {
              const active = () => props.category === cat.id;
              return (
                <button
                  type="button"
                  data-active={active() ? "true" : "false"}
                  class="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:font-semibold data-[active=true]:text-river-deep [&_svg]:size-3.5"
                  onClick={() => props.onCategoryChange(cat.id)}
                >
                  <Icon name={cat.icon} />
                  <span class="truncate">{cat.label()}</span>
                </button>
              );
            }}
          </For>
        </div>

        <div class="grid content-start gap-0.5 pl-0.5">
          <For each={WORKFLOW_INSERT_ACTIONS.filter((a) => a.category === props.category)}>
            {(action) => (
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:bg-code"
                onClick={() => props.onPickAction(action)}
              >
                <Show
                  when={action.icon === "orb"}
                  fallback={
                    <span
                      class={`inline-grid size-5.5 flex-none place-items-center rounded-md [&_svg]:size-3 ${action.tile}`}
                    >
                      <Icon name={action.icon as IconName} />
                    </span>
                  }
                >
                  <AgentOrb seed="workflow-new-agent" size={20} />
                </Show>
                <span class="truncate">{action.label()}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
