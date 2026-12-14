import { createSignal, For, Match, Show, Switch } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import type { PersonalCodingView } from "../../coding/workspace/contracts";
import { getPersonalCodingView, shipPersonalCoding } from "../../platform/server-functions/coding";
import { createSettingsAction } from "../../shared/settings-action";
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

const STATUS_BTN_BASE =
  "inline-flex h-7 min-h-7 cursor-pointer items-center gap-1.5 px-2.5 py-0 text-xs font-medium transition-colors";
const PRIMARY_SMALL_BTN = "primary-button h-7 min-h-7 px-2.5 py-0 text-xs";

function SessionStatusChip(props: {
  class: string;
  dotClass: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button type="button" class={`${STATUS_BTN_BASE} ${props.class}`} onClick={props.onClick}>
      <span class={`size-1.5 rounded-full ${props.dotClass}`} />
      <span>{props.label}</span>
    </button>
  );
}

export function AgentSessionAction(props: AgentSessionActionProps) {
  const space = () => props.space ?? "agents";
  const [popoverOpen, setPopoverOpen] = createSignal(false);
  const shipAction = createSettingsAction();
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
      getPersonalCodingView({
        data: [workspaceID, { space: space() }],
        ...(signal ? { signal } : {}),
      }),
    fallbackError: "",
    formatError: errorText,
  });

  const isWorking = () => codingQuery.data()?.state === "working";
  const hasPendingForm = () => Boolean(codingQuery.data()?.pendingForm);
  const hasCodingError = () => Boolean(codingQuery.error());
  const dirtyFiles = () => codingQuery.data()?.dirtyFiles ?? [];

  async function handleSubmitForReview() {
    const workspaceID = props.personalWorkspaceID;
    if (!workspaceID) return;
    await shipAction.run(async () => {
      const title =
        codingQuery.data()?.sessionTitle?.trim() ||
        `${space() === "system" ? "System Studio" : "Agents Studio"}: ${props.agentName} updates`;
      const res = await shipPersonalCoding({
        data: [workspaceID, { space: space(), title }],
      });
      if (shipAction.disposed()) return;
      setShipped({ ticketId: res.ticketId, branch: res.branch });
      setPopoverOpen(false);
      await codingQuery.reload();
    });
  }

  return (
    <Switch>
      <Match when={hasPendingForm()}>
        <SessionStatusChip
          class="rounded-sm border border-[color-mix(in_srgb,var(--color-warning)_50%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_14%,transparent)] text-ink hover:border-[var(--color-warning)]"
          dotClass="animate-pulse bg-warning"
          label={t("desktop.studioSessionNeedsInput")}
          onClick={() => props.onViewOrchestrator?.()}
        />
      </Match>
      <Match when={isWorking()}>
        <SessionStatusChip
          class="gap-2 rounded-sm border border-river-deep/45 bg-accent text-river-deep hover:border-river-deep"
          dotClass="animate-pulse bg-river-deep"
          label={t("desktop.studioSessionBuilding")}
          onClick={() => props.onViewOrchestrator?.()}
        />
      </Match>
      <Match when={hasCodingError()}>
        <SessionStatusChip
          class="rounded-sm border border-danger/45 bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-danger hover:border-danger"
          dotClass="bg-danger"
          label={t("desktop.studioSessionNeedsInput")}
          onClick={() => props.onViewOrchestrator?.()}
        />
      </Match>
      <Match when={shipped()}>
        {(result) => (
          <SessionStatusChip
            class="rounded-sm border border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink hover:border-[var(--color-success)]"
            dotClass="bg-[var(--color-success)]"
            label={t("desktop.studioSessionInReview")}
            onClick={() => {
              const id = result().ticketId;
              setShipped(null);
              props.onOpenTicket?.(id);
            }}
          />
        )}
      </Match>
      <Match when={dirtyFiles().length > 0 && Boolean(props.personalWorkspaceID) && props.chatOpen}>
        <SessionStatusChip
          class="rounded-pill border border-line-subtle bg-card/75 text-ink-muted hover:border-line-accent hover:text-ink"
          dotClass="bg-success"
          label={
            dirtyFiles().length === 1
              ? t("desktop.studioChangesInChatOne")
              : t("desktop.studioChangesInChatOther", { count: dirtyFiles().length })
          }
          onClick={() => props.onViewOrchestrator?.()}
        />
      </Match>
      <Match when={dirtyFiles().length > 0 && Boolean(props.personalWorkspaceID)}>
        <Popover open={popoverOpen()} onOpenChange={setPopoverOpen}>
          <PopoverTrigger type="button" class={`primary-button ${STATUS_BTN_BASE} rounded-pill`}>
            <span class="size-1.5 rounded-full bg-current opacity-80" />
            <span>
              {dirtyFiles().length === 1
                ? t("desktop.studioSessionChangesOne")
                : t("desktop.studioSessionChangesOther", { count: dirtyFiles().length })}
            </span>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={6}
            class="glass-menu z-50 grid w-80 gap-2.5 p-3.5 shadow-float"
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
                props.evalSummary && props.evalSummary.total > 0 ? props.evalSummary : undefined
              }
            >
              {(summary) => (
                <div class="flex items-center justify-between rounded-md border border-line-subtle bg-window/60 px-2.5 py-1.5 text-[11px]">
                  <span class="text-ink-muted">{t("desktop.studioSessionAgentTests")}</span>
                  <span
                    class={`font-mono font-medium ${summary().passed === summary().total ? "text-[var(--color-success)]" : "text-ink"}`}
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

            <Show when={shipAction.error()}>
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
                class={PRIMARY_SMALL_BTN}
                disabled={shipAction.busy()}
                onClick={() => void handleSubmitForReview()}
              >
                <span>
                  {shipAction.busy()
                    ? t("desktop.studioSessionSubmitting")
                    : t("desktop.studioSessionSubmitForReview")}
                </span>
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </Match>
      <Match when={!props.hasMastraInRepo}>
        <Button type="button" class={PRIMARY_SMALL_BTN} onClick={props.onOpenIntegrate}>
          <Icon name="agent" />
          <span>{t("desktop.agentsIntegrateButton")}</span>
        </Button>
      </Match>
      <Match when={props.canPublishToRepo && props.hasDraftChanges !== false}>
        <Button
          type="button"
          class={PRIMARY_SMALL_BTN}
          disabled={props.publishing}
          onClick={() => void props.onPublishFastPath()}
        >
          <Icon name="external" />
          <span>
            {props.publishing ? t("desktop.agentsPublishing") : t("desktop.agentsPublishToRepo")}
          </span>
        </Button>
      </Match>
    </Switch>
  );
}
