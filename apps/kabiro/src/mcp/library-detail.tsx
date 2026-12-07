import { createSignal, For, Show } from "solid-js";
import type { LibraryCoverKey } from "#domain/conversation/library-covers";
import {
  type MCPChoice,
  type MCPDefinition,
  type MCPRole,
  resolveMCPChoice,
} from "#domain/conversation/mcp-library";
import { monitoringSourceAvailable } from "#domain/conversation/monitoring";
import { t } from "../i18n/client";
import { LibraryCoverPicker } from "../library-covers/picker";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";
import { SettingsDialog } from "../ui/settings-dialog";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import { cover, type MCPEntry, type MCPScope } from "./library-shared";

const localizedMCPRole = (role: MCPRole) =>
  role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");

function localizedMCPScope(scope: MCPScope) {
  return scope === "personal"
    ? t("settingsOps.scopePersonal")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeKabiro");
}

function localizedMCPState(state: string | undefined) {
  switch (state ?? "disconnected") {
    case "authorizing":
      return t("settingsOps.mcpStateAuthorizing");
    case "review":
      return t("settingsOps.mcpStateReview");
    case "ready":
      return t("settingsOps.mcpStateReady");
    case "reconnect":
      return t("settingsOps.mcpStateReconnect");
    case "revoked":
      return t("settingsOps.mcpStateRevoked");
    default:
      return t("settingsOps.mcpStateDisconnected");
  }
}

function availabilityHeading(scope: MCPScope, projectName: string | undefined) {
  if (scope === "personal") {
    return projectName
      ? t("settingsOps.availabilityForYouInProject", { project: projectName })
      : t("settingsOps.availabilityForYou");
  }
  if (scope === "project") {
    return t("settingsOps.availabilityProjectDefaults", {
      project: projectName ?? t("settingsOps.scopeThisProjectLower"),
    });
  }
  return t("settingsOps.availabilityKabiroDefaults");
}

function resolveActivationBlock(
  item: MCPEntry,
  scope: MCPScope,
  projectId: string | undefined,
  latestId: string | undefined,
) {
  if (item.connection?.state !== "ready") return t("settingsOps.mcpActivationNeedReady");
  if (item.connection?.revisionId !== latestId)
    return t("settingsOps.mcpActivationNeedReviewVersion");
  if (
    scope !== "system" &&
    item.scope === "system" &&
    projectId &&
    !item.connection?.projectGrants.includes(projectId)
  )
    return t("settingsOps.mcpActivationNeedProjectGrant");
  return "";
}

function formatChoiceLabel(effective: MCPChoice | undefined, locked: boolean) {
  if (!effective) return t("settingsOps.mcpChoiceOffUntilEnabled");
  const scopeText = localizedMCPScope(effective.scope);
  if (locked) return t("settingsOps.mcpChoiceRequiredByPolicy", { scope: scopeText });
  return effective.state === "disable"
    ? t("settingsOps.mcpChoiceOffByScope", { scope: scopeText })
    : t("settingsOps.mcpChoiceEnabledByScope", { scope: scopeText });
}

