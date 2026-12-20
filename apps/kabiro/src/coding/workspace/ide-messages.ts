import type { WorkspaceSourceState } from "#domain/workspace";
import { t } from "../../app/i18n/client";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceSourceView } from "./contracts";

export type DevelopmentPreviewMessage = {
  type: "kabiro:open-development-preview";
  attemptID: string;
  workspaceID: string;
  process: string;
  label: string;
};

export type ActivityNavigationRequest = {
  id: string;
  workspaceID: string;
  path: string;
  kind: "file" | "diff" | "follow";
  line?: number;
  diff?: string;
  truncated?: boolean;
};

export interface IDEThemePalette {
  readonly accent?: string;
  readonly surfaceRGB?: string;
}

export const SHARED_EDITOR_URL = "/api/developer-ide/access?embed=1";

export type EditorPhase =
  | { kind: "idle" }
  | { kind: "loading-frame"; slow: boolean; reconnecting: boolean }
  | { kind: "ready"; selectedWorkspaceID?: string | undefined };

export function developmentPreviewMessage(value: unknown): DevelopmentPreviewMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const c = value as Partial<DevelopmentPreviewMessage>;
  if (
    c.type !== "kabiro:open-development-preview" ||
    typeof c.attemptID !== "string" ||
    !/^[0-9a-f-]{36}$/.test(c.attemptID) ||
    typeof c.workspaceID !== "string" ||
    !/^[0-9a-f-]{36}$/.test(c.workspaceID) ||
    typeof c.process !== "string" ||
    !/^app(?:-[a-z][a-z0-9-]{0,26})?$/.test(c.process) ||
    typeof c.label !== "string" ||
    c.label.trim() !== c.label ||
    c.label.length < 1 ||
    c.label.length > 64
  )
    return undefined;
  return c as DevelopmentPreviewMessage;
}

export function editorFrameOverlayMessage(phase: EditorPhase): string {
  if (phase.kind === "loading-frame" && phase.reconnecting)
    return t("workspace.ideReconnectingShort");
  if (phase.kind === "loading-frame" && phase.slow) return t("workspace.ideEditorStillOpening");
  return t("workspace.ideOpeningEditor");
}

export function classifyWorkspaceSource(source: WorkspaceSourceView | undefined): {
  available: boolean;
  state: WorkspaceSourceState | undefined;
  error: string;
} {
  if (!source) return { available: false, state: undefined, error: "" };
  if ((source.state === "ready" || source.state === "paused") && !source.failure)
    return { available: true, state: source.state, error: "" };
  if (source.failure)
    return { available: false, state: source.state, error: plainErrorMessage(source.failure) };
  if (source.state === "failed" || source.state === "stopped")
    return { available: false, state: source.state, error: t("workspace.ideSourceStopped") };
  return { available: false, state: source.state, error: "" };
}

export function sourceWaitDetailMessage(state: WorkspaceSourceState | undefined): string {
  if (state === "paused") return t("workspace.ideSourceWaitPaused");
  if (state === "ready") return t("workspace.ideSourceWaitReady");
  if (state === "preparing") return t("workspace.ideSourceWaitPreparing");
  return t("workspace.ideSourceWaitChecking");
}

export function handleEditorFrameMessage<Preview extends { workspaceID: string }>(
  message: unknown,
  options: {
    workspaceID: string | undefined;
    selectedWorkspaceID: string | undefined;
    navigation: { id: string; workspaceID: string } | undefined;
    parsePreview: (raw: unknown) => Preview | null | undefined;
    onPreview: (preview: Preview) => void;
    onNavigationOutcome: ((id: string, error?: string) => void) | undefined;
    onActiveFile?: ((workspaceID: string, path: string | undefined) => void) | undefined;
    onSubmitTicket?: ((workspaceID: string) => void) | undefined;
    onReady: () => void;
    onWorkspaceSelected: (workspaceID: string | undefined) => void;
  },
) {
  if (!message || typeof message !== "object" || !("type" in message)) return;
  const preview = options.parsePreview(message);
  if (
    preview &&
    preview.workspaceID === options.workspaceID &&
    preview.workspaceID === options.selectedWorkspaceID
  )
    return options.onPreview(preview);
  const m = message as Record<string, unknown>;
  switch (m["type"]) {
    case "kabiro:ide-ready":
      options.onReady();
      return;
    case "kabiro:workspace-selected":
      if (m["workspaceID"] === options.workspaceID)
        options.onWorkspaceSelected(options.workspaceID);
      return;
    case "kabiro:activity-opened":
      if (
        options.navigation &&
        m["id"] === options.navigation.id &&
        m["workspaceID"] === options.navigation.workspaceID
      )
        options.onNavigationOutcome?.(
          options.navigation.id,
          typeof m["error"] === "string" ? m["error"].slice(0, 500) : undefined,
        );
      return;
    case "kabiro:active-file":
      if (typeof m["workspaceID"] === "string" && m["workspaceID"] === options.workspaceID)
        options.onActiveFile?.(
          m["workspaceID"],
          typeof m["path"] === "string" && m["path"].length <= 4096 ? m["path"] : undefined,
        );
      return;
    case "kabiro:submit-ticket":
      if (typeof m["workspaceID"] === "string" && m["workspaceID"] === options.workspaceID)
        options.onSubmitTicket?.(m["workspaceID"]);
      return;
  }
}
