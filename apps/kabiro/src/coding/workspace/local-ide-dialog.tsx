import { createMemo, createSignal, Show } from "solid-js";
import { localAgentPrompt, workspaceSSHCommand } from "#domain/workspace";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { createClipboardFeedback } from "../../app/ui/client";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { getSSHGatewayInfo } from "../../platform/server-functions/platform";

export type LocalConnectTarget = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  label?: string | undefined;
};

const CopyCommandRow = (props: {
  label: string;
  value: string;
  buttonLabel: string;
  hint: string;
  onCopy: () => void;
}) => (
  <div class="grid min-w-0 gap-1.5 border-t border-line-subtle pt-3.5">
    <span class="text-xs font-medium text-ink">{props.label}</span>
    <div class="flex min-w-0 items-center justify-between gap-2 rounded-md border border-line-subtle bg-metadata/60 px-3 py-1.5">
      <code class="min-w-0 flex-1 truncate font-mono text-xs text-ink">{props.value}</code>
      <button
        type="button"
        class="workspace-action min-h-7 flex-none rounded-pill border border-line-default bg-card px-3 py-0.5 text-xs font-medium text-ink hover:bg-card-hover"
        onClick={() => props.onCopy()}
      >
        {props.buttonLabel}
      </button>
    </div>
    <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">{props.hint}</p>
  </div>
);

export function LocalIDEDialog(props: {
  open: boolean;
  target?: LocalConnectTarget | undefined;
  onClose: () => void;
}) {
  const [copiedKey, setCopiedKey] = createSignal<"prompt" | "url" | "ssh" | undefined>(() => {
    props.open;
    return undefined;
  });
  const clipboard = createClipboardFeedback(() => props.open);
  const isCopied = (key: "prompt" | "url" | "ssh") =>
    copiedKey() === key && clipboard.state() === "success";

  const sshInfoQuery = createLiveQuery<{ enabled: boolean; host: string; port: number }, true>({
    scope: () => (props.open ? true : undefined),
    readSource: () => null,
    staleCacheKey: () => "ssh:gateway-info",
    fetch: (_scope, signal) =>
      getSSHGatewayInfo({ ...(signal ? { signal } : {}) }).catch(() => ({
        enabled: false,
        host: "",
        port: 2222,
      })),
    fallbackError: "",
  });

  const mcpURL = () =>
    `${typeof window !== "undefined" ? window.location.origin : "https://kabiro.local"}/api/mcp`;
  const sshCommand = createMemo(() => {
    const [info, workspaceID] = [sshInfoQuery.data(), props.target?.workspaceID?.trim()];
    if (!info?.enabled || !info.host || !workspaceID) return "";
    try {
      return workspaceSSHCommand({ host: info.host, port: info.port, workspaceID });
    } catch {
      return "";
    }
  });
  const agentPrompt = createMemo(() =>
    localAgentPrompt({
      projectID: props.target?.projectID,
      ticketID: props.target?.ticketID,
      ticketTitle: props.target?.ticketTitle,
      changeID: props.target?.changeID,
      workspaceID: props.target?.workspaceID,
    }),
  );

  async function copy(key: "prompt" | "url" | "ssh", value: string) {
    if (!value || typeof navigator === "undefined" || !navigator.clipboard) return;
    setCopiedKey(key);
    await clipboard.copy(value);
  }

  return (
    <SettingsDialog
      open={props.open}
      title={t("workspace.localAgentTitle")}
      subtitle={props.target?.ticketTitle?.trim() || props.target?.label?.trim() || undefined}
      onClose={props.onClose}
      footer={
        <button type="button" class="quiet-button" onClick={() => props.onClose()}>
          {t("common.close")}
        </button>
      }
    >
      <div class="grid min-w-0 gap-4">
        <div class="grid min-w-0 gap-2">
          <span class="text-xs font-medium text-ink">{t("workspace.localAgentPromptLabel")}</span>
          <p class="m-0 rounded-md border border-line-subtle bg-metadata/60 p-3 font-mono text-xs leading-relaxed text-ink select-all">
            {agentPrompt()}
          </p>
          <button
            type="button"
            class="primary-button min-h-8 w-full justify-center rounded-pill px-4 py-1.5 text-xs font-medium"
            onClick={() => void copy("prompt", agentPrompt())}
          >
            {isCopied("prompt") ? t("common.copied") : t("workspace.localAgentCopyPrompt")}
          </button>
        </div>
        <CopyCommandRow
          label={t("workspace.localAgentMcpUrlLabel")}
          value={mcpURL()}
          buttonLabel={isCopied("url") ? t("common.copied") : t("common.copyUrl")}
          hint={t("workspace.localAgentMcpHint")}
          onCopy={() => void copy("url", mcpURL())}
        />
        <Show when={sshCommand()}>
          {(command) => (
            <CopyCommandRow
              label={t("workspace.localAgentSshLabel")}
              value={command()}
              buttonLabel={isCopied("ssh") ? t("common.copied") : t("workspace.localAgentCopySsh")}
              hint={t("workspace.localAgentSshHint")}
              onCopy={() => void copy("ssh", command())}
            />
          )}
        </Show>
      </div>
    </SettingsDialog>
  );
}
