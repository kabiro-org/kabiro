import { For, Show } from "solid-js";
import { monitoringSourceAvailable } from "#domain/monitoring";
import {
  type LibraryCoverKey,
  type MCPChoice,
  type MCPDefinition,
  type MCPRole,
  resolveMCPChoice,
} from "#domain/skills-and-mcp";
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
import { LibraryCoverPicker } from "../library-covers/picker";
import {
  cover,
  localizedMCPState,
  type MCPDetailState,
  type MCPEntry,
  type MCPScope,
} from "./library-state";

export function MCPLibraryDetail(props: {
  item: MCPEntry;
  scope: MCPScope;
  choices: MCPChoice[];
  projectId: string | undefined;
  projectName: string | undefined;
  monitoringSetup: boolean;
  busy: boolean;
  setupBlocked: boolean;
  hasDraft: boolean;
  detail: MCPDetailState;
  setDetail: (updater: (prev: MCPDetailState) => MCPDetailState) => void;
  mutate: (run: () => Promise<unknown>, notice: string) => Promise<boolean>;
  onHeadingRef: (el: HTMLHeadingElement) => void;
  onClose: () => void;
  onEdit: (content: MCPDefinition, item: MCPEntry) => void;
  onUseForInput: (connectionId: string) => void;
}) {
  const latest = () => props.item.current;
  const conn = () => props.item.connection;
  const isReady = () => conn()?.state === "ready";
  const hasProjectGrant = () => Boolean(conn()?.projectGrants.includes(props.projectId ?? ""));
  const needsGrant = () =>
    props.scope !== "system" &&
    props.item.scope === "system" &&
    Boolean(props.projectId) &&
    !hasProjectGrant();

  function connect() {
    if (props.setupBlocked) return;
    const rev = latest();
    props.setDetail((prev) => ({ ...prev, authorizationUrl: undefined }));
    void props.mutate(async () => {
      const result = await connectMCP({
        data: [
          props.item.id,
          {
            commandId: crypto.randomUUID(),
            revisionId: rev.id,
            expectedVersion: conn()?.version ?? 0,
            ...(rev.content.authentication === "bearer" ? { token: props.detail.token } : {}),
          },
        ],
      });
      props.setDetail(() => ({
        token: "",
        allowed: [],
        ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      }));
    }, "Connected. Finish sign-in if prompted.");
  }

  function saveAllowlist() {
    const current = conn();
    if (!current) return;
    const allowed = props.detail.allowed;
    void props.mutate(
      () =>
        reviewMCPAccess({
          data: [
            props.item.id,
            {
              expectedVersion: current.version,
              tools: current.tools
                .filter((tool) => allowed.includes(tool.name))
                .map(({ name, digest }) => ({ name, digest })),
            },
          ],
        }),
      "Enabled tools updated.",
    );
  }

  function toggleGrant() {
    const current = conn();
    const pid = props.projectId;
    if (!current || !pid) return;
    void props.mutate(
      () =>
        grantMCPProject({
          data: [
            props.item.id,
            { projectId: pid, expectedVersion: current.version, enabled: !hasProjectGrant() },
          ],
        }),
      "Project connection access updated.",
    );
  }

  function choose(role: MCPRole, state: MCPChoice["state"]) {
    const rev = latest();
    const current = props.choices.find(
      (c) => c.libraryId === props.item.id && c.role === role && c.scope === props.scope,
    );
    void props.mutate(
      () =>
        saveMCPChoice({
          data: [
            {
              libraryId: props.item.id,
              revisionId: rev.id,
              scope: props.scope,
              role,
              state,
              expectedVersion: current?.version ?? 0,
              ...(props.scope !== "system" && props.projectId
                ? { projectId: props.projectId }
                : {}),
            },
          ],
        }),
      "MCP choice saved for new work.",
    );
  }

  return (
    <LibraryDetailShell
      variant="mcp"
      ariaLabel={t("settingsOps.mcpDetailAria")}
      actionsLabel={t("settingsOps.mcpActionsAria")}
      coverSrc={cover(latest().content.provider, props.item.cover)}
      title={latest().content.name}
      description={latest().content.description}
      origin={t("settingsOps.mcpDetailOrigin", {
        scope: localizedLibraryScope(props.item.scope, "personal"),
        version: latest().revision,
      })}
      onClose={props.onClose}
      onHeading={props.onHeadingRef}
      canEdit={props.item.editable && (!props.monitoringSetup || props.item.scope === "project")}
      editLabel={t("settingsOps.mcpEditDefinition")}
      editDisabled={props.busy || props.setupBlocked || props.hasDraft}
      onEdit={() => props.onEdit(latest().content, props.item)}
    >
      <Show when={props.item.editable && !props.setupBlocked}>
        <LibraryCoverPicker
          kind="mcp"
          cover={props.item.cover}
          busy={props.busy}
          onSave={(key: LibraryCoverKey, expectedVersion: number) =>
            props.mutate(
              () => saveMCPCover({ data: [{ libraryId: props.item.id, key, expectedVersion }] }),
              "Cover saved.",
            )
          }
        />
      </Show>

      <section
        class="mcp-connection mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
        aria-label={t("settingsOps.mcpConnectionAria")}
      >
        <h4>{localizedMCPState(conn()?.state)}</h4>
        <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
          {latest().content.endpoint}
        </p>
        <Show when={props.item.editable} fallback={<p>{t("settingsOps.mcpAskManagerHelp")}</p>}>
          <Show when={latest().content.authentication === "bearer"}>
            <label>
              {t("settingsOps.mcpReadOnlyTokenLabel")}
              <Input
                type="password"
                autocomplete="off"
                value={props.detail.token}
                onValueChange={(token) => props.setDetail((prev) => ({ ...prev, token }))}
              />
            </label>
          </Show>
          <div class="mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto">
            <button
              type="button"
              class={props.monitoringSetup && isReady() ? "quiet-button" : "primary-button"}
              disabled={props.busy || props.setupBlocked}
              onClick={connect}
            >
              {conn() ? t("settingsOps.mcpReconnectBtn") : t("settingsOps.mcpConnectBtn")}
            </button>
            <Show when={conn() && conn()?.state !== "revoked"}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy || props.setupBlocked}
                onClick={() =>
                  void props.mutate(
                    () => disconnectMCP({ data: [props.item.id] }),
                    "Connection disconnected.",
                  )
                }
              >
                {t("settingsOps.mcpDisconnectBtn")}
              </button>
            </Show>
            <Show when={props.item.scope === "system" && conn() && props.projectId}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy || props.setupBlocked || (!isReady() && !hasProjectGrant())}
                onClick={toggleGrant}
              >
                {hasProjectGrant()
                  ? t("settingsOps.mcpRevokeProjectAccess")
                  : t("settingsOps.mcpGrantProjectAccess")}
              </button>
            </Show>
          </div>
          <Show when={props.detail.authorizationUrl}>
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
          <Show when={conn()?.state === "authorizing"}>
            <p>{t("settingsOps.mcpFinishSignInHint")}</p>
          </Show>
        </Show>
      </section>

      <Show when={props.monitoringSetup}>
        <section
          class="mcp-monitoring-next mx-auto mt-5 grid max-w-[65ch] gap-3 border-t border-line-subtle py-4 [&>button]:justify-self-start"
          aria-label={t("settingsOps.mcpMonitoringNextAria")}
        >
          <h4>{t("settingsOps.mcpMonitoringNextTitle")}</h4>
          <p>{t("settingsOps.mcpMonitoringNextDesc")}</p>
          <button
            type="button"
            class="primary-button"
            disabled={
              props.busy ||
              props.setupBlocked ||
              !monitoringSourceAvailable(props.item, props.projectId ?? "")
            }
            onClick={() => props.onUseForInput(props.item.id)}
          >
            {t("settingsOps.mcpUseForInputBtn")}
          </button>
        </section>
      </Show>

      <section
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4 [&[hidden]]:hidden!"
        aria-label={t("settingsOps.mcpAvailabilityAria")}
        hidden={props.monitoringSetup}
      >
        <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
        <Show when={!props.projectId && props.scope !== "system"}>
          <p>{t("settingsOps.mcpSelectProjectHint")}</p>
        </Show>
        <For each={latest().content.roles}>
          {(role) => {
            const effective = () => resolveMCPChoice(props.choices, props.item.id, role);
            const own = () =>
              props.choices.find(
                (c) => c.libraryId === props.item.id && c.role === role && c.scope === props.scope,
              );
            const locked = () =>
              effective()?.state === "required" && effective()?.scope !== props.scope;
            const blocked = () => !isReady() || needsGrant();
            return (
              <LibraryAvailabilitySelect
                label={t("settingsOps.mcpRoleChoiceLabel", { role: localizedLibraryRole(role) })}
                ariaLabel={t("settingsOps.skillsChoiceAria", {
                  name: latest().content.name,
                  role: localizedLibraryRole(role),
                })}
                disabled={props.busy || locked() || (!props.projectId && props.scope !== "system")}
                value={own()?.state ?? "inherit"}
                options={[
                  { value: "inherit", label: t("settingsOps.mcpOptionInherit") },
                  { value: "enable", label: t("settingsOps.optionEnable"), disabled: blocked() },
                  { value: "disable", label: t("settingsOps.optionDisable") },
                  ...(props.scope !== "personal"
                    ? [
                        {
                          value: "required",
                          label: t("settingsOps.optionRequired"),
                          disabled: blocked(),
                        },
                      ]
                    : []),
                ]}
                onChange={(value) => choose(role, value as MCPChoice["state"])}
                below={
                  <Show when={blocked()}>
                    <small>
                      {!isReady()
                        ? t("settingsOps.mcpActivationNeedReady")
                        : t("settingsOps.mcpActivationNeedProjectGrant")}
                    </small>
                  </Show>
                }
              />
            );
          }}
        </For>
      </section>

      <Show when={props.item.editable && isReady() && Boolean(conn()?.tools.length)}>
        <details class="mcp-tool-review mx-auto mt-5 w-full max-w-[65ch]">
          <summary class="cursor-pointer py-2 text-sm font-medium text-ink">
            {t("settingsOps.mcpToolsTitle")} ({props.detail.allowed.length}/{conn()?.tools.length})
          </summary>
          <div class="mt-2 grid gap-2">
            <For each={conn()?.tools} keyed={(tool) => tool.name}>
              {(tool) => (
                <label class="mcp-checkbox flex! min-h-9 items-center gap-2 border-b border-line-subtle py-1.5 text-sm">
                  <Checkbox
                    checked={props.detail.allowed.includes(tool().name)}
                    onCheckedChange={(checked) =>
                      props.setDetail((prev) => ({
                        ...prev,
                        allowed:
                          checked === true
                            ? [...new Set([...prev.allowed, tool().name])]
                            : prev.allowed.filter((n) => n !== tool().name),
                      }))
                    }
                  />
                  <span class="min-w-0 flex-1">
                    <span class="font-mono text-xs">{tool().name}</span>
                    <Show when={tool().description}>
                      <small class="block text-ink-muted">{tool().description}</small>
                    </Show>
                  </span>
                </label>
              )}
            </For>
            <button
              type="button"
              class="quiet-button justify-self-start"
              disabled={props.busy || props.setupBlocked || !props.detail.allowed.length}
              onClick={saveAllowlist}
            >
              {t("settingsOps.mcpSaveToolsBtn")}
            </button>
          </div>
        </details>
      </Show>
    </LibraryDetailShell>
  );
}
