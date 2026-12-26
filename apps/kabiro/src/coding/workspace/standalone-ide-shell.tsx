import { createSignal, Loading, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { definePanel } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { resolvedTheme, setThemePreference } from "../../app/ui/theme";
import { KabiroToastHost } from "../../app/ui/toast";
import { SmartTooltipHost } from "../../app/ui/tooltip";
import { WindowChromeBar } from "../../app/ui/workspace-chrome";
import type { ProjectSummary } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  IDEChromeCenterPill,
  IDEChromeLayoutToggles,
  type IDEChromeState,
} from "../ide/ide-chrome";
import { previewRuntimeURL } from "../runtime/runtime-workspace-state";
import { DeveloperIDEWorkspace } from "./developer-ide-workspace";
import type { ActivityNavigationRequest } from "./ide-messages";

const LocalIDEDialog = definePanel(async () => (await import("./local-ide-dialog")).LocalIDEDialog);

export function StandaloneIDEShell(props: {
  projectID: string;
  project?: ProjectSummary | undefined;
  initialWorkspaceID?: string | undefined;
  initialFile?: string | undefined;
  allowed: boolean;
}) {
  const [workspaceID, setWorkspaceID] = createSignal<string | undefined>(props.initialWorkspaceID);
  const [prepFailure, setPrepFailure] = createSignal<string | undefined>(undefined);
  const [chrome, setChrome] = createSignal<IDEChromeState | undefined>(undefined);
  const [nav, setNav] = createSignal<ActivityNavigationRequest | undefined>(undefined);
  const [localIDEOpen, setLocalIDEOpen] = createSignal(false);
  let appliedInitialFile = false;

  const ensureWorkspace = () => {
    if (!props.allowed || !props.projectID) return;
    setPrepFailure(undefined);
    const req = props.initialWorkspaceID
      ? rpc.ensureWorkspaceSource(props.initialWorkspaceID)
      : rpc.ensurePersonalSource(props.projectID);
    void req
      .then((res) => setWorkspaceID(res.workspaceID))
      .catch((cause: unknown) =>
        setPrepFailure(
          cause instanceof Error ? plainErrorMessage(cause.message) : "Could not open workspace.",
        ),
      );
  };

  createChangeEffect(
    () => `${props.projectID}:${props.initialWorkspaceID ?? ""}:${props.allowed ? "1" : "0"}`,
    () => {
      setWorkspaceID(props.initialWorkspaceID);
      if (props.allowed) ensureWorkspace();
    },
  );

  createChangeEffect(
    () => workspaceID(),
    (wsID) => {
      if (!wsID || appliedInitialFile || !props.initialFile) return;
      appliedInitialFile = true;
      setNav({
        id: crypto.randomUUID(),
        workspaceID: wsID,
        path: props.initialFile,
        kind: "file",
      });
    },
  );

  createChangeEffect(
    () => chrome()?.activeFile,
    (file) => {
      const proj = props.project?.name;
      document.title = file
        ? `${file.split("/").pop()} · ${proj ?? "IDE"} · Kabiro`
        : `${proj ? `${proj} · ` : ""}IDE · Kabiro`;
    },
  );

  return (
    <main class="flex h-dvh w-screen flex-col overflow-hidden bg-paper text-ink">
      <WindowChromeBar
        start={
          <>
            <IconBox name="ide" class="size-4 text-ink-muted [&_svg]:size-[15px]" />
            <strong class="truncate text-sm font-semibold text-ink">{t("desktop.ide")}</strong>
            <Show when={props.project?.name}>
              {(name) => (
                <>
                  <span class="flex-none text-xs text-ink-faint/60 select-none" aria-hidden="true">
                    /
                  </span>
                  <span class="truncate text-sm text-ink-muted">{name()}</span>
                </>
              )}
            </Show>
          </>
        }
        center={<IDEChromeCenterPill chrome={chrome()} maxWidthClass="max-w-[min(420px,42vw)]" />}
        actions={
          <div class="flex items-center gap-1">
            <IDEChromeLayoutToggles chrome={chrome()} />
            <Button
              variant="icon"
              size="sm"
              aria-label="Toggle theme"
              data-tip={resolvedTheme() === "dark" ? t("common.light") : t("common.dark")}
              data-tip-speed="quick"
              onClick={() => setThemePreference(resolvedTheme() === "dark" ? "light" : "dark")}
            >
              <Icon name={resolvedTheme() === "dark" ? "sun" : "moon"} />
            </Button>
            <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
            <a
              href={`/projects/${encodeURIComponent(props.projectID)}`}
              class="inline-flex h-7 items-center gap-1.5 rounded-pill border border-line-subtle bg-glass-subtle px-2.5 text-xs font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
            >
              <Icon name="arrow-left" />
              <span>{t("workspace.ideBackToKabiro")}</span>
            </a>
          </div>
        }
      />
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <DeveloperIDEWorkspace
          projectID={props.projectID}
          allowed={props.allowed}
          workspaceID={workspaceID()}
          preparationFailure={prepFailure()}
          onRetrySelection={ensureWorkspace}
          active={true}
          navigation={nav()}
          onNavigationOutcome={(id) => {
            if (nav()?.id === id) setNav(undefined);
          }}
          onChromeState={setChrome}
          onOpenLocalIDE={() => setLocalIDEOpen(true)}
          onDevelopmentPreview={(msg) => {
            const url = previewRuntimeURL({ attemptID: msg.attemptID, appChannel: msg.process });
            if (url) window.open(url, "_blank", "noopener,noreferrer");
          }}
          onOpenTicket={(tid) =>
            window.open(
              `/projects/${props.projectID}/tickets/${tid}`,
              "_blank",
              "noopener,noreferrer",
            )
          }
        />
      </div>
      <Show when={localIDEOpen()}>
        <Loading fallback={null}>
          <LocalIDEDialog
            open={localIDEOpen()}
            target={{
              projectID: props.projectID,
              workspaceID: workspaceID(),
              label: props.project?.name,
            }}
            onClose={() => setLocalIDEOpen(false)}
          />
        </Loading>
      </Show>
      <SmartTooltipHost />
      <KabiroToastHost />
    </main>
  );
}
