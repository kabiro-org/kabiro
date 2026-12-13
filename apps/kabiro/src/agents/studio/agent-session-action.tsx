import { createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import type { PersonalCodingView } from "../../coding/workspace/contracts";
import { getPersonalCodingView, shipPersonalCoding } from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { errorText } from "./agent-detail-helpers";

export interface AgentSessionActionProps {
  projectID: string;
  space?: "agents" | "system" | undefined;
  active?: boolean | undefined;
  chatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  agentName: string;
  hasMastraInRepo: boolean;
  canPublishToRepo: boolean;
  hasDraftChanges?: boolean | undefined;
  publishing: boolean;
  evalSummary?: { passed: number; total: number } | undefined;
  onPublishFastPath: () => Promise<void>;
  onOpenIntegrate: () => void;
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
    scope: () =>
      props.active !== false && props.personalWorkspaceID ? props.personalWorkspaceID : undefined,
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
  const hasPendingForm = () => Boolean(codingQuery.data()?.pendingForm);
  const hasCodingError = () => Boolean(codingQuery.error());
  const dirtyFiles = () => codingQuery.data()?.dirtyFiles ?? [];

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

  const showDraftPublish = () => props.hasDraftChanges !== false;

  return (
    <Show
      when={!hasPendingForm()}
      fallback={
        <button
          type="button"
          class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-[color-mix(in_srgb,var(--color-warning)_50%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_14%,transparent)] px-3 text-xs font-medium text-ink transition-colors hover:border-[var(--color-warning)]"
          onClick={() => props.onViewOrchestrator?.()}
        >
          <span class="size-1.5 animate-pulse rounded-full bg-warning" />
          <span>{t("desktop.studioSessionNeedsInput")}</span>
        </button>
      }
    >
      <Show
        when={!isWorking()}
        fallback={
          <button
            type="button"
            class="inline-flex h-7.5 cursor-pointer items-center gap-2 rounded-sm border border-river-deep/45 bg-accent px-3 text-xs font-medium text-river-deep transition-colors hover:border-river-deep"
            onClick={() => props.onViewOrchestrator?.()}
          >
            <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
            <span>{t("desktop.studioSessionBuilding")}</span>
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
              <span>{t("desktop.studioSessionNeedsInput")}</span>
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
                <span>{t("desktop.studioSessionInReview")}</span>
              </button>
            }
          >
            <Show
              when={dirtyFiles().length > 0 && Boolean(props.personalWorkspaceID)}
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
                  <Show when={props.canPublishToRepo && showDraftPublish()}>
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
                when={!props.chatOpen}
                fallback={
                  <button
                    type="button"
                    class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card/75 px-2.5 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink"
                    onClick={() => props.onViewOrchestrator?.()}
                  >
                    <span class="size-1.5 rounded-full bg-success" />
                    <span>
                      {dirtyFiles().length === 1
                        ? t("desktop.studioChangesInChatOne")
                        : t("desktop.studioChangesInChatOther", { count: dirtyFiles().length })}
                    </span>
                  </button>
                }
              >
                <Popover open={popoverOpen()} onOpenChange={setPopoverOpen}>
                  <PopoverTrigger
                    type="button"
                    class="primary-button inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm px-3 text-xs font-medium"
                  >
                    <span class="size-1.5 rounded-full bg-current opacity-80" />
                    <span>
                      {dirtyFiles().length === 1
                        ? t("desktop.studioSessionChangesOne")
                        : t("desktop.studioSessionChangesOther", { count: dirtyFiles().length })}
                    </span>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    class="z-50 grid w-80 gap-2.5 rounded-xl border border-line-subtle bg-card p-3.5 shadow-float"
                  >
                    <div class="grid gap-0.5">
                      <strong class="text-xs font-semibold text-ink">
                        {t("desktop.studioSessionChangesTitle")}
                      </strong>
                      <span class="text-[11px] text-ink-muted">
                        {t("desktop.studioSessionChangesDesc")}
                      </span>
                    </div>

                    <Show
                      when={
                        props.evalSummary && props.evalSummary.total > 0
                          ? props.evalSummary
                          : undefined
                      }
                    >
                      {(summary) => (
                        <div class="flex items-center justify-between rounded-md border border-line-subtle bg-window/60 px-2.5 py-1.5 text-[11px]">
                          <span class="text-ink-muted">{t("desktop.studioSessionAgentTests")}</span>
                          <span
                            class={`font-mono font-medium ${
                              summary().passed === summary().total
                                ? "text-[var(--color-success)]"
                                : "text-ink"
                            }`}
                          >
                            {t("desktop.studioSessionTestsPassed", {
                              passed: summary().passed,
                              total: summary().total,
                            })}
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
                          {t("desktop.studioSessionViewThread")}
                        </button>
                      </Show>
                      <Button
                        type="button"
                        class="primary-button h-7.5 px-3 text-xs"
                        disabled={shipping()}
                        onClick={() => void handleSubmitForReview()}
                      >
                        <span>
                          {shipping()
                            ? t("desktop.studioSessionSubmitting")
                            : t("desktop.studioSessionSubmitForReview")}
                        </span>
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </Show>
  );
}
