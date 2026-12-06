import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import type { PersonalCodingSessionSummary, PersonalCodingSpace } from "../workspace/contracts";

export function spaceLabelFor(space: PersonalCodingSpace): string {
  if (space === "system") return t("desktop.system");
  if (space === "agents") return t("desktop.agents");
  return t("desktop.ide");
}

export function spaceIconFor(space: PersonalCodingSpace): "system" | "agents" | "ide" {
  if (space === "system") return "system";
  if (space === "agents") return "agents";
  return "ide";
}

export function PersonalCodingHeader(props: {
  space: PersonalCodingSpace;
  sessions: readonly PersonalCodingSessionSummary[];
  activeSessionId: string | null | undefined;
  mode: "build" | "plan";
  isWorking: boolean;
  isAvailable: boolean;
  split?: boolean | undefined;
  onSelectMode: (mode: "build" | "plan") => void;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onBackToOrchestrator?: (() => void) | undefined;
  onToggleExpand?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  return (
    <div class="desktop-pane-header chat-unified-header flex items-center justify-between gap-2 min-h-[44px] py-1.5 px-2.5 border-b border-line-subtle">
      <div class="flex items-center gap-1.5 min-w-0">
        <Show when={props.onBackToOrchestrator}>
          <button
            type="button"
            class="inline-grid place-items-center size-[28px] min-h-[28px] border border-transparent rounded-sm bg-transparent text-ink-muted cursor-pointer hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
            aria-label={t("desktop.backToOrchestrator")}
            title={t("desktop.backToOrchestrator")}
            onClick={() => props.onBackToOrchestrator?.()}
          >
            <span aria-hidden="true">←</span>
          </button>
        </Show>

        <Menu>
          <MenuTrigger class="inline-flex items-center gap-1.5 h-[30px] px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:border-line-subtle [&_svg]:size-3.5">
            <span class="text-river-deep">
              <Icon name={spaceIconFor(props.space)} />
            </span>
            <span class="truncate max-w-[130px]">{spaceLabelFor(props.space)}</span>
            <Icon name="chevron" />
          </MenuTrigger>
          <MenuContent align="start" class="w-60">
            <MenuItem value="new-session" onSelect={() => props.onNewSession()}>
              + {t("desktop.workspaceNewSession")}
            </MenuItem>
            <Show when={props.sessions.length > 0}>
              <div class="px-2 pt-2 pb-1 font-mono text-[10px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                {t("desktop.workspaceSessions")}
              </div>
              <For each={props.sessions.slice(0, 10)}>
                {(s) => (
                  <MenuItem value={s.id} onSelect={() => props.onSelectSession(s.id)}>
                    <span class="truncate">
                      {s.id === props.activeSessionId ? `✓ ${s.title}` : s.title}
                    </span>
                  </MenuItem>
                )}
              </For>
            </Show>
          </MenuContent>
        </Menu>

        <span
          class={`size-1.5 flex-none rounded-full ${
            props.isWorking
              ? "animate-pulse bg-river-deep"
              : props.isAvailable
                ? "bg-[var(--color-success)]"
                : "animate-pulse bg-[var(--color-warning)]"
          }`}
          title={props.isAvailable ? "Workspace ready" : t("desktop.workspaceWaking")}
        />
      </div>

      <div class="flex items-center gap-1 flex-none">
        <fieldset
          class="m-0 inline-flex rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] p-0.5 text-[11px]"
          aria-label="Coding mode"
        >
          <button
            type="button"
            class={`px-2 py-0.5 rounded-[4px] border-0 cursor-pointer font-medium transition-colors ${
              props.mode === "build"
                ? "bg-card text-ink shadow-xs"
                : "bg-transparent text-ink-muted hover:text-ink"
            }`}
            onClick={() => props.onSelectMode("build")}
          >
            Build
          </button>
          <button
            type="button"
            class={`px-2 py-0.5 rounded-[4px] border-0 cursor-pointer font-medium transition-colors ${
              props.mode === "plan"
                ? "bg-card text-ink shadow-xs"
                : "bg-transparent text-ink-muted hover:text-ink"
            }`}
            onClick={() => props.onSelectMode("plan")}
          >
            Plan
          </button>
        </fieldset>

        <Show when={props.onToggleExpand}>
          {(onToggleExpand) => (
            <button
              type="button"
              class="bare-icon window-utility-button"
              aria-label={props.split ? t("desktop.expandChatAria") : t("desktop.dockChatAria")}
              title={props.split ? t("desktop.expandToFullWidth") : t("desktop.dockAsSidePanel")}
              onClick={() => onToggleExpand()()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <Show
                  when={!props.split}
                  fallback={<path d="M15 4h5v5m0-5-6 6M9 20H4v-5m0 5 6-6" />}
                >
                  <path d="M14 10h5V5m-5 5 6-6M10 14H5v5m5-5-6 6" />
                </Show>
              </svg>
            </button>
          )}
        </Show>
        <Show when={props.onClose}>
          <button
            type="button"
            class="bare-icon window-utility-button"
            aria-label={t("desktop.closeAssistant")}
            title={t("desktop.closeAssistant")}
            onClick={() => props.onClose?.()}
          >
            <Icon name="close" />
          </button>
        </Show>
      </div>
    </div>
  );
}
