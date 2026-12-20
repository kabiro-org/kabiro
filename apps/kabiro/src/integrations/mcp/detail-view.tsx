import { createSignal, For, Show } from "solid-js";
import { resolveScopedChoice } from "#domain/schema-primitives";
import type { MCPChoice, MCPDefinition, MCPLibraryEntry, MCPRole } from "#domain/skills-and-mcp";
import { type LibraryScope, libraryChoiceOptions } from "../../agents/skills/library-ui";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import {
  LibraryAvailabilitySelect,
  LibraryDetailShell,
  libraryAvailabilityHeading,
  localizedLibraryRole,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import {
  connectMCP,
  disconnectMCP,
  grantMCPProject,
  reviewMCPAccess,
  saveMCPChoice,
  saveMCPCover,
} from "../../platform/server-functions/integrations";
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
  const [toolsOv, setToolsOv] = createSignal<{ ver: number; tools: string[] } | null>(null);
  const latest = () => props.item.current;
  const conn = () => props.item.connection;
  const isReady = () => conn()?.state === "ready";
  const allowed = () => {
    const ov = toolsOv();
    return ov && ov.ver === (conn()?.version ?? -1) ? ov.tools : (conn()?.allowedTools ?? []);
  };
  const setAllowed = (tools: string[]) => setToolsOv({ ver: conn()?.version ?? -1, tools });
  const hasGrant = () => Boolean(conn()?.projectGrants.includes(props.projectId ?? ""));
  const needsGrant = () =>
    props.scope !== "system" &&
    props.item.scope === "system" &&
    Boolean(props.projectId) &&
    !hasGrant();
  const ownChoice = (role: MCPRole) =>
    props.choices.find(
      (c) => c.libraryId === props.item.id && c.role === role && c.scope === props.scope,
    );

  const connect = () => {
    const rev = latest();
    setAuthUrl(undefined);
    void props.mutate(async () => {
      const res = await connectMCP({
        data: {
          id: props.item.id,
          input: {
            commandId: crypto.randomUUID(),
            revisionId: rev.id,
            expectedVersion: conn()?.version ?? 0,
            ...(rev.content.authentication === "bearer" ? { token: token() } : {}),
          },
        },
      });
      setToken("");
      setToolsOv(null);
      setAuthUrl(res.authorizationUrl ?? undefined);
    }, "Connected. Finish sign-in if prompted.");
  };

  const toggleGrant = () => {
    const cur = conn();
    if (!cur || !props.projectId) return;
    void props.mutate(
      () =>
        grantMCPProject({
          data: {
            id: props.item.id,
            input: {
              projectId: props.projectId as string,
              expectedVersion: cur.version,
              enabled: !hasGrant(),
            },
          },
        }),
      "Project connection access updated.",
    );
  };

  const saveRoleChoice = (role: MCPRole, state: string) =>
    void props.mutate(
      () =>
        saveMCPChoice({
          data: {
            libraryId: props.item.id,
            revisionId: latest().id,
            scope: props.scope,
            role,
            state: state as MCPChoice["state"],
            expectedVersion: ownChoice(role)?.version ?? 0,
            ...(props.scope !== "system" && props.projectId ? { projectId: props.projectId } : {}),
          },
        }),
      "MCP choice saved for new work.",
    );

  const saveTools = () => {
    const cur = conn();
    if (cur)
      void props.mutate(
        () =>
          reviewMCPAccess({
            data: { id: props.item.id, input: { expectedVersion: cur.version, tools: allowed() } },
          }),
        "Enabled tools updated.",
      );
  };

  return (
    <LibraryDetailShell
      variant="mcp"
      ariaLabel={t("settingsOps.mcpDetailAria")}
      actionsLabel={t("settingsOps.mcpActionsAria")}
      coverSrc={mcpCover(latest().content.provider, props.item.coverKey)}
      coverKey={props.item.coverKey}
      busy={props.busy}
      onSaveCover={(key) =>
        props.mutate(
          () => saveMCPCover({ data: { libraryId: props.item.id, key } }),
          "Cover updated.",
        )
      }
      title={latest().content.name}
      description={latest().content.description}
      origin={t("settingsOps.mcpDetailOrigin", {
        scope: localizedLibraryScope(props.item.scope, "personal"),
        version: latest().revision,
      })}
      onClose={props.onClose}
      canEdit={props.item.editable}
      editLabel={t("settingsOps.mcpEditDefinition")}
      editDisabled={props.busy || props.hasDraft}
      onEdit={() => props.onEdit(latest().content, props.item)}
    >
      <section
        class="mcp-connection mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
        aria-label={t("settingsOps.mcpConnectionAria")}
      >
        <h4>{mcpStateLabel(conn()?.state)}</h4>
        <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
          {latest().content.endpoint}
        </p>
        <Show when={props.item.editable} fallback={<p>{t("settingsOps.mcpAskManagerHelp")}</p>}>
          {latest().content.authentication === "bearer" && (
            <label>
              {t("settingsOps.mcpReadOnlyTokenLabel")}
              <Input type="password" autocomplete="off" value={token()} onValueChange={setToken} />
            </label>
          )}
          <div class={MCP_ACTIONS_CLASS}>
            <button type="button" class="primary-button" disabled={props.busy} onClick={connect}>
              {t(conn() ? "settingsOps.mcpReconnectBtn" : "settingsOps.mcpConnectBtn")}
            </button>
            {conn() && conn()?.state !== "revoked" && (
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy}
                onClick={() =>
                  void props.mutate(
                    () => disconnectMCP({ data: props.item.id }),
                    "Connection disconnected.",
                  )
                }
              >
                {t("settingsOps.mcpDisconnectBtn")}
              </button>
            )}
            {props.item.scope === "system" && conn() && props.projectId && (
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy || (!isReady() && !hasGrant())}
                onClick={toggleGrant}
              >
                {t(
                  hasGrant()
                    ? "settingsOps.mcpRevokeProjectAccess"
                    : "settingsOps.mcpGrantProjectAccess",
                )}
              </button>
            )}
          </div>
          <Show when={conn()?.state === "authorizing" ? authUrl() : undefined}>
            {(url) => (
              <p>
                <a href={url()} target="_blank" rel="noopener noreferrer">
                  {t("settingsOps.mcpContinueSignIn")}
                </a>{" "}
                ·{" "}
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() =>
                    void props.mutate(() => Promise.resolve(), "Connection status refreshed.")
                  }
                >
                  {t("settingsOps.mcpRefreshStatus")}
                </button>
              </p>
            )}
          </Show>
          {conn()?.state === "authorizing" && <p>{t("settingsOps.mcpFinishSignInHint")}</p>}
        </Show>
      </section>

      <section
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4"
        aria-label={t("settingsOps.mcpAvailabilityAria")}
      >
        <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
        {!props.projectId && props.scope !== "system" && (
          <p>{t("settingsOps.mcpSelectProjectHint")}</p>
        )}
        <For each={latest().content.roles}>
          {(role) => {
            const eff = () => resolveScopedChoice(props.choices, props.item.id, role);
            const locked = () => eff()?.state === "required" && eff()?.scope !== props.scope;
            const blocked = () => !isReady() || needsGrant();
            return (
              <LibraryAvailabilitySelect
                label={t("settingsOps.mcpRoleChoiceLabel", { role: localizedLibraryRole(role) })}
                ariaLabel={t("settingsOps.skillsChoiceAria", {
                  name: latest().content.name,
                  role: localizedLibraryRole(role),
                })}
                disabled={props.busy || locked() || (!props.projectId && props.scope !== "system")}
                value={ownChoice(role)?.state ?? "inherit"}
                options={libraryChoiceOptions(
                  props.scope,
                  t("settingsOps.mcpOptionInherit"),
                  blocked(),
                )}
                onChange={(v) => saveRoleChoice(role, v)}
                below={
                  blocked() && (
                    <small>
                      {t(
                        !isReady()
                          ? "settingsOps.mcpActivationNeedReady"
                          : "settingsOps.mcpActivationNeedProjectGrant",
                      )}
                    </small>
                  )
                }
              />
            );
          }}
        </For>
      </section>

      {props.item.editable && isReady() && Boolean(conn()?.tools.length) && (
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
                    {tool().description && (
                      <small class="block text-ink-muted">{tool().description}</small>
                    )}
                  </span>
                </label>
              )}
            </For>
            <button
              type="button"
              class="quiet-button justify-self-start"
              disabled={props.busy || !allowed().length}
              onClick={saveTools}
            >
              {t("settingsOps.mcpSaveToolsBtn")}
            </button>
          </div>
        </details>
      )}
    </LibraryDetailShell>
  );
}
