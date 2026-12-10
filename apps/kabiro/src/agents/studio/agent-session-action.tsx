import { createMemo, createSignal, For, Show } from "solid-js";
import {
  buildMastraWiringPrompt,
  evaluateMastraIntegrationStatus,
  MASTRA_CHANNEL_CATALOG,
  type ProjectAgentCapabilities,
  requiredPackagesForVoice,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import type { PersonalCodingView } from "../../coding/workspace/contracts";
import {
  getPersonalCodingView,
  shipPersonalCoding,
} from "../../platform/server-functions/personal-coding";
import { serverCall } from "../../platform/server-functions/result";
import { errorText } from "./agent-detail-helpers";

type PendingWiringItem = {
  label: string;
  packages: readonly string[];
  prompt: string;
};

export interface AgentSessionActionProps {
  projectID: string;
  space?: "agents" | "system" | undefined;
  personalWorkspaceID?: string | undefined;
  agentName: string;
  agentSlug: string;
  mastraRoot: string;
  hasMastraInRepo: boolean;
  canPublishToRepo: boolean;
  publishing: boolean;
  capabilities: ProjectAgentCapabilities;
  installedMastraPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  evalSummary?: { passed: number; total: number } | undefined;
  onPublishFastPath: () => Promise<void>;
  onOpenIntegrate: () => void;
  onBuildInSession?: ((input: { title: string; prompt: string }) => void) | undefined;
  onRequestDevSync?: ((input: { title: string; description: string }) => void) | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
}

export function AgentSessionAction(props: AgentSessionActionProps) {
  const space = () => props.space ?? "agents";
  const [popoverOpen, setPopoverOpen] = createSignal(false);
  const [shipping, setShipping] = createSignal(false);
  const [shipError, setShipError] = createSignal("");
  const [shipped, setShipped] = createSignal<{ ticketId: string; branch: string } | null>(null);

  const codingQuery = createLiveQuery<PersonalCodingView>({
    scope: () => props.personalWorkspaceID || undefined,
    readSource: (workspaceID) => ({
      projectId: props.projectID,
      scope: "personal-coding",
      resourceId: workspaceID,
    }),
    staleCacheKey: (workspaceID) => `studio-session:${space()}:${workspaceID}`,
    fetch: (workspaceID, signal) =>
      serverCall(
        getPersonalCodingView({
          data: [workspaceID, { space: space() }],
          ...(signal ? { signal } : {}),
        }),
      ),
    fallbackError: "",
    formatError: errorText,
  });

  const isWorking = () => codingQuery.data()?.state === "working";
  const hasCodingError = () => Boolean(codingQuery.error());
  const dirtyFiles = () => codingQuery.data()?.dirtyFiles ?? [];

  const pendingWiring = createMemo<PendingWiringItem[]>(() => {
    const items: PendingWiringItem[] = [];
    const caps = props.capabilities;
    const enabledMcps = caps.mcpServers.filter((s) => s.enabled);
    if (enabledMcps.length > 0) {
      const status = evaluateMastraIntegrationStatus({
        installedPackages: props.installedMastraPackages,
        configuredEnvKeys: props.configuredEnvKeys,
        requiredPackages: ["@mastra/mcp"],
        requiredEnvVars: [],
      });
      if (status.status === "needs-package") {
        items.push({
          label: `MCP (${enabledMcps.map((m) => m.name).join(", ")})`,
          packages: status.missingPackages,
          prompt: buildMastraWiringPrompt({
            kind: "mcp",
            agentName: props.agentName,
            agentSlug: props.agentSlug,
            mastraRoot: props.mastraRoot,
            capabilities: caps,
          }),
        });
      }
    }
    if (caps.voice && caps.voice.mode !== "off") {
      const req = requiredPackagesForVoice(caps.voice);
      const status = evaluateMastraIntegrationStatus({
        installedPackages: props.installedMastraPackages,
        configuredEnvKeys: props.configuredEnvKeys,
        requiredPackages: req.packages,
        requiredEnvVars: [],
      });
      if (status.status === "needs-package") {
        items.push({
          label: "Voice",
          packages: status.missingPackages,
          prompt: buildMastraWiringPrompt({
            kind: "voice",
            agentName: props.agentName,
            agentSlug: props.agentSlug,
            mastraRoot: props.mastraRoot,
            capabilities: caps,
          }),
        });
      }
    }
    for (const ch of caps.channels.filter((c) => c.enabled)) {
      const meta = MASTRA_CHANNEL_CATALOG.find((c) => c.kind === ch.kind);
      if (!meta?.mastraPackage) continue;
      const status = evaluateMastraIntegrationStatus({
        installedPackages: props.installedMastraPackages,
        configuredEnvKeys: props.configuredEnvKeys,
        requiredPackages: [meta.mastraPackage],
        requiredEnvVars: [],
      });
      if (status.status === "needs-package") {
        items.push({
          label: meta.label,
          packages: status.missingPackages,
          prompt: buildMastraWiringPrompt({
            kind: "channel",
            agentName: props.agentName,
            agentSlug: props.agentSlug,
            mastraRoot: props.mastraRoot,
            capabilities: caps,
            channelKind: ch.kind,
          }),
        });
      }
    }
    return items;
  });

  function applyPendingWiring() {
    const items = pendingWiring();
    if (items.length === 0 || !props.onBuildInSession) return;
    const combinedPrompt = [
      `Wire ${items.length} pending integration(s) for agent **${props.agentName}** in \`${props.mastraRoot}\`:`,
      ...items.map((item, idx) => `\n${idx + 1}. **${item.label}**\n${item.prompt}`),
      "\nRun typecheck and unit tests after wiring so this session branch is ready for review.",
    ].join("\n");
    props.onBuildInSession({
      title: `Wire ${items.map((i) => i.label).join(" + ")} for ${props.agentName}`,
      prompt: combinedPrompt,
    });
  }

  async function handleSubmitForReview() {
    const workspaceID = props.personalWorkspaceID;
    if (!workspaceID || shipping()) return;
    setShipping(true);
    setShipError("");
    try {
      const title =
        codingQuery.data()?.sessionTitle?.trim() ||
        `${space() === "system" ? "System Studio" : "Agents Studio"}: ${props.agentName} updates`;
      const res = await serverCall(
        shipPersonalCoding({
          data: [workspaceID, { space: space(), title }],
        }),
      );
      setShipped({ ticketId: res.ticketId, branch: res.branch });
      setPopoverOpen(false);
      await codingQuery.reload();
    } catch (cause) {
      setShipError(errorText(cause));
    } finally {
      setShipping(false);
    }
  }

  function requestContributorDevSync() {
    const items = pendingWiring();
    if (items.length === 0 || !props.onRequestDevSync) return;
    props.onRequestDevSync({
      title: `Wire ${items.map((i) => i.label).join(" + ")} for ${props.agentName}`,
      description: [
        `Contributor requested wiring ${items.length} integration(s) for agent **${props.agentName}** (\`${props.mastraRoot}\`):`,
        "",
        ...items.map((i) => `- **${i.label}** (packages: \`${i.packages.join("`, `")}\`)`),
        "",
        "### Verification",
        "- Install required Mastra packages and wire into repository",
        "- Run `typecheck`, unit tests, and agent evals before PR review",
      ].join("\n"),
    });
  }

  return (
    <Show
      when={!isWorking()}
      fallback={
        <button
          type="button"
          class="inline-flex h-7.5 cursor-pointer items-center gap-2 rounded-sm border border-river-deep/45 bg-accent px-3 text-xs font-medium text-river-deep transition-colors hover:border-river-deep"
          onClick={() => props.onViewOrchestrator?.()}
        >
          <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
          <span>Building… · View</span>
        </button>
      }
    >
      <Show
        when={!hasCodingError()}
        fallback={
          <button
            type="button"
            class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-danger/45 bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] px-3 text-xs font-medium text-danger transition-colors hover:border-danger"
            onClick={() => props.onViewOrchestrator?.()}
          >
            <span class="size-1.5 rounded-full bg-danger" />
            <span>Needs input · View</span>
          </button>
        }
      >
        <Show
          when={!shipped()}
          fallback={
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] px-3 text-xs font-medium text-ink transition-colors hover:border-[var(--color-success)]"
              onClick={() => {
                const id = shipped()?.ticketId;
                setShipped(null);
                if (id) props.onOpenTicket?.(id);
              }}
            >
              <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
              <span>In review · Open ticket →</span>
            </button>
          }
        >
          <Show
            when={dirtyFiles().length > 0 && Boolean(props.personalWorkspaceID)}
            fallback={
              <Show
                when={
                  pendingWiring().length > 0 &&
                  (Boolean(props.onBuildInSession && props.personalWorkspaceID) ||
                    Boolean(props.onRequestDevSync))
                }
                fallback={
                  <Show
                    when={props.hasMastraInRepo}
                    fallback={
                      <Button
                        type="button"
                        class="primary-button h-7.5 px-3 text-xs"
                        onClick={props.onOpenIntegrate}
                      >
                        <Icon name="agent" />
                        <span>{t("desktop.agentsIntegrateButton")}</span>
                      </Button>
                    }
                  >
                    <Show when={props.canPublishToRepo}>
                      <Button
                        type="button"
                        class="primary-button h-7.5 px-3 text-xs"
                        disabled={props.publishing}
                        onClick={() => void props.onPublishFastPath()}
                      >
                        <Icon name="external" />
                        <span>
                          {props.publishing
                            ? t("desktop.agentsPublishing")
                            : t("desktop.agentsPublishToRepo")}
                        </span>
                      </Button>
                    </Show>
                  </Show>
                }
              >
                <Show
                  when={Boolean(props.personalWorkspaceID && props.onBuildInSession)}
                  fallback={
                    <Button
                      type="button"
                      class="primary-button h-7.5 px-3 text-xs"
                      onClick={requestContributorDevSync}
                    >
                      <Icon name="agent" />
                      <span>Request dev sync ({pendingWiring().length})</span>
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    class="primary-button h-7.5 px-3 text-xs"
                    onClick={applyPendingWiring}
                  >
                    <Icon name="agent" />
                    <span>
                      Apply {pendingWiring().length}{" "}
                      {pendingWiring().length === 1 ? "change" : "changes"}
                    </span>
                  </Button>
                </Show>
              </Show>
            }
          >
            <Popover open={popoverOpen()} onOpenChange={setPopoverOpen}>
              <PopoverTrigger
                type="button"
                class="primary-button inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm px-3 text-xs font-medium"
              >
                <span class="size-1.5 rounded-full bg-current opacity-80" />
                <span>
                  {dirtyFiles().length} {dirtyFiles().length === 1 ? "change" : "changes"} · Submit
                </span>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                class="z-50 grid w-80 gap-2.5 rounded-xl border border-line-subtle bg-card p-3.5 shadow-float"
              >
                <div class="grid gap-0.5">
                  <strong class="text-xs font-semibold text-ink">Studio session changes</strong>
                  <span class="text-[11px] text-ink-muted">
                    Bundles all workspace edits into one verified Ticket & PR for code review.
                  </span>
                </div>

                <Show
                  when={
                    props.evalSummary && props.evalSummary.total > 0 ? props.evalSummary : undefined
                  }
                >
                  {(summary) => (
                    <div class="flex items-center justify-between rounded-md border border-line-subtle bg-window/60 px-2.5 py-1.5 text-[11px]">
                      <span class="text-ink-muted">Agent tests</span>
                      <span
                        class={`font-mono font-medium ${
                          summary().passed === summary().total
                            ? "text-[var(--color-success)]"
                            : "text-ink"
                        }`}
                      >
                        {summary().passed}/{summary().total} passed
                      </span>
                    </div>
                  )}
                </Show>

                <div class="max-h-44 divide-y divide-line-subtle overflow-y-auto rounded-md border border-line-subtle bg-window/60">
                  <For each={dirtyFiles()}>
                    {(file) => (
                      <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 font-mono text-[11px]">
                        <span class="truncate text-ink">{file.path}</span>
                        <span class="flex-none text-[10px] text-ink-faint">{file.status}</span>
                      </div>
                    )}
                  </For>
                </div>

                <Show when={shipError()}>
                  {(err) => <p class="m-0 text-[11px] text-danger">{err()}</p>}
                </Show>

                <div class="flex items-center justify-between gap-2 pt-0.5">
                  <Show when={props.onViewOrchestrator} fallback={<span />}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink"
                      onClick={() => {
                        setPopoverOpen(false);
                        props.onViewOrchestrator?.();
                      }}
                    >
                      View thread
                    </button>
                  </Show>
                  <Button
                    type="button"
                    class="primary-button h-7.5 px-3 text-xs"
                    disabled={shipping()}
                    onClick={() => void handleSubmitForReview()}
                  >
                    <span>{shipping() ? "Submitting…" : "Submit for review"}</span>
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </Show>
        </Show>
      </Show>
    </Show>
  );
}