function MCPRoleChoiceRow(props: {
  item: MCPEntry;
  role: MCPRole;
  scope: MCPScope;
  choices: MCPChoice[];
  projectId: string | undefined;
  busy: boolean;
  onChoose: (item: MCPEntry, role: MCPRole, state: MCPChoice["state"]) => void;
}) {
  const latest = () => props.item.revisions[0];
  const effective = () => resolveMCPChoice(props.choices, props.item.id, props.role);
  const own = () =>
    props.choices.find(
      (choice) =>
        choice.libraryId === props.item.id &&
        choice.role === props.role &&
        choice.scope === props.scope,
    );
  const locked = () => effective()?.state === "required" && effective()?.scope !== props.scope;
  const activationBlock = () =>
    resolveActivationBlock(props.item, props.scope, props.projectId, latest()?.id);
  const showUseConnected = () =>
    !locked() &&
    Boolean(effective()) &&
    effective()?.revisionId !== latest()?.id &&
    props.item.connection?.revisionId === latest()?.id &&
    props.item.connection?.state === "ready";

  return (
    <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @max-[440px]/skill-library:grid-cols-1 @max-[440px]/skill-library:justify-items-start [&>label]:col-span-full @max-[440px]/skill-library:[&>label]:w-full [&_select]:w-full [&>small]:text-xs [&>small]:text-ink-muted">
      <div class="col-span-full grid gap-1">
        <span class="text-sm font-medium">
          {t("settingsOps.mcpRoleChoiceLabel", { role: localizedMCPRole(props.role) })}
        </span>
        <ChoiceSelect
          class="w-full"
          aria-label={t("settingsOps.skillsChoiceAria", {
            name: latest()?.content.name ?? "",
            role: localizedMCPRole(props.role),
          })}
          disabled={props.busy || locked() || (!props.projectId && props.scope !== "system")}
          value={own()?.state ?? "inherit"}
          options={[
            { value: "inherit", label: t("settingsOps.mcpOptionInherit") },
            {
              value: "enable",
              label: t("settingsOps.optionEnable"),
              disabled: Boolean(activationBlock()),
            },
            { value: "disable", label: t("settingsOps.optionDisable") },
            ...(props.scope !== "personal"
              ? [
                  {
                    value: "required",
                    label: t("settingsOps.optionRequired"),
                    disabled: Boolean(activationBlock()),
                  },
                ]
              : []),
          ]}
          onChange={(value) => props.onChoose(props.item, props.role, value as MCPChoice["state"])}
        />
        <small>{formatChoiceLabel(effective(), locked())}</small>
        <Show when={activationBlock()}>
          <small>{activationBlock()}</small>
        </Show>
      </div>
      <Show when={showUseConnected()}>
        <button
          type="button"
          class="quiet-button"
          disabled={props.busy || Boolean(activationBlock())}
          onClick={() =>
            props.onChoose(
              props.item,
              props.role,
              props.scope !== "personal" && own()?.state === "required" ? "required" : "enable",
            )
          }
        >
          {t("settingsOps.mcpUseConnectedVersion", {
            version: latest()?.revision ?? "",
          })}
        </button>
      </Show>
    </div>
  );
}

function MCPToolReviewSection(props: {
  item: MCPEntry;
  busy: boolean;
  setupBlocked: boolean;
  allowed: string[];
  confirmed: boolean;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onConfirmedChange: (checked: boolean) => void;
  onApproveTools: (item: MCPEntry) => void;
}) {
  const [schemaTool, setSchemaTool] = createSignal<
    NonNullable<MCPEntry["connection"]>["tools"][number] | undefined
  >();
  return (
    <section
      class="mcp-tool-review mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
      aria-label={t("settingsOps.mcpToolReviewAria")}
    >
      <h4>{t("settingsOps.mcpStateReview")}</h4>
      <p>{t("settingsOps.mcpToolReviewDesc")}</p>
      <For each={props.item.connection?.tools}>
        {(tool) => (
          <div class="mcp-tool grid gap-1.5 border-b border-line-subtle py-3 font-normal [&>:is(span,small)]:[overflow-wrap:anywhere]">
            <label class="mcp-checkbox flex! min-h-11 items-center gap-2">
              <Checkbox
                checked={props.allowed.includes(tool.name)}
                onCheckedChange={(checked) => props.onToggleTool(tool.name, checked === true)}
              />
              {tool.name}
            </label>
            <p>{tool.description}</p>
            <small>
              {tool.readOnlyHint
                ? t("settingsOps.mcpToolDeclaresReadOnly")
                : t("settingsOps.mcpToolNoReadOnlyDeclaration")}
            </small>
            <button type="button" class="quiet-button" onClick={() => setSchemaTool(tool)}>
              {t("settingsOps.mcpInputSchema")}
            </button>
          </div>
        )}
      </For>
      <SettingsDialog
        open={Boolean(schemaTool())}
        title={
          schemaTool()
            ? t("settingsOps.mcpToolInputSchemaTitle", { tool: schemaTool()?.name ?? "" })
            : t("settingsOps.mcpInputSchema")
        }
        wide
        onClose={() => setSchemaTool(undefined)}
        footer={
          <button type="button" class="primary-button" onClick={() => setSchemaTool(undefined)}>
            {t("common.done")}
          </button>
        }
      >
        <Show when={schemaTool()}>
          {(tool) => <pre>{JSON.stringify(tool().inputSchema, null, 2)}</pre>}
        </Show>
      </SettingsDialog>
      <label class="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center">
        <Checkbox
          checked={props.confirmed}
          onCheckedChange={(checked) => props.onConfirmedChange(checked === true)}
        />
        {t("settingsOps.mcpConfirmReadOnly")}
      </label>
      <button
        type="button"
        class="primary-button"
        disabled={props.busy || props.setupBlocked || !props.confirmed || !props.allowed.length}
        onClick={() => props.onApproveTools(props.item)}
      >
        {t("settingsOps.mcpApproveReadOnlyBtn")}
      </button>
    </section>
  );
}

