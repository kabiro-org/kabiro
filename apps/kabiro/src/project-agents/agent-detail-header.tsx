import { Show } from "solid-js";
import { slugifyAgentName } from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { ChoiceSelect } from "../ui/select";
import { AgentOrb } from "./agent-orb";
import type { UnifiedAgentOption } from "./agent-studio-detail";

export function AgentDetailHeader(props: {
  name: string;
  switcherOptions: readonly UnifiedAgentOption[];
  activeOptionKey: string;
  isPublished: boolean;
  saveState: "idle" | "saving" | "saved";
  hasMastraInRepo: boolean;
  mastraRoots: readonly string[];
  selectedMastraRoot: string;
  canPublishToRepo: boolean;
  publishing: boolean;
  lastPrUrl: string | null;
  lastBranch: string | null;
  error: string;
  hasRepoDrift: boolean;
  repoAgentPath: string | undefined;
  syncingRepo: boolean;
  onToggleSidebar: () => void;
  onBack: () => void;
  onSelectOption: (key: string) => void;
  onSelectMastraRoot: (root: string) => void;
  onOpenIntegrate: () => void;
  onPublish: () => void;
  onSyncFromRepo: () => void;
  onOpenSystem?: (() => void) | undefined;
}) {
  return (
    <>
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-transparent px-5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-sm border border-line-subtle bg-window text-ink-muted hover:border-line-accent hover:text-ink"
            title={t("desktop.agentsToggleSidebar")}
            aria-label={t("desktop.agentsToggleSidebar")}
            onClick={props.onToggleSidebar}
          >
            <Icon name="agent-panel" />
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-1 text-xs font-medium text-ink-muted hover:bg-window hover:text-ink"
            onClick={props.onBack}
          >
            ← {t("desktop.agentsStudioHome")}
          </button>
          <span class="text-xs text-ink-faint">/</span>

          <AgentOrb seed={slugifyAgentName(props.name)} size={18} />
          <Show
            when={props.switcherOptions.length > 1}
            fallback={
              <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">{props.name}</h1>
            }
          >
            <h1 class="sr-only">{props.name}</h1>
            <ChoiceSelect
              aria-label={t("desktop.agentsNavAgents")}
              class="min-h-7 max-w-[220px] py-0.5 text-xs font-semibold"
              value={props.activeOptionKey}
              options={props.switcherOptions.map((opt) => ({ value: opt.key, label: opt.name }))}
              onChange={(next) => props.onSelectOption(next)}
            />
          </Show>

          <span
            class={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${
              props.isPublished
                ? "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-ink"
                : "bg-card-subtle text-ink-muted"
            }`}
          >
            {props.isPublished
              ? t("desktop.agentsStatusPublished")
              : t("desktop.agentsStatusDraft")}
          </span>

          <Show when={props.saveState !== "idle"}>
            <span class="text-[11px] text-ink-faint">
              {props.saveState === "saving" ? t("desktop.agentsSaving") : t("desktop.agentsSaved")}
            </span>
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={props.onOpenSystem}>
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3.5"
              onClick={() => props.onOpenSystem?.()}
            >
              <Icon name="system" />
              <span>{t("desktop.agentsOpenInSystem")}</span>
            </button>
          </Show>
          <Show when={props.lastPrUrl}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noreferrer"
                class="inline-flex h-7.5 items-center gap-1 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-river-deep no-underline hover:border-line-accent"
              >
                <span>{t("desktop.agentsOpenPr")}</span>
                <Icon name="external" />
              </a>
            )}
          </Show>

          <Show when={props.hasMastraInRepo && props.mastraRoots.length > 1}>
            <ChoiceSelect
              aria-label={t("desktop.agentsPublishTargetRoot")}
              class="min-h-7.5 py-0.5 font-mono text-[11px]"
              value={props.selectedMastraRoot}
              options={props.mastraRoots.map((root) => ({ value: root, label: root }))}
              onChange={(next) => props.onSelectMastraRoot(next)}
            />
          </Show>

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
                onClick={props.onPublish}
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
        </div>
      </header>

      <Show when={props.error}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>

      <Show when={props.hasRepoDrift}>
        <div class="flex items-center justify-between gap-3 border-b border-line-subtle bg-accent/50 px-5 py-2 text-xs text-ink">
          <span>
            {t("desktop.agentsRepoDriftNotice")} ({props.repoAgentPath})
          </span>
          <Button
            type="button"
            class="quiet-button h-6.5 px-2.5 text-[11px]"
            disabled={props.syncingRepo}
            onClick={props.onSyncFromRepo}
          >
            {t("desktop.agentsRepoDriftSync")}
          </Button>
        </div>
      </Show>

      <Show when={props.lastBranch && !props.error}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsPublishedSuccess", { branch: props.lastBranch ?? "" })}</span>
          <Show when={props.lastPrUrl}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noreferrer"
                class="font-medium text-river-deep underline"
              >
                {t("desktop.agentsOpenPr")} →
              </a>
            )}
          </Show>
        </div>
      </Show>
    </>
  );
}
