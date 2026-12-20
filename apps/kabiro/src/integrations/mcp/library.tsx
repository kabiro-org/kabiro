import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  type LibraryCoverKey,
  libraryCoverURL,
  type MCPChoice,
  type MCPDefinition,
  type MCPLibraryEntry,
  type MCPLibraryView,
  type MCPRole,
  mcpSaveContent,
  recommendedMCPs,
} from "#domain/skills-and-mcp";
import {
  createLibraryMutator,
  type LibraryScope,
  LibraryScopeField,
  libraryChoiceOptions,
} from "../../agents/skills/library-ui";
import { formatPlural, t } from "../../app/i18n/client";
import { createLiveQuery, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  LIBRARY_GALLERY_CLASS,
  LIBRARY_SCREEN_CLASS,
  LibraryAvailabilitySelect,
  LibraryBrowserShell,
  LibraryCoverCard,
  LibraryDetailShell,
  LibraryFilterSelect,
  LibraryHeader,
  LibraryRoleFieldset,
  LibraryStatusFooter,
  libraryAvailabilityHeading,
  libraryScopeOptions,
  localizedLibraryRole,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import {
  connectMCP,
  disconnectMCP,
  getMCPLibrary,
  grantMCPProject,
  reviewMCPAccess,
  saveMCPChoice,
  saveMCPCover,
  saveMCPDefinition,
} from "../../platform/server-functions/integrations";
import { createSettingsAction } from "../../shared/settings-action";

type MCPDetailState = { token: string; allowed: string[]; authorizationUrl?: string | undefined };
type MCPDraft = {
  content: MCPDefinition;
  scope: LibraryScope;
  projectId?: string;
  projectName?: string;
  entry?: MCPLibraryEntry;
};

const RECOMMENDED_DESC_KEYS = {
  sentry: "settingsOps.mcpRecommendedDescSentry",
  datadog: "settingsOps.mcpRecommendedDescDatadog",
} as const;
const STATE_LABEL_KEYS = {
  authorizing: "settingsOps.mcpStateAuthorizing",
  ready: "settingsOps.mcpStateReady",
  reconnect: "settingsOps.mcpStateReconnect",
  revoked: "settingsOps.mcpStateRevoked",
} as const;
const ACTIONS_CLASS =
  "mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto";

const cover = (provider: string, coverKey?: LibraryCoverKey | null) =>
  coverKey
    ? libraryCoverURL(coverKey, "mcp")
    : `/art/mcp/${provider === "sentry" || provider === "datadog" ? provider : "custom"}.webp`;
const endpointHost = (endpoint: string | undefined) => (endpoint ? new URL(endpoint).host : "");
const localizedMCPState = (state: string | undefined) =>
  t(
    state && state in STATE_LABEL_KEYS
      ? STATE_LABEL_KEYS[state as keyof typeof STATE_LABEL_KEYS]
      : "settingsOps.mcpStateDisconnected",
  );

function MCPDetailView(props: {
  item: MCPLibraryEntry;
  scope: LibraryScope;
  choices: MCPChoice[];
  projectId: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  hasDraft: boolean;
  detail: MCPDetailState;
  setDetail: (updater: (prev: MCPDetailState) => MCPDetailState) => void;
  mutate: (run: () => Promise<unknown>, notice: string) => Promise<boolean>;
  onClose: () => void;
  onEdit: (content: MCPDefinition, item: MCPLibraryEntry) => void;
}) {
  const latest = () => props.item.current;
  const conn = () => props.item.connection;
  const isReady = () => conn()?.state === "ready";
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
    props.setDetail((prev) => ({ ...prev, authorizationUrl: undefined }));
    void props.mutate(async () => {
      const result = await connectMCP({
        data: {
          id: props.item.id,
          input: {
            commandId: crypto.randomUUID(),
            revisionId: rev.id,
            expectedVersion: conn()?.version ?? 0,
            ...(rev.content.authentication === "bearer" ? { token: props.detail.token } : {}),
          },
        },
      });
      props.setDetail(() => ({
        token: "",
        allowed: [],
        ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      }));
    }, "Connected. Finish sign-in if prompted.");
  };

  const choose = (role: MCPRole, state: MCPChoice["state"]) =>
    void props.mutate(
      () =>
        saveMCPChoice({
          data: {
            libraryId: props.item.id,
            revisionId: latest().id,
            scope: props.scope,
            role,
            state,
            expectedVersion: ownChoice(role)?.version ?? 0,
            ...(props.scope !== "system" && props.projectId ? { projectId: props.projectId } : {}),
          },
        }),
      "MCP choice saved for new work.",
    );

  return (
    <LibraryDetailShell
      variant="mcp"
      ariaLabel={t("settingsOps.mcpDetailAria")}
      actionsLabel={t("settingsOps.mcpActionsAria")}
      coverSrc={cover(latest().content.provider, props.item.coverKey)}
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
          <div class={ACTIONS_CLASS}>
            <button type="button" class="primary-button" disabled={props.busy} onClick={connect}>
              {conn() ? t("settingsOps.mcpReconnectBtn") : t("settingsOps.mcpConnectBtn")}
            </button>
            <Show when={conn() && conn()?.state !== "revoked"}>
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
            </Show>
            <Show when={props.item.scope === "system" && conn() && props.projectId}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy || (!isReady() && !hasGrant())}
                onClick={() => {
                  const current = conn();
                  if (!current || !props.projectId) return;
                  void props.mutate(
                    () =>
                      grantMCPProject({
                        data: {
                          id: props.item.id,
                          input: {
                            projectId: props.projectId as string,
                            expectedVersion: current.version,
                            enabled: !hasGrant(),
                          },
                        },
                      }),
                    "Project connection access updated.",
                  );
                }}
              >
                {t(
                  hasGrant()
                    ? "settingsOps.mcpRevokeProjectAccess"
                    : "settingsOps.mcpGrantProjectAccess",
                )}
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

      <section
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4"
        aria-label={t("settingsOps.mcpAvailabilityAria")}
      >
        <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
        <Show when={!props.projectId && props.scope !== "system"}>
          <p>{t("settingsOps.mcpSelectProjectHint")}</p>
        </Show>
        <For each={latest().content.roles}>
          {(role) => {
            const effective = () => resolveScopedChoice(props.choices, props.item.id, role);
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
                value={ownChoice(role)?.state ?? "inherit"}
                options={libraryChoiceOptions(
                  props.scope,
                  t("settingsOps.mcpOptionInherit"),
                  blocked(),
                )}
                onChange={(value) => choose(role, value as MCPChoice["state"])}
                below={
                  <Show when={blocked()}>
                    <small>
                      {t(
                        !isReady()
                          ? "settingsOps.mcpActivationNeedReady"
                          : "settingsOps.mcpActivationNeedProjectGrant",
                      )}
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
              disabled={props.busy || !props.detail.allowed.length}
              onClick={() => {
                const current = conn();
                if (!current) return;
                void props.mutate(
                  () =>
                    reviewMCPAccess({
                      data: {
                        id: props.item.id,
                        input: { expectedVersion: current.version, tools: props.detail.allowed },
                      },
                    }),
                  "Enabled tools updated.",
                );
              }}
            >
              {t("settingsOps.mcpSaveToolsBtn")}
            </button>
          </div>
        </details>
      </Show>
    </LibraryDetailShell>
  );
}

export function MCPLibrary(props: {
  active?: boolean | undefined;
  navigation?: JSX.Element;
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
}) {
  const [scope, setScope] = createSignal<LibraryScope>("personal");
  const [query, setQuery] = createSignal("");
  const [owner, setOwner] = createSignal("all");
  const [workType, setWorkType] = createSignal("all");
  const [filters, setFilters] = createSignal(false);
  const [selected, setSelected] = createSignal<string | undefined>();
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [draft, setDraft] = createSignal<MCPDraft | null>(null);
  const [detail, setDetail] = createSignal<MCPDetailState>({ token: "", allowed: [] });
  const action = createSettingsAction({ fallbackError: "The MCP action failed. Try again." });

  let lastSyncedView: MCPLibraryView | undefined;
  const libraryQuery = createLiveQuery<MCPLibraryView, string | null>({
    scope: createMemo(() => (props.active === false ? undefined : (props.projectId ?? null))),
    readSource: (projectId) => {
      const resourceId = projectId ?? SYSTEM_SCOPE_PROJECT_ID;
      return { projectId: resourceId, scope: "sources", resourceId };
    },
    fetch: (projectId, signal) =>
      getMCPLibrary({ data: projectId ? { projectId } : undefined, ...(signal ? { signal } : {}) }),
    fallbackError: "Could not load connections.",
    staleCacheKey: (projectId) => `mcp:library:${projectId ?? "system"}`,
    shouldRefresh: () => !untrack(() => action.busy() || Boolean(action.error())),
    onSuccess: (result) => {
      const id = untrack(selected);
      const prev = lastSyncedView?.entries.find((item) => item.id === id);
      const next = result.entries.find((item) => item.id === id);
      lastSyncedView = result;
      const changed =
        prev &&
        (prev.current.id !== next?.current.id ||
          prev.connection?.version !== next?.connection?.version ||
          prev.connection?.state !== next?.connection?.state);
      setDetail((cur) => ({
        token: cur.token,
        allowed: changed ? (next?.connection?.allowedTools ?? []) : cur.allowed,
        ...(next?.connection?.state === "authorizing" && cur.authorizationUrl
          ? { authorizationUrl: cur.authorizationUrl }
          : {}),
      }));
      const curScope = untrack(scope);
      if (
        (curScope === "system" && !result.canManageSystem) ||
        (curScope === "project" && !result.canManageProject)
      )
        setScope("personal");
    },
  });
  const view = libraryQuery.data;
  lastSyncedView = untrack(view);
  const mutate = createLibraryMutator(action, () => libraryQuery.reload());

  const editor = () => editorOpen() && Boolean(draft());
  const activeFilters = () => (owner() !== "all" ? 1 : 0) + (workType() !== "all" ? 1 : 0);
  const entry = createMemo(() => view()?.entries.find((item) => item.id === selected()));
  const entries = createMemo(() => {
    const q = query().toLowerCase();
    return (view()?.entries ?? []).filter((item) => {
      const { content } = item.current;
      return (
        `${content.name} ${content.description} ${content.endpoint}`.toLowerCase().includes(q) &&
        (owner() === "all" || item.scope === owner()) &&
        (workType() === "all" || content.roles.includes(workType() as MCPRole)) &&
        (scope() === "personal" || item.scope !== "personal")
      );
    });
  });
  const scopeOptions = createMemo(() =>
    libraryScopeOptions({
      canManageProject: Boolean(view()?.canManageProject),
      canManageSystem: Boolean(view()?.canManageSystem),
      projectName: props.projectName,
      fallbackProjectLabel: t("common.project"),
      personalLabel: t("settingsOps.mcpScopePersonalLabel"),
      personalHint: t("settingsOps.mcpScopePersonalHint"),
      systemHint: t("settingsOps.mcpScopeSystemHint"),
    }),
  );

  const patchDraftContent = (value: Partial<MCPDefinition>) =>
    setDraft((prev) => (prev ? { ...prev, content: { ...prev.content, ...value } } : prev));
  const clearFilters = () => {
    setQuery("");
    setOwner("all");
    setWorkType("all");
  };

  async function saveDraft(event: SubmitEvent) {
    event.preventDefault();
    const cur = draft();
    if (!cur) return;
    const parsed = mcpSaveContent.safeParse(cur.content);
    if (!parsed.success)
      return void action.setError(parsed.error.issues[0]?.message ?? "Check the MCP definition");
    const libraryId = cur.entry?.id ?? crypto.randomUUID();
    await mutate(async () => {
      await saveMCPDefinition({
        data: {
          libraryId,
          revisionId: crypto.randomUUID(),
          expectedRevision: cur.entry?.current.revision ?? 0,
          scope: cur.scope,
          ...(cur.scope === "project" && cur.projectId ? { projectId: cur.projectId } : {}),
          content: parsed.data,
        },
      });
      setDraft(null);
      setEditorOpen(false);
      setSelected(libraryId);
      setScope(cur.scope);
      setDetail((prev) => ({ ...prev, allowed: [] }));
    }, "MCP definition saved. Connect it before enabling.");
  }

  onSettled(() => {
    const onReturn = () => {
      if (
        props.active !== false &&
        entry()?.connection?.state === "authorizing" &&
        document.visibilityState === "visible" &&
        !action.busy() &&
        !libraryQuery.loading()
      )
        void libraryQuery.reload();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  });

  function edit(content?: MCPDefinition, item?: MCPLibraryEntry) {
    setDraft(
      (prev) =>
        prev ?? {
          content: content ?? {
            name: "",
            description: "",
            endpoint: "",
            provider: "custom",
            authentication: "oauth",
            roles: ["planning", "build"],
          },
          scope: item?.scope ?? scope(),
          ...(props.projectId ? { projectId: props.projectId } : {}),
          ...(props.projectName ? { projectName: props.projectName } : {}),
          ...(item ? { entry: item } : {}),
        },
    );
    setEditorOpen(true);
  }

  return (
    <div
      class="skill-library mcp-library @container/skill-library [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:grid [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:min-w-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:gap-2 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:border-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:p-0 [&_legend]:mb-2 [&_legend]:font-medium"
      data-detail={entry() ? "true" : "false"}
    >
      <LibraryHeader
        title={t("common.mcpConnections")}
        count={
          view()
            ? formatPlural(entries().length, {
                one: "settingsOps.mcpSourcesCountOne",
                other: "settingsOps.mcpSourcesCountOther",
              })
            : ""
        }
        hidden={Boolean(entry()) || editor()}
        subtitle={t("settingsOps.mcpHeaderSubtitle")}
        actionsLabel={t("settingsOps.mcpLibraryActionsAria")}
        navigation={props.navigation}
        actions={
          <button
            type="button"
            class="workspace-action"
            data-primary="true"
            disabled={action.busy()}
            onClick={() => edit()}
          >
            {t(draft() ? "settingsOps.resumeDraft" : "settingsOps.mcpAddBtn")}
          </button>
        }
        searchLabel={t("settingsOps.mcpSearchAria")}
        searchPlaceholder={t("settingsOps.mcpSearchPlaceholder")}
        query={query()}
        onQuery={setQuery}
        filtersOpen={filters()}
        onFiltersOpen={setFilters}
        filterCount={activeFilters()}
        owner={owner()}
        onOwner={setOwner}
        includePersonalOwner
        workType={workType()}
        onWorkType={setWorkType}
        extraFilters={
          <Show when={query() || activeFilters()}>
            <button type="button" class="quiet-button" onClick={clearFilters}>
              {t("common.clearFilters")}
            </button>
          </Show>
        }
      />
      <LibraryStatusFooter
        statusText={libraryQuery.loading() ? t("common.loadingConnections") : action.notice()}
        errorText={libraryQuery.error() || undefined}
        actionError={action.error() || undefined}
        retryLabel={t("common.retryLoading")}
        retryDisabled={libraryQuery.loading() || action.busy()}
        onRetry={() => void libraryQuery.reload()}
      />
      <div class={LIBRARY_SCREEN_CLASS} hidden={!editor()}>
        <Show when={draft()}>
          {(current) => (
            <form
              class="skill-editor mcp-editor grid max-w-[680px] gap-3"
              onSubmit={(e) => void saveDraft(e)}
            >
              <button
                type="button"
                class="quiet-button skill-back mb-4 inline-flex items-center justify-self-start gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
                onClick={() => setEditorOpen(false)}
              >
                <Icon name="chevron" />
                {t("settingsOps.backToLibrary")}
              </button>
              <h3>
                {t(
                  current().entry
                    ? "settingsOps.mcpEditorEditTitle"
                    : "settingsOps.mcpEditorAddTitle",
                )}
              </h3>
              <p>{t("settingsOps.mcpEditorDefaultDesc")}</p>
              <Show when={current().scope === "project" && current().projectId !== props.projectId}>
                <p>
                  {t("settingsOps.mcpEditorDraftWrongProject", {
                    project: current().projectName ?? t("settingsOps.mcpEditorOriginalProject"),
                  })}
                </p>
              </Show>
              <label>
                {t("common.name")}
                <Input
                  required
                  maxlength={100}
                  value={current().content.name}
                  onValueChange={(name) => patchDraftContent({ name })}
                />
              </label>
              <label>
                {t("settingsOps.fieldWhenToUse")}
                <Textarea
                  rows={3}
                  maxlength={2000}
                  value={current().content.description}
                  onValueChange={(description) => patchDraftContent({ description })}
                />
              </label>
              <label>
                {t("settingsOps.mcpEditorEndpointLabel")}
                <Input
                  required
                  type="url"
                  placeholder="https://example.com/mcp"
                  value={current().content.endpoint}
                  onValueChange={(endpoint) => patchDraftContent({ endpoint })}
                />
              </label>
              <p class="skill-help mt-4 text-ink-muted">{t("settingsOps.mcpEditorEndpointHelp")}</p>
              <LibraryFilterSelect
                label={t("settingsOps.mcpEditorAuthLabel")}
                value={current().content.authentication}
                options={[
                  { value: "oauth", label: t("settingsOps.mcpEditorAuthOAuth") },
                  { value: "bearer", label: t("settingsOps.mcpReadOnlyTokenLabel") },
                  { value: "none", label: t("settingsOps.mcpEditorAuthNone") },
                ]}
                onChange={(value) =>
                  patchDraftContent({ authentication: value as MCPDefinition["authentication"] })
                }
              />
              <LibraryRoleFieldset
                legend={t("settingsOps.mcpEditorAvailableFor")}
                roles={current().content.roles}
                labelClass="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center"
                onChange={(roles) => patchDraftContent({ roles })}
              />
              <LibraryScopeField
                label={t("settingsOps.mcpEditorSaveIn")}
                value={current().scope}
                disabled={Boolean(current().entry)}
                canManageProject={Boolean(view()?.canManageProject)}
                canManageSystem={Boolean(view()?.canManageSystem)}
                hasProject={Boolean(current().projectId)}
                personalLabel={t("settingsOps.skillsPersonalLibrary")}
                projectLabel={t("settingsOps.skillsScopeLibrary", {
                  scope: current().projectName ?? t("common.project"),
                })}
                systemLabel={t("settingsOps.mcpEditorKabiroLibrary")}
                onChange={(next) => setDraft((prev) => (prev ? { ...prev, scope: next } : prev))}
              />
              <div class={ACTIONS_CLASS}>
                <button type="submit" class="primary-button" disabled={action.busy()}>
                  {t("settingsOps.mcpEditorSaveDefinition")}
                </button>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={action.busy()}
                  onClick={() => {
                    setDraft(null);
                    setEditorOpen(false);
                    action.clearError();
                  }}
                >
                  {t("settingsOps.discardDraft")}
                </button>
              </div>
            </form>
          )}
        </Show>
      </div>
      <LibraryBrowserShell
        variant="mcp"
        hidden={editor()}
        detailOpen={Boolean(entry())}
        scopeVisible={
          !entry() && (Boolean(view()?.canManageProject) || Boolean(view()?.canManageSystem))
        }
        scopeSkeleton={!entry() && !view() && Boolean(props.canManageHint)}
        scopeLabel={t("settingsOps.mcpScopeAria")}
        scopeOptions={scopeOptions()}
        scopeValue={scope()}
        projectName={props.projectName}
        onScopeChange={setScope}
        loaded={Boolean(view())}
        galleryAriaLabel={t("settingsOps.mcpGalleryAria")}
        showEmpty={Boolean(view()) && !entries().length && Boolean(query() || activeFilters())}
        emptyTitle={t("settingsOps.mcpEmptyTitle")}
        emptyBody={t("settingsOps.mcpEmptyBody")}
        onClearFilters={clearFilters}
        afterGallery={
          <section
            class="mcp-recommendations has-[>h3]:mt-6 [&>h3+.skill-gallery]:mt-4"
            aria-label={t("settingsOps.mcpRecommendationsAria")}
          >
            <Show when={entries().length}>
              <h3>{t("settingsOps.mcpRecommendedHeading")}</h3>
            </Show>
            <div class={LIBRARY_GALLERY_CLASS.mcp}>
              <For each={recommendedMCPs} keyed={(s) => s.endpoint}>
                {(suggestion) => (
                  <LibraryCoverCard
                    variant="mcp"
                    src={cover(suggestion().provider)}
                    title={suggestion().name}
                    subtitle={endpointHost(suggestion().endpoint)}
                    description={
                      suggestion().provider in RECOMMENDED_DESC_KEYS
                        ? t(
                            RECOMMENDED_DESC_KEYS[
                              suggestion().provider as keyof typeof RECOMMENDED_DESC_KEYS
                            ],
                          )
                        : suggestion().description
                    }
                    disabled={Boolean(draft())}
                    onClick={() => edit(suggestion())}
                  />
                )}
              </For>
            </div>
          </section>
        }
        detail={
          <Show when={entry()}>
            {(item) => (
              <MCPDetailView
                item={item()}
                scope={scope()}
                choices={view()?.choices ?? []}
                projectId={props.projectId}
                projectName={props.projectName}
                busy={action.busy()}
                hasDraft={Boolean(draft())}
                detail={detail()}
                setDetail={setDetail}
                mutate={mutate}
                onClose={() => {
                  setSelected(undefined);
                  setDetail((prev) => ({ token: "", allowed: prev.allowed }));
                }}
                onEdit={edit}
              />
            )}
          </Show>
        }
      >
        <For each={entries()} keyed={(item) => item.id}>
          {(item) => (
            <LibraryCoverCard
              variant="mcp"
              src={cover(item().current.content.provider, item().coverKey)}
              title={item().current.content.name}
              subtitle={endpointHost(item().current.content.endpoint)}
              description={item().current.content.description}
              onClick={() => {
                setFilters(false);
                setSelected(item().id);
                setDetail({ token: "", allowed: item().connection?.allowedTools ?? [] });
                action.clearError();
              }}
              footer={
                <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span
                    class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                    data-state={item().connection?.state ?? "disconnected"}
                  >
                    <Icon name="link" />
                    {localizedMCPState(item().connection?.state)}
                  </span>
                  <span>{localizedLibraryScope(item().scope, "personal")}</span>
                </div>
              }
            />
          )}
        </For>
      </LibraryBrowserShell>
    </div>
  );
}
