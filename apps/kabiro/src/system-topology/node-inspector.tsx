import { For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import type { SystemTopologyNode } from "#domain/project/system-topology";
import { InfraBrandIcon } from "../deploy-targets/provider-icon";
import { formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
import { AgentOrb } from "../project-agents/agent-orb";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";
import {
  detectInfraBrand,
  formatMs,
  healthDotClass,
  healthLabel,
  kindIcon,
  kindLabel,
} from "./topology-node-card";

export function NodeInspectorDrawer(props: {
  projectName: string;
  node: SystemTopologyNode;
  liveUrl?: string | undefined;
  onClose: () => void;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenReleases?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onOpenStudioOrchestrator?: ((handoff: StudioOrchestratorHandoff) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
}) {
  function focusForNode(): StudioFocus {
    const n = props.node;
    const kind: StudioFocus["kind"] =
      n.kind === "datastore"
        ? "datastore"
        : n.kind === "release"
          ? "release"
          : n.kind === "agent"
            ? "agent"
            : n.kind === "workflow"
              ? "workflow"
              : "service";
    return {
      studio: "system",
      kind,
      id: n.id,
      label: n.label,
      ...(n.version ? { subtitle: n.version } : n.environment ? { subtitle: n.environment } : {}),
      meta: {
        health: n.health,
        source: n.source,
        ...(n.repoPath ? { repoPath: n.repoPath } : {}),
      },
    };
  }

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-card/85 lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <Show
            when={props.node.kind === "agent"}
            fallback={
              <Show
                when={detectInfraBrand(props.node.id, props.node.label)}
                fallback={
                  <span class="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4">
                    <Icon name={kindIcon(props.node.kind)} />
                  </span>
                }
              >
                {(b) => <InfraBrandIcon brand={b()} size={22} />}
              </Show>
            }
          >
            <AgentOrb seed={props.node.label.toLowerCase()} size={26} />
          </Show>
          <div class="grid min-w-0">
            <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
              {props.node.label}
            </h2>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
              <Show
                when={props.node.source === "workspace"}
                fallback={
                  <>
                    <span class={`size-1.5 rounded-full ${healthDotClass(props.node.health)}`} />
                    <span>{healthLabel(props.node.health)}</span>
                  </>
                }
              >
                <span>Workspace</span>
              </Show>
              <span>·</span>
              <span>{kindLabel(props.node.kind)}</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent px-1 text-sm text-ink-muted hover:text-ink"
          aria-label="Close inspector"
          onClick={() => props.onClose()}
        >
          ×
        </button>
      </div>

      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
        <div class="grid gap-4">
          <Show when={props.node.kind === "service" && props.liveUrl}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                class="flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-window px-3 py-2 font-mono text-[11px] font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <span class="size-1.5 flex-none rounded-full bg-[var(--color-success)]" />
                  <span class="truncate">{url().replace(/^https?:\/\//, "")}</span>
                </span>
                <span class="flex-none">{t("desktop.deployTargetsVisitLive")} ↗</span>
              </a>
            )}
          </Show>
          <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
            <div>
              <dt class="text-[11px] text-ink-faint">{t("desktop.systemFieldVersion")}</dt>
              <dd class="m-0 mt-0.5 font-mono font-medium text-ink">{props.node.version || "—"}</dd>
            </div>
            <div>
              <dt class="text-[11px] text-ink-faint">{t("desktop.systemFieldEnv")}</dt>
              <dd class="m-0 mt-0.5 font-mono font-medium text-ink">
                {props.node.environment || "—"}
              </dd>
            </div>
            <div>
              <dt class="text-[11px] text-ink-faint">{t("desktop.systemFieldLatency")}</dt>
              <dd class="m-0 mt-0.5 font-mono font-medium tabular-nums text-ink">
                {props.node.metrics.avgDurationMs !== null
                  ? formatMs(props.node.metrics.avgDurationMs ?? 0)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt class="text-[11px] text-ink-faint">{t("desktop.systemFieldRuns")}</dt>
              <dd class="m-0 mt-0.5 font-mono font-medium tabular-nums text-ink">
                {props.node.metrics.runs > 0
                  ? `${props.node.metrics.runs} (${props.node.metrics.errors} err)`
                  : "—"}
              </dd>
            </div>
          </dl>

          <Show when={props.node.repoPath}>
            {(path) => (
              <div class="grid gap-1 border-b border-line-subtle pb-4">
                <span class="text-[11px] text-ink-faint">{t("desktop.systemFieldSource")}</span>
                <code class="truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                  {path()}
                </code>
              </div>
            )}
          </Show>

          <Show when={props.node.recentIncidents.length > 0}>
            <div class="grid gap-2 border-b border-line-subtle pb-4">
              <span class="text-[11px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                {t("desktop.systemRecentIncidents")}
              </span>
              <div class="divide-y divide-line-subtle">
                <For each={props.node.recentIncidents}>
                  {(inc) => (
                    <div class="grid gap-1 py-2 text-xs">
                      <div class="flex items-start justify-between gap-2">
                        <span class="font-medium text-ink">{inc.title}</span>
                        <span class="font-mono text-[10px] text-ink-faint">
                          {formatTime(inc.createdAt)}
                        </span>
                      </div>
                      <Show when={inc.route || inc.version}>
                        <span class="font-mono text-[10.5px] text-ink-muted">
                          {[inc.version, inc.route].filter(Boolean).join(" · ")}
                        </span>
                      </Show>
                      <Show when={inc.ticketId && props.onOpenTicket}>
                        <button
                          type="button"
                          class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                          onClick={() => inc.ticketId && props.onOpenTicket?.(inc.ticketId)}
                        >
                          {t("desktop.systemOpenTicket")} →
                        </button>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div class="flex items-center gap-1">
              <Show
                when={
                  (props.node.kind === "agent" || props.node.kind === "workflow") &&
                  props.onOpenAgents
                }
              >
                <button
                  type="button"
                  class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                  onClick={() =>
                    props.onOpenAgents?.(
                      props.node.kind === "workflow"
                        ? {
                            kind: "workflow",
                            id: props.node.workflowId || props.node.id.replace(/^workflow:/, ""),
                          }
                        : {
                            kind: "agent",
                            id: props.node.agentId || props.node.id.replace(/^agent:/, ""),
                          },
                    )
                  }
                >
                  <Icon name="agents" />
                  <span>{t("desktop.systemOpenAgentsStudio")}</span>
                </button>
              </Show>
              <Show when={props.node.kind === "release" && props.onOpenReleases}>
                <button
                  type="button"
                  class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                  onClick={() => props.onOpenReleases?.()}
                >
                  <Icon name="release" />
                  <span>{t("desktop.systemOpenReleases")}</span>
                </button>
              </Show>
            </div>
            <button
              type="button"
              class="quiet-button h-7.5 px-2.5 text-xs font-medium"
              onClick={() => {
                if (props.onOpenStudioOrchestrator) {
                  props.onOpenStudioOrchestrator({
                    focus: focusForNode(),
                    autoSend: false,
                  });
                  return;
                }
                props.onBuildWithOrchestrator({
                  title: `${t("desktop.systemInspectAiTitle")}: ${props.node.label}`,
                  prompt: `Inspect ${props.node.label} in ${props.projectName}.`,
                });
              }}
            >
              <Icon name="agent" />
              <span>{t("desktop.systemInspectWithAi")}</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
