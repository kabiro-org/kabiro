import { createMemo, createSignal, For, Loading, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { definePanel } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { resolvedTheme, setThemePreference } from "../../app/ui/theme";
import { KabiroToastHost, notify } from "../../app/ui/toast";
import { SmartTooltipHost } from "../../app/ui/tooltip";
import { WindowChromeBar } from "../../app/ui/workspace-chrome";
import type { ProjectSummary } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createWorkspaceTabChannel } from "../../shared/browser-storage";
import { createChangeEffect } from "../../shared/change-effect";
import { IDEIconBtn } from "../ide/ide-chrome";
import {
  closedPreviewPort,
  formatPreviewElementPrompt,
  type PreviewPaneTarget,
  previewRuntimeURL,
} from "../runtime/runtime-workspace-state";

const RuntimePreviewPane = definePanel(
  async () => (await import("../runtime/runtime-workspace-preview")).RuntimePreviewPane,
);

const openExternal = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

export function StandalonePreviewShell(props: {
  projectID: string;
  userID: string;
  project?: ProjectSummary | undefined;
  initialWorkspaceID?: string | undefined;
  initialChannel?: string | undefined;
  initialLabel?: string | undefined;
  allowed: boolean;
}) {
  const [selected, setSelected] = createSignal<{
    workspaceID?: string | undefined;
    channel?: string | undefined;
    label?: string | undefined;
  }>({
    workspaceID: props.initialWorkspaceID,
    channel: props.initialChannel,
    label: props.initialLabel,
  });

  createChangeEffect(
    () =>
      `${props.projectID}:${props.initialWorkspaceID ?? ""}:${props.initialChannel ?? ""}:${props.initialLabel ?? ""}`,
    () => {
      setSelected({
        workspaceID: props.initialWorkspaceID,
        channel: props.initialChannel,
        label: props.initialLabel,
      });
    },
  );

  const lifecycleQuery = createAsyncRead({
    scope: () => (props.allowed && props.projectID ? props.projectID : undefined),
    readSource: (projectId) => ({
      projectId,
      scope: "lifecycle" as const,
      resourceId: projectId,
    }),
    fetch: (projectId, signal) => rpc.getProjectLifecycle(projectId, signal),
    fallbackError: "",
  });

  const previews = () => lifecycleQuery.data()?.previews ?? [];
  const attempts = () => lifecycleQuery.data()?.attempts ?? [];

  const activeTarget = createMemo<(PreviewPaneTarget & { readonly label: string }) | undefined>(
    () => {
      const sel = selected();
      const all = previews();
      const matched =
        (sel.workspaceID && sel.channel
          ? all.find((p) => p.attemptID === sel.workspaceID && p.channel === sel.channel)
          : undefined) ??
        (sel.workspaceID ? all.find((p) => p.attemptID === sel.workspaceID) : undefined) ??
        all[0];
      if (sel.workspaceID) {
        const appChannel = sel.channel ?? matched?.channel ?? "app";
        return {
          id: `${sel.workspaceID}:${appChannel}`,
          attemptID: sel.workspaceID,
          appChannel,
          label:
            matched?.label ??
            sel.label ??
            (appChannel.startsWith("app-port-")
              ? t("workspace.idePreviewPort", { port: appChannel.slice("app-port-".length) })
              : t("workspace.ideLivePreview")),
        };
      }
      if (!matched) return undefined;
      return {
        id: `${matched.attemptID}:${matched.channel}`,
        attemptID: matched.attemptID,
        appChannel: matched.channel,
        label: matched.label,
      };
    },
  );

  const workspaceID = () => activeTarget()?.attemptID;
  const rawAppURL = createMemo(() => {
    const tgt = activeTarget();
    return tgt && closedPreviewPort(tgt, previews(), Boolean(lifecycleQuery.data())) === undefined
      ? previewRuntimeURL(tgt)
      : undefined;
  });
  const ideHref = () => {
    const ws = workspaceID();
    return ws
      ? `/projects/${encodeURIComponent(props.projectID)}/ide?workspace=${encodeURIComponent(ws)}`
      : `/projects/${encodeURIComponent(props.projectID)}/ide`;
  };

  let tabChannel: ReturnType<typeof createWorkspaceTabChannel> | undefined;
  createChangeEffect(workspaceID, (wsID) => {
    if (!wsID) {
      tabChannel = undefined;
      return;
    }
    const ch = createWorkspaceTabChannel(wsID);
    tabChannel = ch;
    return () => {
      if (tabChannel === ch) tabChannel = undefined;
      ch.close();
    };
  });

  createChangeEffect(
    () => activeTarget()?.label,
    (label) => {
      const proj = props.project?.name;
      document.title = label
        ? `${label} · ${proj ?? t("common.preview")} · Kabiro`
        : `${proj ? `${proj} · ` : ""}${t("common.preview")} · Kabiro`;
    },
  );

  return (
    <main class="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--color-paper-cool)] p-[var(--desktop-gutter)] text-ink">
      <section
        aria-label={t("common.preview")}
        class="workspace-window workspace-window-preview flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <WindowChromeBar
          start={
            <div class="flex min-w-0 items-center gap-1.5">
              <IconBox name="preview" class="size-4 text-ink-muted [&_svg]:size-[15px]" />
              <strong class="truncate text-sm font-semibold text-ink">{t("common.preview")}</strong>
              <Show when={activeTarget()?.label}>
                {(label) => (
                  <>
                    <span
                      class="flex-none select-none text-xs text-ink-faint/60"
                      aria-hidden="true"
                    >
                      /
                    </span>
                    <Show
                      when={previews().length > 1}
                      fallback={<span class="truncate text-sm text-ink-muted">{label()}</span>}
                    >
                      <Menu>
                        <MenuTrigger
                          type="button"
                          aria-label={t("workspace.runtimePreviewConnectionAria")}
                          class="inline-flex h-6 min-h-0 max-w-[240px] cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-1.5 text-sm text-ink-muted transition-colors hover:border-line-subtle hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
                        >
                          <span class="truncate">{label()}</span>
                          <Icon name="chevron" />
                        </MenuTrigger>
                        <MenuContent align="start" sideOffset={6}>
                          <For each={previews()} keyed={(p) => `${p.attemptID}:${p.channel}`}>
                            {(item) => (
                              <MenuItem
                                value={`${item().attemptID}:${item().channel}`}
                                class="justify-between gap-2"
                                onSelect={() =>
                                  setSelected({
                                    workspaceID: item().attemptID,
                                    channel: item().channel,
                                    label: item().label,
                                  })
                                }
                              >
                                <span class="truncate text-xs">{item().label}</span>
                                <Show
                                  when={
                                    activeTarget()?.attemptID === item().attemptID &&
                                    activeTarget()?.appChannel === item().channel
                                  }
                                >
                                  <Icon name="check" />
                                </Show>
                              </MenuItem>
                            )}
                          </For>
                        </MenuContent>
                      </Menu>
                    </Show>
                  </>
                )}
              </Show>
            </div>
          }
          actions={
            <div class="flex items-center gap-1">
              <Show when={rawAppURL()}>
                {(url) => (
                  <a
                    class="workspace-action"
                    data-icon-only="true"
                    aria-label={t("workspace.openRawApp")}
                    data-tip={t("workspace.openRawApp")}
                    data-tip-speed="quick"
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Icon name="external" />
                  </a>
                )}
              </Show>
              <IDEIconBtn
                size="sm"
                icon={resolvedTheme() === "dark" ? "sun" : "moon"}
                label="Toggle theme"
                tip={t(resolvedTheme() === "dark" ? "common.light" : "common.dark")}
                onClick={() => setThemePreference(resolvedTheme() === "dark" ? "light" : "dark")}
              />
              <Show when={props.allowed}>
                <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
                <a
                  href={ideHref()}
                  class="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill border border-line-subtle bg-glass-subtle px-2.5 text-xs font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
                >
                  <Icon name="ide" />
                  <span>{t("desktop.ide")}</span>
                </a>
              </Show>
            </div>
          }
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <Loading fallback={null}>
            <RuntimePreviewPane
              projectID={props.projectID}
              preview={activeTarget()}
              active={true}
              prewarm={false}
              attempts={attempts()}
              previews={previews()}
              previewsLoaded={Boolean(lifecycleQuery.data())}
              pending={lifecycleQuery.loading() && !lifecycleQuery.data()}
              userID={props.userID}
              canDevelop={props.allowed}
              onViewLogsInIDE={(process) => {
                const ws = workspaceID();
                if (!ws || !tabChannel) return void notify.info(t("workspace.previewNoCodingTab"));
                void tabChannel
                  .sendWithAck({
                    kind: "open-service-logs",
                    requestId: crypto.randomUUID(),
                    projectId: props.projectID,
                    workspaceId: ws,
                    ...(process ? { process } : {}),
                  })
                  .then((ack) => {
                    if (!ack) notify.info(t("workspace.previewNoCodingTab"));
                  });
              }}
              onPickElementForAgent={
                props.allowed
                  ? (picked) => {
                      const ws = workspaceID();
                      if (!ws || !tabChannel) return;
                      void tabChannel
                        .sendWithAck({
                          kind: "preview-element-picked",
                          requestId: crypto.randomUUID(),
                          projectId: props.projectID,
                          workspaceId: ws,
                          prompt: formatPreviewElementPrompt(picked),
                        })
                        .then((ack) =>
                          ack
                            ? notify.success(t("workspace.previewSentToCoding"))
                            : notify.info(t("workspace.previewNoCodingTab")),
                        );
                    }
                  : undefined
              }
              onOpenTicket={(tid) =>
                openExternal(
                  `/projects/${encodeURIComponent(props.projectID)}/tickets/${encodeURIComponent(tid)}`,
                )
              }
            />
          </Loading>
        </div>
      </section>
      <KabiroToastHost />
      <SmartTooltipHost />
    </main>
  );
}
