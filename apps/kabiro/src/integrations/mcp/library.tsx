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
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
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

type MCPDraft = {
  content: MCPDefinition;
  scope: LibraryScope;
  projectId?: string;
  projectName?: string;
  entry?: MCPLibraryEntry;
};

const REC_DESC = {
  sentry: "settingsOps.mcpRecommendedDescSentry",
  datadog: "settingsOps.mcpRecommendedDescDatadog",
} as const;
const STATE_KEYS = {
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
const hostOf = (ep: string | undefined) => (ep ? new URL(ep).host : "");
const mcpStateLabel = (s: string | undefined) =>
  t(
    s && s in STATE_KEYS
      ? STATE_KEYS[s as keyof typeof STATE_KEYS]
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
  mutate: (run: () => Promise<unknown>, notice: string) => Promise<boolean>;
  onClose: () => void;
  onEdit: (content: MCPDefinition, item: MCPLibraryEntry) => void;
}) {
  const [token, setToken] = createSignal("");
  const [authUrl, setAuthUrl] = createSignal<string | undefined>();
  const [allowedOverride, setAllowedOverride] = createSignal<{
    ver: number;
    tools: string[];
  } | null>(null);
  const latest = () => props.item.current;
  const conn = () => props.item.connection;
  const isReady = () => conn()?.state === "ready";
  const allowed = () => {
    const ov = allowedOverride();
    return ov && ov.ver === (conn()?.version ?? -1) ? ov.tools : (conn()?.allowedTools ?? []);
  };
  const setAllowed = (tools: string[]) => setAllowedOverride({ ver: conn()?.version ?? -1, tools });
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
      setAllowedOverride(null);
      setAuthUrl(res.authorizationUrl ?? undefined);
    }, "Connected. Finish sign-in if prompted.");
  };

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
        <h4>{mcpStateLabel(conn()?.state)}</h4>
        <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
          {latest().content.endpoint}
        </p>
        <Show when={props.item.editable} fallback={<p>{t("settingsOps.mcpAskManagerHelp")}</p>}>
          <Show when={latest().content.authentication === "bearer"}>
            <label>
              {t("settingsOps.mcpReadOnlyTokenLabel")}
              <Input type="password" autocomplete="off" value={token()} onValueChange={setToken} />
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
                  if (current && props.projectId)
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
                onChange={(v) =>
                  void props.mutate(
                    () =>
                      saveMCPChoice({
                        data: {
                          libraryId: props.item.id,
                          revisionId: latest().id,
                          scope: props.scope,
                          role,
                          state: v as MCPChoice["state"],
                          expectedVersion: ownChoice(role)?.version ?? 0,
                          ...(props.scope !== "system" && props.projectId
                            ? { projectId: props.projectId }
                            : {}),
                        },
                      }),
                    "MCP choice saved for new work.",
                  )
                }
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
                      <small class="block text-ink-muted">{tool().description}</small>
                    </Show>
                  </span>
                </label>
              )}
            </For>
            <button
              type="button"
              class="quiet-button justify-self-start"
              disabled={props.busy || !allowed().length}
              onClick={() => {
                const current = conn();
                if (current)
                  void props.mutate(
                    () =>
                      reviewMCPAccess({
                        data: {
                          id: props.item.id,
                          input: { expectedVersion: current.version, tools: allowed() },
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
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [owner, setOwner] = createSignal<"all" | "system" | "project" | "personal">("all");
  const [workType, setWorkType] = createSignal<"all" | MCPRole>("all");
  const [selected, setSelected] = createSignal<string | undefined>();
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [draft, setDraft] = createSignal<MCPDraft | null>(null);
  const action = createSettingsAction({ fallbackError: "The MCP action failed. Try again." });

  const libraryQuery = createAsyncRead<MCPLibraryView, string | null>({
    scope: createMemo(() => (props.active === false ? undefined : (props.projectId ?? null))),
    readSource: (pid) => ({
      projectId: pid ?? SYSTEM_SCOPE_PROJECT_ID,
      scope: "sources",
      resourceId: pid ?? SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (projectId, signal) =>
      getMCPLibrary({ data: projectId ? { projectId } : undefined, ...(signal ? { signal } : {}) }),
    fallbackError: "Could not load connections.",
    shouldRefresh: () => !untrack(() => action.busy() || Boolean(action.error())),
    onSuccess: (res) => {
      const s = untrack(scope);
      if ((s === "system" && !res.canManageSystem) || (s === "project" && !res.canManageProject))
        setScope("personal");
    },
  });
  const view = libraryQuery.data;
  const mutate = createLibraryMutator(action, () => libraryQuery.reload());

  const editor = () => editorOpen() && Boolean(draft());
  const entry = createMemo(() => view()?.entries.find((i) => i.id === selected()));
  const entries = createMemo(() => {
    const q = query().toLowerCase();
    const o = owner();
    const w = workType();
    return (view()?.entries ?? []).filter((item) => {
      const { content } = item.current;
      return (
        `${content.name} ${content.description} ${content.endpoint}`.toLowerCase().includes(q) &&
        (scope() === "personal" || item.scope !== "personal") &&
        (o === "all" || item.scope === o) &&
        (w === "all" || content.roles.includes(w))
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

  const patchContent = (v: Partial<MCPDefinition>) =>
    setDraft((p) => (p ? { ...p, content: { ...p.content, ...v } } : p));

  async function saveDraft(e: SubmitEvent) {
    e.preventDefault();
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
        filtersOpen={filtersOpen()}
        onFiltersOpen={setFiltersOpen}
        filterCount={(owner() !== "all" ? 1 : 0) + (workType() !== "all" ? 1 : 0)}
        owner={owner()}
        onOwner={setOwner}
        includePersonalOwner
        workType={workType()}
        onWorkType={setWorkType}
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
          {(cur) => (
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
                  cur().entry ? "settingsOps.mcpEditorEditTitle" : "settingsOps.mcpEditorAddTitle",
                )}
              </h3>
              <p>{t("settingsOps.mcpEditorDefaultDesc")}</p>
              <Show when={cur().scope === "project" && cur().projectId !== props.projectId}>
                <p>
                  {t("settingsOps.mcpEditorDraftWrongProject", {
                    project: cur().projectName ?? t("settingsOps.mcpEditorOriginalProject"),
                  })}
                </p>
              </Show>
              <label>
                {t("common.name")}
                <Input
                  required
                  maxlength={100}
                  value={cur().content.name}
                  onValueChange={(name) => patchContent({ name })}
                />
              </label>
              <label>
                {t("settingsOps.fieldWhenToUse")}
                <Textarea
                  rows={3}
                  maxlength={2000}
                  value={cur().content.description}
                  onValueChange={(description) => patchContent({ description })}
                />
              </label>
              <label>
                {t("settingsOps.mcpEditorEndpointLabel")}
                <Input
                  required
                  type="url"
                  placeholder="https://example.com/mcp"
                  value={cur().content.endpoint}
                  onValueChange={(endpoint) => patchContent({ endpoint })}
                />
              </label>
              <p class="skill-help mt-4 text-ink-muted">{t("settingsOps.mcpEditorEndpointHelp")}</p>
              <LibraryFilterSelect
                label={t("settingsOps.mcpEditorAuthLabel")}
                value={cur().content.authentication}
                options={[
                  { value: "oauth", label: t("settingsOps.mcpEditorAuthOAuth") },
                  { value: "bearer", label: t("settingsOps.mcpReadOnlyTokenLabel") },
                  { value: "none", label: t("settingsOps.mcpEditorAuthNone") },
                ]}
                onChange={(v) =>
                  patchContent({ authentication: v as MCPDefinition["authentication"] })
                }
              />
              <LibraryRoleFieldset
                legend={t("settingsOps.mcpEditorAvailableFor")}
                roles={cur().content.roles}
                labelClass="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center"
                onChange={(roles) => patchContent({ roles })}
              />
              <LibraryScopeField
                label={t("settingsOps.mcpEditorSaveIn")}
                value={cur().scope}
                disabled={Boolean(cur().entry)}
                canManageProject={Boolean(view()?.canManageProject)}
                canManageSystem={Boolean(view()?.canManageSystem)}
                hasProject={Boolean(cur().projectId)}
                personalLabel={t("settingsOps.skillsPersonalLibrary")}
                projectLabel={t("settingsOps.skillsScopeLibrary", {
                  scope: cur().projectName ?? t("common.project"),
                })}
                systemLabel={t("settingsOps.mcpEditorKabiroLibrary")}
                onChange={(next) => setDraft((p) => (p ? { ...p, scope: next } : p))}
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
        showEmpty={Boolean(view()) && !entries().length && Boolean(query())}
        emptyTitle={t("settingsOps.mcpEmptyTitle")}
        emptyBody={t("settingsOps.mcpEmptyBody")}
        onClearFilters={() => setQuery("")}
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
                {(s) => (
                  <LibraryCoverCard
                    variant="mcp"
                    src={cover(s().provider)}
                    title={s().name}
                    subtitle={hostOf(s().endpoint)}
                    description={
                      s().provider in REC_DESC
                        ? t(REC_DESC[s().provider as keyof typeof REC_DESC])
                        : s().description
                    }
                    disabled={Boolean(draft())}
                    onClick={() => edit(s())}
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
                mutate={mutate}
                onClose={() => setSelected(undefined)}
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
              subtitle={hostOf(item().current.content.endpoint)}
              description={item().current.content.description}
              onClick={() => {
                setSelected(item().id);
                action.clearError();
              }}
              footer={
                <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span
                    class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                    data-state={item().connection?.state ?? "disconnected"}
                  >
                    <Icon name="link" />
                    {mcpStateLabel(item().connection?.state)}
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
