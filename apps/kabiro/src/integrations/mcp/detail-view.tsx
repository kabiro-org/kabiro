import { createSignal, For, Show } from "solid-js";
import type { MCPChoice, MCPDefinition, MCPLibraryEntry, MCPRole } from "#domain/skills-and-mcp";
import { LibraryAvailabilitySection, type LibraryScope } from "../../agents/skills/library-ui";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import {
  LibraryDetailShell,
  localizedLibraryRole,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { rpc } from "../../platform/rpc/client";
import { mcpCover, mcpStateLabel } from "./library-state";

export const MCP_ACTIONS_CLASS =
  "mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto";

export function MCPDetailView(props: {
  item: MCPLibraryEntry;
  scope: LibraryScope;
  choices: MCPChoice[];
  projectId: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  hasDraft: boolean;
  mutate: (run: () => Promise<unknown>, notice: string) => Promise<boolean>;
  onClose: () => void;
  onEdit: (content: MCPDefinition, item: MCPLibraryEntry) => void;
}) {
  const [token, setToken] = createSignal("");
  const [authUrl, setAuthUrl] = createSignal<string | undefined>();
  const [toolsOv, setToolsOv] = createSignal<{ key: string; tools: string[] } | null>(null);
  const content = () => props.item.current.content;
  const conn = () => props.item.connection;
  const isReady = () => conn()?.state === "ready";
  const toolsKey = () => (conn()?.allowedTools ?? []).join("\0");
  const allowed = () =>
    toolsOv()?.key === toolsKey() ? (toolsOv()?.tools ?? []) : (conn()?.allowedTools ?? []);
  const setAllowed = (tools: string[]) => setToolsOv({ key: toolsKey(), tools });
  const hasGrant = () => Boolean(conn()?.projectGrants.includes(props.projectId ?? ""));
  const blocked = () =>
    !isReady() ||
    (props.scope !== "system" &&
      props.item.scope === "system" &&
      Boolean(props.projectId) &&
      !hasGrant());
  const ownChoice = (role: MCPRole) =>
    props.choices.find(
      (c) => c.libraryId === props.item.id && c.role === role && c.scope === props.scope,
    );
  const connect = () => {
    setAuthUrl(undefined);
    void props.mutate(async () => {
      const res = await rpc.connectMCP({
        id: props.item.id,
        input: { ...(content().authentication === "bearer" && { token: token() }) },
      });
      setToken("");
      setToolsOv(null);
      setAuthUrl(res.authorizationUrl ?? undefined);
    }, "Connected. Finish sign-in if prompted.");
  };
  const toggleGrant = () =>
    conn() &&
    props.projectId &&
    void props.mutate(
      () =>
        rpc.grantMCPProject({
          id: props.item.id,
          input: { projectId: props.projectId as string, enabled: !hasGrant() },
        }),
      "Project connection access updated.",
    );

  return (
    <LibraryDetailShell
      variant="mcp"
      ariaLabel={t("settingsOps.mcpDetailAria")}
      actionsLabel={t("settingsOps.mcpActionsAria")}
      coverSrc={mcpCover(content().provider)}
      title={content().name}
      description={content().description}
      origin={t("settingsOps.mcpDetailOrigin", {
        scope: localizedLibraryScope(props.item.scope, "personal"),
        version: props.item.current.revision,
      })}
      onClose={props.onClose}
      canEdit={props.item.editable}
      editLabel={t("settingsOps.mcpEditDefinition")}
      editDisabled={props.busy || props.hasDraft}
      onEdit={() => props.onEdit(content(), props.item)}
    >
      <section
        class="mcp-connection mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
        aria-label={t("settingsOps.mcpConnectionAria")}
      >
        <h4>{mcpStateLabel(conn()?.state)}</h4>
        <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">{content().endpoint}</p>
        <Show when={props.item.editable} fallback={<p>{t("settingsOps.mcpAskManagerHelp")}</p>}>
          <Show when={content().authentication === "bearer"}>
            <label>
              {t("settingsOps.mcpReadOnlyTokenLabel")}
              <Input type="password" autocomplete="off" value={token()} onValueChange={setToken} />
            </label>
          </Show>
          <div class={MCP_ACTIONS_CLASS}>
            <Button variant="primary" size="md" disabled={props.busy} onClick={connect}>
              {t(conn() ? "settingsOps.mcpReconnectBtn" : "settingsOps.mcpConnectBtn")}
            </Button>
            <Show when={conn() && conn()?.state !== "revoked"}>
              <Button
                variant="quiet"
                size="md"
                disabled={props.busy}
                onClick={() =>
                  void props.mutate(
                    () => rpc.disconnectMCP(props.item.id),
                    "Connection disconnected.",
                  )
                }
              >
                {t("settingsOps.mcpDisconnectBtn")}
              </Button>
            </Show>
            <Show when={props.item.scope === "system" && conn() && props.projectId}>
              <Button
                variant="quiet"
                size="md"
                disabled={props.busy || (!isReady() && !hasGrant())}
                onClick={toggleGrant}
              >
                {t(
                  hasGrant()
                    ? "settingsOps.mcpRevokeProjectAccess"
                    : "settingsOps.mcpGrantProjectAccess",
                )}
              </Button>
            </Show>
          </div>
          <Show when={conn()?.state === "authorizing" ? authUrl() : undefined}>
            {(url) => (
              <p>
                <a href={url()} target="_blank" rel="noopener noreferrer">
                  {t("settingsOps.mcpContinueSignIn")}
                </a>{" "}
                ·{" "}
                <Button
                  variant="quiet"
                  size="md"
                  onClick={() =>
                    void props.mutate(() => Promise.resolve(), "Connection status refreshed.")
                  }
                >
                  {t("settingsOps.mcpRefreshStatus")}
                </Button>
              </p>
            )}
          </Show>
          <Show when={conn()?.state === "authorizing"}>
            <p>{t("settingsOps.mcpFinishSignInHint")}</p>
          </Show>
        </Show>
      </section>

      <LibraryAvailabilitySection
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4"
        ariaLabel={t("settingsOps.mcpAvailabilityAria")}
        scope={props.scope}
        projectId={props.projectId}
        projectName={props.projectName}
        selectProjectHint={t("settingsOps.mcpSelectProjectHint")}
        roles={content().roles}
        itemName={content().name}
        roleLabel={(role) =>
          t("settingsOps.mcpRoleChoiceLabel", { role: localizedLibraryRole(role) })
        }
        rowState={(role) => ({
          value: ownChoice(role)?.state ?? "inherit",
          disabled: props.busy || (!props.projectId && props.scope !== "system"),
          inheritLabel: t("settingsOps.mcpOptionInherit"),
          disableEnable: blocked(),
          below: (
            <Show when={blocked()}>
              <small>
                {t(
                  !isReady()
                    ? "settingsOps.mcpActivationNeedReady"
                    : "settingsOps.mcpActivationNeedProjectGrant",
                )}
              </small>
            </Show>
          ),
        })}
        onChoose={(role, state) =>
          void props.mutate(
            () =>
              rpc.saveMCPChoice({
                libraryId: props.item.id,
                scope: props.scope,
                role,
                state: state as MCPChoice["state"],
                ...(props.scope !== "system" && props.projectId && { projectId: props.projectId }),
              }),
            "MCP choice saved for new work.",
          )
        }
      />

      <Show when={props.item.editable && isReady() && Boolean(conn()?.tools.length)}>
        <details class="mcp-tool-review mx-auto mt-5 w-full max-w-[65ch]">
          <summary class="cursor-pointer py-2 text-sm font-medium tabular-nums text-ink">
            {t("settingsOps.mcpToolsTitle")} ({allowed().length}/{conn()?.tools.length})
          </summary>
          <div class="mt-2 grid gap-2">
            <For each={conn()?.tools} keyed={(tool) => tool.name}>
              {(tool) => (
                <label class="mcp-checkbox flex! min-h-9 items-center gap-2 border-b border-line-subtle py-1.5 text-sm">
                  <Checkbox
                    checked={allowed().includes(tool().name)}
                    onCheckedChange={(c) =>
                      setAllowed(
                        c === true
                          ? [...new Set([...allowed(), tool().name])]
                          : allowed().filter((n) => n !== tool().name),
                      )
                    }
                  />
                  <span class="min-w-0 flex-1">
                    <span class="font-mono text-xs">{tool().name}</span>
                    <Show when={tool().description}>
                      {(desc) => <small class="block text-ink-muted">{desc()}</small>}
                    </Show>
                  </span>
                </label>
              )}
            </For>
            <Button
              variant="quiet"
              size="md"
              class="justify-self-start"
              disabled={props.busy || !allowed().length}
              onClick={() =>
                conn() &&
                void props.mutate(
                  () => rpc.reviewMCPAccess({ id: props.item.id, input: { tools: allowed() } }),
                  "Enabled tools updated.",
                )
              }
            >
              {t("settingsOps.mcpSaveToolsBtn")}
            </Button>
          </div>
        </details>
      </Show>
    </LibraryDetailShell>
  );
}