function MCPShareSection(props: {
  item: MCPEntry;
  projectId: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  shareTarget: "project" | "system";
  onShareTargetChange: (target: "project" | "system") => void;
  onProposeShare: (revisionId: string) => void;
}) {
  const [shareOpen, setShareOpen] = createSignal(false);
  return (
    <section class="settings-section skill-sharing mx-auto mt-5 w-full max-w-[65ch] [&>:not(summary)]:mt-3">
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <strong>{t("settingsOps.mcpShareTitle")}</strong>
            <small>{t("settingsOps.mcpShareDesc")}</small>
          </div>
          <div class="settings-row-control">
            <Show when={!shareOpen()}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy}
                onClick={() => setShareOpen(true)}
              >
                {t("settingsOps.mcpShareBtn")}
              </button>
            </Show>
          </div>
        </div>
        <Show when={shareOpen()}>
          <div class="grid gap-3 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-4">
            <p class="m-0 text-xs text-ink-muted">{t("settingsOps.mcpShareDialogBody")}</p>
            <div class="control-field">
              <span class="text-sm font-medium">{t("settingsOps.shareWith")}</span>
              <ChoiceSelect
                aria-label={t("settingsOps.shareWith")}
                value={props.projectId ? props.shareTarget : "system"}
                options={[
                  ...(props.projectId
                    ? [
                        {
                          value: "project",
                          label: props.projectName ?? t("settingsOps.scopeThisProject"),
                        },
                      ]
                    : []),
                  { value: "system", label: t("settingsOps.scopeKabiro") },
                ]}
                onChange={(value) => props.onShareTargetChange(value as "project" | "system")}
              />
            </div>
            <div class="control-actions justify-end">
              <button type="button" class="quiet-button" onClick={() => setShareOpen(false)}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                class="primary-button"
                disabled={props.busy}
                onClick={() => {
                  const revision = props.item.revisions[0];
                  if (revision) props.onProposeShare(revision.id);
                  setShareOpen(false);
                }}
              >
                {t("settingsOps.mcpProposeSharedDefinitionBtn")}
              </button>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
}

