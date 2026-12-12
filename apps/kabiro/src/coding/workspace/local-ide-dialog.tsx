import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { localAgentPrompt, workspaceSSHCommand } from "#domain/workspace";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { getSSHGatewayInfo } from "../../platform/server-functions/access";
import { serverCall } from "../../platform/server-functions/result";

export type LocalConnectTarget = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  label?: string | undefined;
};

export function LocalIDEDialog(props: {
  open: boolean;
  target?: LocalConnectTarget | undefined;
  onClose: () => void;
}) {
  const [copiedKey, setCopiedKey] = createSignal<"prompt" | "url" | "ssh" | undefined>(undefined);
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCopyResetTimer = () => {
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer);
      copyResetTimer = undefined;
    }
  };
  onCleanup(clearCopyResetTimer);

  const sshInfoQuery = createLiveQuery<{ enabled: boolean; host: string; port: number }, true>({
    scope: () => (props.open ? true : undefined),
    readSource: () => null,
    staleCacheKey: () => "ssh:gateway-info",
    fetch: async (_scope, signal) =>
      serverCall(getSSHGatewayInfo({ ...(signal ? { signal } : {}), data: [] })).catch(() => ({
        enabled: false,
        host: "",
        port: 2222,
      })),
    fallbackError: "",
  });

  createChangeEffect(
    () => props.open,
    (open) => {
      if (open) {
        clearCopyResetTimer();
        setCopiedKey(undefined);
      }
    },
  );

  const origin = () =>
    typeof window !== "undefined" ? window.location.origin : "https://kabiro.local";

  const subtitle = createMemo(
    () => props.target?.ticketTitle?.trim() || props.target?.label?.trim() || undefined,
  );

  const mcpURL = () => `${origin()}/api/mcp`;

  const sshCommand = createMemo(() => {
    const info = sshInfoQuery.data();
    const workspaceID = props.target?.workspaceID?.trim();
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
    await navigator.clipboard.writeText(value);
    clearCopyResetTimer();
    setCopiedKey(key);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = undefined;
      if (copiedKey() === key) setCopiedKey(undefined);
    }, 1800);
  }

  return (
    <SettingsDialog
      open={props.open}
      title={t("workspace.localAgentTitle")}
      subtitle={subtitle()}
      onClose={props.onClose}
      footer={
        <button type="button" class="quiet-button" onClick={props.onClose}>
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
            {copiedKey() === "prompt"
              ? t("workspace.localAgentPromptCopied")
              : t("workspace.localAgentCopyPrompt")}
          </button>
        </div>

        <div class="grid min-w-0 gap-1.5 border-t border-line-subtle pt-3.5">
          <span class="text-xs font-medium text-ink">{t("workspace.localAgentMcpUrlLabel")}</span>
          <div class="flex min-w-0 items-center justify-between gap-2 rounded-md border border-line-subtle bg-metadata/60 px-3 py-1.5">
            <code class="min-w-0 flex-1 truncate font-mono text-xs text-ink">{mcpURL()}</code>
            <button
              type="button"
              class="workspace-action min-h-7 flex-none rounded-pill border border-line-default bg-card px-3 py-0.5 text-xs font-medium text-ink hover:bg-card-hover"
              onClick={() => void copy("url", mcpURL())}
            >
              {copiedKey() === "url"
                ? t("workspace.localAgentCopied")
                : t("workspace.localAgentCopyUrl")}
            </button>
          </div>
          <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("workspace.localAgentMcpHint")}
          </p>
        </div>

        <Show when={sshCommand()}>
          {(command) => (
            <div class="grid min-w-0 gap-1.5 border-t border-line-subtle pt-3.5">
              <span class="text-xs font-medium text-ink">{t("workspace.localAgentSshLabel")}</span>
              <div class="flex min-w-0 items-center justify-between gap-2 rounded-md border border-line-subtle bg-metadata/60 px-3 py-1.5">
                <code class="min-w-0 flex-1 truncate font-mono text-xs text-ink">{command()}</code>
                <button
                  type="button"
                  class="workspace-action min-h-7 flex-none rounded-pill border border-line-default bg-card px-3 py-0.5 text-xs font-medium text-ink hover:bg-card-hover"
                  onClick={() => void copy("ssh", command())}
                >
                  {copiedKey() === "ssh"
                    ? t("workspace.localAgentCopied")
                    : t("workspace.localAgentCopySsh")}
                </button>
              </div>
              <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
                {t("workspace.localAgentSshHint")}
              </p>
            </div>
          )}
        </Show>
      </div>
    </SettingsDialog>
  );
}