function MCPConnectionSection(props: {
  item: MCPEntry;
  monitoringSetup: boolean;
  busy: boolean;
  setupBlocked: boolean;
  token: string;
  authorization: string | undefined;
  onTokenInput: (value: string) => void;
  onConnect: () => void;
  onDisconnect: (libraryId: string) => void;
  onRefreshStatus: () => void;
}) {
  const latest = () => props.item.revisions[0];
  return (
    <section
      class="mcp-connection mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
      aria-label={t("settingsOps.mcpConnectionAria")}
    >
      <h4>{localizedMCPState(props.item.connection?.state)}</h4>
      <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
        {latest()?.content.endpoint}
      </p>
      <Show when={props.item.connection && props.item.connection?.revisionId !== latest()?.id}>
        <p>{t("settingsOps.mcpDefinitionNewerNotice")}</p>
      </Show>
      <Show when={props.item.connection && !props.monitoringSetup}>
        <p class="skill-help mt-4 text-ink-muted">
          {props.item.scope === "system"
            ? t("settingsOps.mcpReconnectHelpSystem")
            : t("settingsOps.mcpReconnectHelp")}
        </p>
      </Show>
      <Show when={props.item.editable} fallback={<p>{t("settingsOps.mcpAskManagerHelp")}</p>}>
        <Show when={latest()?.content.authentication === "bearer"}>
          <label>
            {t("settingsOps.mcpReadOnlyTokenLabel")}
            <Input
              type="password"
              autocomplete="off"
              value={props.token}
              onValueChange={props.onTokenInput}
            />
          </label>
        </Show>
        <div class="mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto">
          <button
            type="button"
            class={
              props.monitoringSetup && props.item.connection?.state === "ready"
                ? "quiet-button"
                : "primary-button"
            }
            disabled={props.busy || props.setupBlocked}
            onClick={props.onConnect}
          >
            {props.item.connection
              ? t("settingsOps.mcpReconnectBtn")
              : t("settingsOps.mcpConnectBtn")}
          </button>
          <Show when={props.item.connection && props.item.connection?.state !== "revoked"}>
            <button
              type="button"
              class="quiet-button"
              disabled={props.busy || props.setupBlocked}
              onClick={() => props.onDisconnect(props.item.id)}
            >
              {t("settingsOps.mcpDisconnectBtn")}
            </button>
          </Show>
        </div>
        <Show when={props.authorization}>
          {(url) => (
            <p>
              <a href={url()} target="_blank" rel="noopener noreferrer">
                {t("settingsOps.mcpContinueSignIn")}
              </a>{" "}
              ·{" "}
              <button type="button" class="quiet-button" onClick={props.onRefreshStatus}>
                {t("settingsOps.mcpRefreshStatus")}
              </button>
            </p>
          )}
        </Show>
        <Show when={props.item.connection?.state === "authorizing"}>
          <p>{t("settingsOps.mcpFinishSignInHint")}</p>
        </Show>
      </Show>
    </section>
  );
}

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
  token: string;
  allowed: string[];
  confirmed: boolean;
  authorization: string | undefined;
  shareTarget: "project" | "system";
  onHeadingRef: (element: HTMLHeadingElement) => void;
  onClose: () => void;
  onEdit: (content: MCPDefinition, item: MCPEntry) => void;
  onSaveCover: (
    libraryId: string,
    key: LibraryCoverKey,
    expectedVersion: number,
  ) => Promise<boolean>;
  onTokenInput: (value: string) => void;
  onConnect: () => void;
  onDisconnect: (libraryId: string) => void;
  onRefreshStatus: () => void;
  onToggleTool: (toolName: string, checked: boolean) => void;
  onConfirmedChange: (checked: boolean) => void;
  onApproveTools: (item: MCPEntry) => void;
  onToggleProjectGrant: (item: MCPEntry) => void;
  onUseForInput: (connectionId: string) => void;
  onChoose: (item: MCPEntry, role: MCPRole, state: MCPChoice["state"]) => void;
  onShareTargetChange: (target: "project" | "system") => void;
  onProposeShare: (revisionId: string) => void;
}) {
  const latest = () => props.item.revisions[0];
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const showToolReview = () =>
    props.item.editable &&
    Boolean(props.item.connection) &&
    ["review", "ready"].includes(props.item.connection?.state ?? "") &&
    (!props.monitoringSetup || props.item.connection?.state === "review");
  const hasProjectGrant = () =>
    Boolean(props.item.connection?.projectGrants.includes(props.projectId ?? ""));
  return (
    <section
      class="skill-gallery-detail min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [overflow-wrap:anywhere] [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] animate-[window-in_var(--duration-normal)_var(--ease-enter)] motion-reduce:animate-none"
      aria-label={t("settingsOps.mcpDetailAria")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !(event.target instanceof HTMLSelectElement)) {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }
      }}
    >
      <header class="skill-detail-heading mcp-detail-heading mb-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-5 @max-[680px]/skill-library:grid-cols-[160px_minmax(0,1fr)] @max-[540px]/skill-library:grid-cols-1">
        <img
          class="mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)] @max-[540px]/skill-library:w-[min(100%,240px)]"
          src={cover(latest()?.content.provider ?? "custom", props.item.cover)}
          width="768"
          height="512"
          alt=""
        />
        <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md @max-[440px]/skill-library:[&>p]:text-sm">
          <div class="workspace-heading">
            <h3
              class="workspace-heading-title w-fit max-w-full text-[32px]! leading-[var(--leading-label)] tracking-[var(--tracking-tight)] @max-[440px]/skill-library:text-2xl!"
              tabindex="-1"
              ref={props.onHeadingRef}
            >
              {latest()?.content.name}
            </h3>
            <WorkspaceActionBar label={t("settingsOps.mcpActionsAria")}>
              <button type="button" class="workspace-action" onClick={props.onClose}>
                {t("settingsOps.backToLibrary")}
              </button>
              <Show
                when={
                  props.item.editable && (!props.monitoringSetup || props.item.scope === "project")
                }
              >
                <button
                  type="button"
                  class="workspace-action"
                  data-primary="true"
                  disabled={props.busy || props.setupBlocked || props.hasDraft}
                  onClick={() => {
                    const revision = latest();
                    if (revision) props.onEdit(revision.content, props.item);
                  }}
                >
                  {t("settingsOps.mcpEditDefinition")}
                </button>
              </Show>
            </WorkspaceActionBar>
          </div>
          <p>{latest()?.content.description}</p>
          <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">
            {t("settingsOps.mcpDetailOrigin", {
              scope: localizedMCPScope(props.item.scope),
              version: latest()?.revision ?? "",
            })}
          </p>
        </div>
      </header>
      <Show when={props.item.editable && !props.setupBlocked}>
        <LibraryCoverPicker
          kind="mcp"
          cover={props.item.cover}
          busy={props.busy}
          onSave={(key, expectedVersion) => props.onSaveCover(props.item.id, key, expectedVersion)}
        />
      </Show>
      <MCPConnectionSection
        item={props.item}
        monitoringSetup={props.monitoringSetup}
        busy={props.busy}
        setupBlocked={props.setupBlocked}
        token={props.token}
        authorization={props.authorization}
        onTokenInput={props.onTokenInput}
        onConnect={props.onConnect}
        onDisconnect={props.onDisconnect}
        onRefreshStatus={props.onRefreshStatus}
      />
      <Show when={showToolReview()}>
        <MCPToolReviewSection
          item={props.item}
          busy={props.busy}
          setupBlocked={props.setupBlocked}
          allowed={props.allowed}
          confirmed={props.confirmed}
          onToggleTool={props.onToggleTool}
          onConfirmedChange={props.onConfirmedChange}
          onApproveTools={props.onApproveTools}
        />
      </Show>
      <Show
        when={
          props.item.editable &&
          props.item.scope === "system" &&
          props.item.connection &&
          props.projectId
        }
      >
        <section
          class="mcp-grants mx-auto mt-6 grid w-full max-w-[65ch] gap-3"
          aria-label={t("settingsOps.mcpProjectAccessAria")}
        >
          <h4>
            {t("settingsOps.mcpAccessForProject", {
              project: props.projectName ?? t("settingsOps.scopeThisProjectLower"),
            })}
          </h4>
          <p>{t("settingsOps.mcpGrantAccessDesc")}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={
              props.busy ||
              props.setupBlocked ||
              (props.item.connection?.state !== "ready" && !hasProjectGrant())
            }
            onClick={() => props.onToggleProjectGrant(props.item)}
          >
            {hasProjectGrant()
              ? t("settingsOps.mcpRevokeProjectAccess")
              : t("settingsOps.mcpGrantProjectAccess")}
          </button>
        </section>
      </Show>
      <Show when={props.monitoringSetup}>
        <section
          class="mcp-monitoring-next mx-auto mt-5 grid max-w-[65ch] gap-3 border-t border-line-subtle py-4 [&>button]:justify-self-start [&>p]:max-w-[65ch] [&>p]:leading-[1.6]"
          aria-label={t("settingsOps.mcpMonitoringNextAria")}
        >
          <h4>{t("settingsOps.mcpMonitoringNextTitle")}</h4>
          <Show when={props.item.connection?.state === "ready"}>
            <p>{t("settingsOps.mcpReadOnlyApproved")}</p>
          </Show>
          <p>{t("settingsOps.mcpMonitoringNextDesc")}</p>
          <Show
            when={
              !latest()?.content.roles.includes("planning") ||
              !latest()?.content.roles.includes("build")
            }
          >
            <p>{t("settingsOps.mcpMonitoringRequiresBothRoles")}</p>
          </Show>
          <Show when={props.item.scope === "system" && !hasProjectGrant()}>
            <p>{t("settingsOps.mcpMonitoringGrantFirst")}</p>
          </Show>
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
        <h4>{availabilityHeading(props.scope, props.projectName)}</h4>
        <Show when={!props.projectId && props.scope !== "system"}>
          <p>{t("settingsOps.mcpSelectProjectHint")}</p>
        </Show>
        <For each={latest()?.content.roles}>
          {(role) => (
            <MCPRoleChoiceRow
              item={props.item}
              role={role}
              scope={props.scope}
              choices={props.choices}
              projectId={props.projectId}
              busy={props.busy}
              onChoose={props.onChoose}
            />
          )}
        </For>
        <p class="skill-help mt-4 text-ink-muted">{t("settingsOps.mcpAvailabilityHelp")}</p>
      </section>
      <Show when={props.item.revisions.length > 1}>
        <section class="settings-section skill-version-history mx-auto mt-5 w-full max-w-[65ch] [&_section]:mt-3">
          <div class="settings-rows">
            <div class="settings-row">
              <div class="settings-row-copy">
                <strong>{t("settingsOps.mcpDefinitionHistoryTitle")}</strong>
                <small>
                  {t("settingsOps.mcpVersionCount", { count: props.item.revisions.length })}
                </small>
              </div>
              <div class="settings-row-control">
                <button type="button" class="quiet-button" onClick={() => setHistoryOpen(true)}>
                  {t("settingsOps.viewHistory")}
                </button>
              </div>
            </div>
          </div>
          <SettingsDialog
            open={historyOpen()}
            title={t("settingsOps.mcpDefinitionHistoryTitle")}
            wide
            onClose={() => setHistoryOpen(false)}
            footer={
              <button type="button" class="primary-button" onClick={() => setHistoryOpen(false)}>
                {t("common.done")}
              </button>
            }
          >
            <For each={props.item.revisions}>
              {(revision) => (
                <section>
                  <h4>
                    v{revision.revision} · {revision.content.name}
                  </h4>
                  <p>{revision.content.description}</p>
                  <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
                    {revision.content.endpoint}
                  </p>
                  <p>
                    {revision.content.authentication} ·{" "}
                    {revision.content.roles.map(localizedMCPRole).join(", ")}
                  </p>
                </section>
              )}
            </For>
          </SettingsDialog>
        </section>
      </Show>
      <Show
        when={
          !props.monitoringSetup && props.item.scope === "personal" && props.scope === "personal"
        }
      >
        <MCPShareSection
          item={props.item}
          projectId={props.projectId}
          projectName={props.projectName}
          busy={props.busy}
          shareTarget={props.shareTarget}
          onShareTargetChange={props.onShareTargetChange}
          onProposeShare={props.onProposeShare}
        />
      </Show>
    </section>
  );
}
